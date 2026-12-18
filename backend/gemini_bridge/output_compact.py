"""Standard-library terminal output cleaning and framework-aware log compaction."""

from __future__ import annotations

import html
import json
import re
import xml.etree.ElementTree as ET

from .secret_redactor import safe_trim_head, safe_trim_tail

MAX_COMPACT_OUTPUT_CHARS = 4000

_CLIXML_PREFIX_RE = re.compile(r"#<\s*CLIXML\r?\n?", re.IGNORECASE)
_CLIXML_OBJS_RE = re.compile(r"<Objs\b[^>]*>.*?</Objs>", re.IGNORECASE | re.DOTALL)
_CLIXML_UNCLOSED_OBJS_RE = re.compile(r"<Objs\b[\s\S]*$", re.IGNORECASE)
_CLIXML_S_TAG_RE = re.compile(
    r'<S(?:\s+S="([^"]*)")?[^>]*>(.*?)</S>',
    re.IGNORECASE | re.DOTALL,
)
_CLIXML_HEX_ESCAPE_RE = re.compile(r"_x([0-9A-Fa-f]{4})_")

_ANSI_OSC_RE = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
_ANSI_CSI_RE = re.compile(r"\x1b\[[0-9;?]*[ -/]*[@-~]")
_ANSI_OTHER_RE = re.compile(r"\x1b(?:\([A-B0-2]|[@-Z\\-_])")

_PYTEST_DETECT_RE = re.compile(
    r"(?m)(?:=== test session starts ===|short test summary info|^FAILED\s+\S+::\S+"
    r"|^={3,}\s+.*\b(?:passed|failed|error|skipped)\b.*={3,}$)"
)
_UNITTEST_DETECT_RE = re.compile(r"(?m)^Ran \d+ tests? in [0-9.]+s")
_UNITTEST_FAIL_RE = re.compile(r"(?m)^(?:FAIL|ERROR): \S+ \(")
_TSC_DETECT_RE = re.compile(r"(?m)(?:\(\d+,\d+\):|:\d+:\d+\s*-)\s*error TS\d+:")
_NPM_DETECT_RE = re.compile(
    r"(?m)(?:^npm (?:ERR!|warn|notice)\b|^\s*(?:FAIL|PASS)\s+\S+\.(?:[cm]?[jt]sx?|test\.[jt]sx?|spec\.[jt]sx?)\b"
    r"|^Test (?:Files|Suites):)"
)
_GO_TEST_DETECT_RE = re.compile(
    r"(?m)^(?:--- (?:PASS|FAIL): |FAIL\t\S+\s+[0-9.]+s|ok\s+\t?\S+\s+[0-9.]+s)"
)
_CARGO_DETECT_RE = re.compile(
    r"(?m)^(?:test result: (?:ok|FAILED)\.|error\[E\d{4}\]:|\s*(?:Compiling|Checking|Finished) )"
)

_GENERIC_ERROR_RE = re.compile(
    r"(?i)\b(?:error|exception|failed|traceback|assertion|fatal|denied|refused)\b"
)
_NPM_NOISE_RE = re.compile(r"(?i)^\s*npm (?:warn|notice)\b")
_CARGO_PROGRESS_RE = re.compile(r"^\s*(?:Compiling|Checking|Downloading|Updating|Fresh)\s+")


def _decode_clixml_escapes(text: str) -> str:
    if "_x" not in text:
        return text
    return _CLIXML_HEX_ESCAPE_RE.sub(lambda m: chr(int(m.group(1), 16)), text)


def _extract_clixml_fallback(fragment: str) -> str:
    chunks: list[str] = []
    for match in _CLIXML_S_TAG_RE.finditer(fragment):
        stream_kind = (match.group(1) or "").strip().lower()
        if stream_kind == "progress":
            continue
        raw = html.unescape(match.group(2))
        decoded = _decode_clixml_escapes(raw)
        if decoded:
            chunks.append(decoded)
    return "".join(chunks)


def _extract_clixml_block(match: re.Match[str]) -> str:
    block = match.group(0)
    try:
        root = ET.fromstring(block)
    except ET.ParseError:
        return _extract_clixml_fallback(block)

    chunks: list[str] = []

    def _walk(elem: ET.Element) -> None:
        tag = elem.tag.rsplit("}", 1)[-1]
        if tag == "PR":
            return
        if tag == "S":
            stream_kind = (elem.attrib.get("S") or "").strip().lower()
            if stream_kind == "progress":
                return
            if elem.text:
                chunks.append(_decode_clixml_escapes(elem.text))
            return
        for child in elem:
            _walk(child)

    _walk(root)
    return "".join(chunks)


def clean_terminal_output(text: str) -> str:
    """Strip PowerShell CLIXML progress spam (keeping Error/Warning text), ANSI escapes, and CR spinner overwrites."""
    if not text:
        return ""

    out = text
    lower_probe = out.lower()
    if "<objs" in lower_probe or "#< clixml" in lower_probe or "#<clixml" in lower_probe:
        out = _CLIXML_PREFIX_RE.sub("", out)
        out = _CLIXML_OBJS_RE.sub(_extract_clixml_block, out)
        if "<objs" in out.lower():
            out = _CLIXML_UNCLOSED_OBJS_RE.sub(
                lambda m: _extract_clixml_fallback(m.group(0)),
                out,
            )

    if "\x1b" in out:
        out = _ANSI_OSC_RE.sub("", out)
        out = _ANSI_CSI_RE.sub("", out)
        out = _ANSI_OTHER_RE.sub("", out)

    if "\r" in out:
        out = out.replace("\r\n", "\n")
        if "\r" in out:
            cleaned_lines: list[str] = []
            for line in out.split("\n"):
                if "\r" not in line:
                    cleaned_lines.append(line)
                    continue
                parts = [seg for seg in line.split("\r") if seg]
                cleaned_lines.append(parts[-1] if parts else "")
            out = "\n".join(cleaned_lines)

    return out


def detect_output_framework(combined: str) -> str:
    """Detect test/build framework from cleaned command output: pytest, unittest, tsc, npm, go_test, cargo, or generic."""
    if not combined:
        return "generic"
    if _PYTEST_DETECT_RE.search(combined):
        return "pytest"
    if _UNITTEST_DETECT_RE.search(combined) or _UNITTEST_FAIL_RE.search(combined):
        return "unittest"
    if _TSC_DETECT_RE.search(combined):
        return "tsc"
    if _NPM_DETECT_RE.search(combined):
        return "npm"
    if _GO_TEST_DETECT_RE.search(combined):
        return "go_test"
    if _CARGO_DETECT_RE.search(combined):
        return "cargo"
    return "generic"


def _fit_cap(text: str, cap: int) -> str:
    if len(text) <= cap:
        return text
    est_omitted = len(text) - max(0, cap - 72)
    suffix = f"\n... [truncated {est_omitted} chars; pass compact=false for full output]"
    if cap <= len(suffix) + 16:
        short_suffix = "\n... [truncated; compact=false]"
        if cap <= len(short_suffix) + 16:
            return safe_trim_head(text, cap)
        return safe_trim_head(text, cap - len(short_suffix)) + short_suffix
    head = safe_trim_head(text, cap - len(suffix))
    omitted = max(1, len(text) - len(head))
    suffix = f"\n... [truncated {omitted} chars; pass compact=false for full output]"
    if len(head) + len(suffix) > cap:
        head = safe_trim_head(text, cap - len(suffix))
    return head + suffix


def _select_with_context(lines: list[str], pred, *, context: int = 1, tail: int = 10) -> list[str]:
    keep: set[int] = set()
    total = len(lines)
    for idx, line in enumerate(lines):
        if pred(line):
            for near in range(max(0, idx - context), min(total, idx + context + 1)):
                keep.add(near)
    for idx in range(max(0, total - tail), total):
        keep.add(idx)
    return [lines[i] for i in sorted(keep)]


def _compact_pytest(combined: str, exit_code: int, cap: int) -> str:
    lines = combined.splitlines()
    if exit_code == 0:
        kept = [
            ln for ln in lines
            if re.search(r"(?:^={3,}|passed|skipped|warnings?|deselected)", ln)
        ]
        if not kept:
            kept = lines[-8:]
        return _fit_cap("\n".join(kept), cap)

    summary_idx = None
    for idx, ln in enumerate(lines):
        if "short test summary info" in ln:
            summary_idx = idx
            break

    summary_part = ""
    body_lines = lines
    if summary_idx is not None:
        summary_budget = min(1500, cap // 2)
        raw_summary = "\n".join(lines[summary_idx:])
        summary_part = _fit_cap(raw_summary, summary_budget)
        body_lines = lines[:summary_idx]

    def _is_pytest_signal(ln: str) -> bool:
        stripped = ln.strip()
        if not stripped:
            return False
        if stripped.startswith(("___", "===", "FAILED ", "ERROR ", "E   ", ">   ", "Traceback", "File \"")):
            return True
        if re.match(r"^\S+:\d+:", stripped):
            return True
        if "AssertionError" in stripped or "Error:" in stripped:
            return True
        return False

    selected = _select_with_context(body_lines, _is_pytest_signal, context=0, tail=6)
    body_text = "\n".join(selected)
    if summary_part:
        body_budget = max(120, cap - len(summary_part) - 2)
        if len(body_text) > body_budget:
            body_text = _fit_cap(body_text, body_budget)
        return _fit_cap(f"{body_text}\n{summary_part}".strip(), cap)
    return _fit_cap(body_text, cap)


def _compact_unittest(combined: str, exit_code: int, cap: int) -> str:
    lines = combined.splitlines()
    if exit_code == 0:
        kept = [
            ln for ln in lines
            if re.match(r"^(?:Ran \d+ tests?|OK\b)", ln.strip())
        ]
        if not kept:
            kept = lines[-6:]
        return _fit_cap("\n".join(kept), cap)

    def _is_ut_signal(ln: str) -> bool:
        stripped = ln.strip()
        return bool(
            stripped.startswith(("FAIL:", "ERROR:", "Traceback", "File \"", "FAILED (", "Ran "))
            or "AssertionError" in stripped
            or "Error:" in stripped
        )

    selected = _select_with_context(lines, _is_ut_signal, context=1, tail=6)
    return _fit_cap("\n".join(selected), cap)


def _compact_tsc_or_npm(combined: str, exit_code: int, cap: int) -> str:
    lines = [ln for ln in combined.splitlines() if not _NPM_NOISE_RE.match(ln)]
    if exit_code == 0:
        kept = [
            ln for ln in lines
            if re.search(r"(?:PASS |Test Files|Test Suites|Tests\s+\d+|Duration)", ln)
        ]
        if not kept:
            kept = lines[-15:]
        return _fit_cap("\n".join(kept), cap)

    def _is_js_signal(ln: str) -> bool:
        return bool(
            re.search(
                r"(?:error TS\d+:|^\s*FAIL\s+|npm ERR!|AssertionError|Expected|Received|^\s*at\s+|^\s*[×●❯])",
                ln,
            )
        )

    selected = _select_with_context(lines, _is_js_signal, context=1, tail=10)
    return _fit_cap("\n".join(selected), cap)


def _compact_go_or_cargo(combined: str, exit_code: int, cap: int) -> str:
    lines = [ln for ln in combined.splitlines() if not _CARGO_PROGRESS_RE.match(ln)]
    if exit_code == 0:
        kept = [
            ln for ln in lines
            if re.search(r"(?:^ok\b|\bPASS\b|Finished |test result:)", ln)
        ]
        if not kept:
            kept = lines[-12:]
        return _fit_cap("\n".join(kept), cap)

    def _is_gc_signal(ln: str) -> bool:
        return bool(
            re.search(
                r"(?:--- FAIL:|^\s*FAIL\b|error\[E\d+\]|^\s*error:|^\s*-->|panicked at|test result:)",
                ln,
            )
        )

    selected = _select_with_context(lines, _is_gc_signal, context=1, tail=10)
    return _fit_cap("\n".join(selected), cap)


def _head_tail_trim(text: str, cap: int, marker: str) -> str:
    if len(text) <= cap:
        return text
    avail = cap - len(marker)
    if avail <= 40:
        return _fit_cap(text, cap)
    head_budget = avail // 2
    tail_budget = avail - head_budget
    return safe_trim_head(text, head_budget) + marker + safe_trim_tail(text, tail_budget)


def _compact_generic(combined: str, exit_code: int, cap: int) -> tuple[bool, str]:
    stripped = combined.strip()
    if stripped.startswith(("{", "[")):
        try:
            parsed = json.loads(stripped)
        except (ValueError, TypeError):
            parsed = None
        if parsed is not None:
            compact_json = json.dumps(parsed, ensure_ascii=False, separators=(",", ":"))
            if len(compact_json) <= cap:
                return len(compact_json) < len(combined), compact_json
            return True, _fit_cap(compact_json, cap)

    if exit_code == 0 and len(combined) <= min(cap, 2400):
        return False, combined

    lines = combined.splitlines()
    if exit_code == 0:
        if len(lines) > 40:
            omitted = len(lines) - 40
            marker = f"\n... [{omitted} middle lines omitted; pass compact=false for full output] ...\n"
            candidate = "\n".join(lines[:15]) + marker + "\n".join(lines[-25:])
            if len(candidate) <= cap:
                return True, candidate
            return True, _head_tail_trim(candidate, cap, "\n... [omitted] ...\n")
        marker = "\n... [middle output omitted; pass compact=false for full output] ...\n"
        return True, _head_tail_trim(combined, cap, marker)

    matched = [i for i, ln in enumerate(lines) if _GENERIC_ERROR_RE.search(ln)]
    if matched:
        selected = _select_with_context(lines, lambda ln: bool(_GENERIC_ERROR_RE.search(ln)), context=1, tail=10)
        summary = "\n".join(selected)
    elif len(lines) > 35:
        omitted = len(lines) - 35
        summary = (
            "\n".join(lines[:10])
            + f"\n... [{omitted} middle lines omitted; pass compact=false for full output] ...\n"
            + "\n".join(lines[-25:])
        )
    else:
        summary = combined

    if len(summary) > cap:
        summary = _head_tail_trim(summary, cap, "\n... [omitted] ...\n")
    return (summary != combined or len(summary) < len(combined)), summary


def compact_command_output(
    stdout: str,
    stderr: str,
    *,
    exit_code: int = 0,
    max_chars: int = MAX_COMPACT_OUTPUT_CHARS,
) -> dict[str, object]:
    """Distill verbose test/build output into bounded high-signal text (preserving [REDACTED...] markers).
    Returns: {"compacted": bool, "summary": str, "original_chars": int, "compacted_chars": int, "framework": str}.
    """
    cap = max(300, min(16000, int(max_chars or MAX_COMPACT_OUTPUT_CHARS)))
    clean_out = clean_terminal_output(stdout or "")
    clean_err = clean_terminal_output(stderr or "")
    if clean_out and clean_err:
        combined = clean_out.rstrip("\n") + "\n" + clean_err.lstrip("\n")
    else:
        combined = clean_out or clean_err

    original_chars = len(combined)
    if not combined.strip():
        return {
            "compacted": False,
            "summary": combined,
            "original_chars": original_chars,
            "compacted_chars": len(combined),
            "omitted_chars": 0,
            "framework": "generic",
        }

    framework = detect_output_framework(combined)
    if framework == "pytest":
        summary = _compact_pytest(combined, exit_code, cap)
        compacted = summary != combined or len(summary) < original_chars
    elif framework == "unittest":
        summary = _compact_unittest(combined, exit_code, cap)
        compacted = summary != combined or len(summary) < original_chars
    elif framework in ("tsc", "npm"):
        summary = _compact_tsc_or_npm(combined, exit_code, cap)
        compacted = summary != combined or len(summary) < original_chars
    elif framework in ("go_test", "cargo"):
        summary = _compact_go_or_cargo(combined, exit_code, cap)
        compacted = summary != combined or len(summary) < original_chars
    else:
        compacted, summary = _compact_generic(combined, exit_code, cap)

    if len(summary) > cap:
        summary = _fit_cap(summary, cap)
        compacted = True

    omitted_chars = max(0, original_chars - len(summary))
    if compacted and omitted_chars > 0 and "compact=false" not in summary:
        receipt = f"\n... [omitted {omitted_chars} chars; pass compact=false for full output]"
        if len(summary) + len(receipt) <= cap:
            summary = summary + receipt
        elif cap > len(receipt) + 16:
            head = safe_trim_head(summary, cap - len(receipt))
            omitted_chars = max(omitted_chars, original_chars - len(head))
            receipt = f"\n... [omitted {omitted_chars} chars; pass compact=false for full output]"
            if len(head) + len(receipt) > cap:
                head = safe_trim_head(summary, cap - len(receipt))
            summary = head + receipt
        omitted_chars = max(0, original_chars - len(summary))

    return {
        "compacted": bool(compacted),
        "summary": summary,
        "original_chars": original_chars,
        "compacted_chars": len(summary),
        "omitted_chars": omitted_chars,
        "framework": framework,
    }


def infer_exec_failure_hint(exit_code: int, stdout: str, stderr: str) -> str:
    """Return a concise one-line fallback hint when exit_code != 0 due to missing pytest/ruff/mypy."""
    if exit_code == 0:
        return ""
    err_text = stderr or ""
    out_text = stdout or ""
    probe_parts = [err_text]
    if "=== test session starts ===" not in out_text:
        probe_parts.append(out_text)
    probe = "\n".join(p for p in probe_parts if p)
    if not probe:
        return ""
    lower = probe.lower()

    def _is_missing(runner: str) -> bool:
        return (
            f"no module named {runner}" in lower
            or f"{runner}: command not found" in lower
            or f"{runner}: not found" in lower
            or (
                ("is not recognized" in lower or "无法将" in probe or "不是内部或外部命令" in probe)
                and re.search(rf"(?<![a-z0-9_]){runner}(?![a-z0-9_])", lower) is not None
            )
        )

    if _is_missing("pytest"):
        return (
            'pytest 未安装在当前 Python 环境中；可改用标准库 python -m unittest discover -s tests -p "test_*.py"，'
            "或改用项目 venv 内的 python 执行。"
        )
    for runner in ("ruff", "mypy"):
        if _is_missing(runner):
            return (
                f"{runner} 未安装在当前环境中；可改用 python -m py_compile <file.py> 或 apply_patch(..., check_syntax=true) 做语法校验。"
            )
    return ""
