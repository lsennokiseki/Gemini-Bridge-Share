"""Standard-library secret and path redaction helpers for Gemini Bridge."""

from __future__ import annotations

import json
import os
from pathlib import Path
import re
import threading

_VALID_MODES = frozenset({"runtime", "log", "bundle"})
_ENV_SECRET_KEYS = ("GEMINI_BRIDGE_TUNNEL_TOKEN", "TUNNEL_TOKEN", "GITHUB_TOKEN", "GH_TOKEN")

_CACHE_LOCK = threading.Lock()
_FILE_CACHE: dict[str, tuple[tuple[int, int] | None, tuple[str, ...]]] = {}

# Layer 2: very high-confidence credential patterns (active in all modes).
_PEM_PRIVATE_KEY_RE = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----|[\s\S]*)"
)
_VENDOR_KEY_RE = re.compile(
    r"\b(?:"
    r"ghp_[A-Za-z0-9]{20,}"
    r"|github_pat_[A-Za-z0-9_]{20,}"
    r"|sk-proj-[A-Za-z0-9_-]{20,}"
    r"|sk-ant-[A-Za-z0-9_-]{20,}"
    r"|sk-[A-Za-z0-9]{32,}"
    r"|AIza[0-9A-Za-z_-]{30,}"
    r"|AKIA[0-9A-Z]{16}"
    r"|xox[baprs]-[0-9A-Za-z-]{20,}"
    r")\b"
)
_AUTH_HEADER_RE = re.compile(
    r"(?i)(Authorization\s*:\s*(?:Bearer|Basic|Token)\s+)([^\s\"'<>`]+)"
)
_SENSITIVE_URL_SEG_RE = re.compile(
    r"(/(?:mcp|download|upload|owner)/)([A-Za-z0-9_-]{24,})"
)

# Layer 3: log and bundle modes.
_BEARER_TOKEN_RE = re.compile(r"(?i)(\bBearer\s+)([^\s\"'<>`]{20,})")
_JWT_RE = re.compile(
    r"\beyJ[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}(?:\.[A-Za-z0-9_-]{8,})?\b"
)
_KV_SECRET_RE = re.compile(
    r"(?i)((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret"
    r"|tunnel[_-]?token|secret[_-]?key|password|passwd)\s*[=:]\s*[\"']?)"
    r"([^\s\"',;}\r\n]{12,})([\"']?)"
)

# Layer 4: bundle mode only (OS user home path anonymization).
_WIN_USER_PATH_RE = re.compile(r"(?i)([A-Za-z]:\\Users\\)([^\\/\s\"'<>]+)")
_POSIX_USER_PATH_RE = re.compile(r"(/(?:Users|home)/)([^/\s\"'<>]+)")

_REDACTED_PLACEHOLDER_RE = re.compile(
    r"\[REDACTED(?:_[A-Z0-9_]+|:[A-Z0-9_]+)?\]"
)
_SELF_EDIT_EXEMPT_EXTS = frozenset({".md", ".markdown", ".mdx", ".txt", ".rst"})
_SELF_EDIT_EXEMPT_NAME_TOKENS = ("redact", "sanitize", "mask")


def _replace_pem_preserve_lines(match: re.Match[str]) -> str:
    nl_count = match.group(0).count("\n")
    if nl_count <= 0:
        return "[REDACTED_PRIVATE_KEY]"
    return "[REDACTED_PRIVATE_KEY]" + ("\n" * nl_count)


def count_redaction_placeholders(text: str) -> int:
    """Return the number of redaction placeholders (e.g. [REDACTED], [REDACTED_PRIVATE_KEY]) in text."""
    if not text or "[REDACTED" not in text:
        return 0
    return len(_REDACTED_PLACEHOLDER_RE.findall(text))


def is_redaction_self_edit_path(path: Path | str | None) -> bool:
    """Return True for test suites, docs, or redactor implementation files exempt from writeback blocking."""
    if path is None:
        return False
    p = Path(path)
    if p.suffix.lower() in _SELF_EDIT_EXEMPT_EXTS:
        return True
    if any(part.lower() in {"tests", "test", "__tests__"} for part in p.parts):
        return True
    name = p.name.lower()
    if name.startswith("test_") or name.endswith("_test.py"):
        return True
    if any(token in name for token in _SELF_EDIT_EXEMPT_NAME_TOKENS):
        return True
    return False


def assert_no_introduced_redactions(
    new_text: str,
    *,
    old_text: str = "",
    target_path: Path | str | None = None,
    file_already_has_placeholders: bool = False,
) -> None:
    """Raise ValueError if new_text introduces redaction placeholders not present in old_text."""
    if not new_text or "[REDACTED" not in new_text:
        return
    new_count = count_redaction_placeholders(new_text)
    old_count = count_redaction_placeholders(old_text)
    if new_count <= old_count:
        return
    if is_redaction_self_edit_path(target_path):
        return
    _ = file_already_has_placeholders
    raise ValueError(
        "Blocked write containing newly introduced redaction placeholder(s) "
        "(e.g. [REDACTED]). Do not write redacted command/log output back into "
        "local project files; preserve the original secret or use environment variables."
    )


def safe_trim_head(text: str, max_chars: int) -> str:
    """Trim text from the start to <= max_chars without slicing inside a [REDACTED...] placeholder."""
    if max_chars <= 0:
        return ""
    if len(text) <= max_chars:
        return text
    cut = max_chars
    win_start = max(0, cut - 48)
    win_end = min(len(text), cut + 48)
    for match in _REDACTED_PLACEHOLDER_RE.finditer(text, win_start, win_end):
        if match.start() < cut < match.end():
            cut = match.start()
            break
    return text[:cut]


def safe_trim_tail(text: str, max_chars: int) -> str:
    """Trim text from the end to <= max_chars without slicing inside a [REDACTED...] placeholder."""
    if max_chars <= 0:
        return ""
    if len(text) <= max_chars:
        return text
    start = len(text) - max_chars
    win_start = max(0, start - 48)
    win_end = min(len(text), start + 48)
    for match in _REDACTED_PLACEHOLDER_RE.finditer(text, win_start, win_end):
        if match.start() < start < match.end():
            start = match.end()
            break
    return text[start:]


def _read_json_secrets(path: Path, kind: str) -> tuple[str, ...]:
    key = str(path)
    try:
        st = path.stat()
        stamp: tuple[int, int] | None = (st.st_mtime_ns, st.st_size)
    except OSError:
        with _CACHE_LOCK:
            _FILE_CACHE.pop(key, None)
        return ()

    with _CACHE_LOCK:
        cached = _FILE_CACHE.get(key)
        if cached is not None and cached[0] == stamp:
            return cached[1]

    found: list[str] = []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            if kind == "runtime":
                nonce = data.get("nonce")
                if isinstance(nonce, str):
                    found.append(nonce)
                mcp_path = data.get("mcpPath")
                if isinstance(mcp_path, str) and mcp_path.startswith("/mcp/"):
                    seg = mcp_path[len("/mcp/"):].split("/", 1)[0]
                    if len(seg.strip()) >= 16:
                        found.append(seg)
            elif kind == "secret_url":
                token = data.get("token")
                if isinstance(token, str):
                    found.append(token)
    except Exception:
        found = []

    result = tuple(found)
    with _CACHE_LOCK:
        _FILE_CACHE[key] = (stamp, result)
    return result


def collect_runtime_secrets(state_dir: Path | str | None = None) -> tuple[str, ...]:
    """Collect active runtime secrets from state_dir and environment variables."""
    candidates: list[str] = []

    if state_dir is not None:
        base = Path(state_dir)
        candidates.extend(_read_json_secrets(base / "runtime.json", "runtime"))
        candidates.extend(_read_json_secrets(base / "secret_url.json", "secret_url"))

    for env_key in _ENV_SECRET_KEYS:
        val = os.environ.get(env_key)
        if isinstance(val, str):
            candidates.append(val)

    unique: set[str] = set()
    for raw in candidates:
        if not isinstance(raw, str):
            continue
        cleaned = raw.strip()
        if len(cleaned) >= 16:
            unique.add(cleaned)

    return tuple(sorted(unique, key=len, reverse=True))


def _replace_kv_secret(match: re.Match[str]) -> str:
    prefix, value, suffix = match.group(1), match.group(2), match.group(3)
    if value.startswith("[REDACTED"):
        return match.group(0)
    return f"{prefix}[REDACTED]{suffix}"


def redact_text(
    text: str,
    *,
    state_dir: Path | str | None = None,
    mode: str = "log",
) -> str:
    """Redact secrets from text according to the specified mode (runtime, log, bundle)."""
    if not isinstance(text, str) or not text:
        return text

    effective_mode = mode if mode in _VALID_MODES else "log"
    out = text

    # Layer 1: active runtime secrets (all modes)
    for secret in collect_runtime_secrets(state_dir):
        if secret in out:
            out = out.replace(secret, "[REDACTED]")

    # Layer 2: high-confidence credentials (all modes)
    out = _PEM_PRIVATE_KEY_RE.sub(_replace_pem_preserve_lines, out)
    out = _VENDOR_KEY_RE.sub("[REDACTED]", out)
    out = _AUTH_HEADER_RE.sub(r"\1[REDACTED]", out)
    out = _SENSITIVE_URL_SEG_RE.sub(r"\1[REDACTED]", out)

    # Layer 3: broader secret patterns (log & bundle)
    if effective_mode in ("log", "bundle"):
        out = _BEARER_TOKEN_RE.sub(r"\1[REDACTED]", out)
        out = _JWT_RE.sub("[REDACTED]", out)
        out = _KV_SECRET_RE.sub(_replace_kv_secret, out)

    # Layer 4: OS user path anonymization (bundle only)
    if effective_mode == "bundle":
        out = _WIN_USER_PATH_RE.sub(r"\1<USER>", out)
        out = _POSIX_USER_PATH_RE.sub(r"\1<USER>", out)

    return out


def redact_structure(
    obj,
    *,
    state_dir: Path | str | None = None,
    mode: str = "log",
    _depth: int = 0,
):
    """Recursively copy and redact strings inside dicts, lists, and tuples."""
    if isinstance(obj, str):
        return redact_text(obj, state_dir=state_dir, mode=mode)
    if _depth >= 8:
        return obj
    if isinstance(obj, dict):
        return {
            k: redact_structure(v, state_dir=state_dir, mode=mode, _depth=_depth + 1)
            for k, v in obj.items()
        }
    if isinstance(obj, list):
        return [
            redact_structure(item, state_dir=state_dir, mode=mode, _depth=_depth + 1)
            for item in obj
        ]
    if isinstance(obj, tuple):
        return tuple(
            redact_structure(item, state_dir=state_dir, mode=mode, _depth=_depth + 1)
            for item in obj
        )
    return obj
