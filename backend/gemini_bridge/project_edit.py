import asyncio
import bisect
import contextvars
import difflib
import hashlib
import json
import os
import re
import stat
import tempfile
import threading
import time
import warnings
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated

from mcp.types import ToolAnnotations
from pydantic import BaseModel, Field

from .code_outline import MAX_OUTLINE_SYMBOLS, OUTLINE_SENTINEL, extract_outline, parse_symbols, resolve_symbol_range
from .platform_files import open_read, set_file_mode, pin_parents
from .files import commit_temp_file, prepare_write_target
from .secret_redactor import assert_no_introduced_redactions
from .undo_store import capture_snapshot


MAX_FILE = 8 * 1024 * 1024
RESPONSE_LIMIT = 48_000
BATCH_RESPONSE_LIMIT = 120_000
_MIN_BATCH_ITEM_BUDGET = 256
_writers = threading.Lock()


class _BatchBudgetExceeded(Exception):
    """Internal signal that an item cannot fit into the remaining shared batch payload budget."""

_HINT_MAX_FILE_CHARS = 512_000
_HINT_MAX_FILE_LINES = 4000
_HINT_MAX_NEEDLE_CHARS = 8192
_HINT_MAX_NEEDLE_LINES = 80
_HINT_MAX_CANDIDATES = 800
_HINT_MIN_RATIO = 0.55

_RECENT_PATCH_TTL_SEC = 600.0
_RECENT_PATCH_MAX_ENTRIES = 500
_recent_patches_lock = threading.Lock()
_patch_session_key_var: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "bridge_patch_session_key", default=None
)


@dataclass(frozen=True)
class _RecentPatchRecord:
    after_sha256: str
    edits_digest: str
    recorded_at: float


_recent_patches: OrderedDict[tuple[str, str, str], _RecentPatchRecord] = OrderedDict()


def make_patch_session_key(cid: str | None, session: dict | None) -> str:
    if not cid:
        return "_direct"
    tok = session.get("token") if isinstance(session, dict) else None
    if tok:
        return f"{cid}:{tok}"
    return f"{cid}:_noticket"


def set_patch_session_key(key: str | None):
    return _patch_session_key_var.set(key)


def reset_patch_session_key(token) -> None:
    _patch_session_key_var.reset(token)


def current_patch_session_key() -> str:
    explicit = _patch_session_key_var.get()
    if explicit:
        return explicit
    try:
        from .approval_worker import active_call, current_session

        call_info = active_call.get(None)
        if call_info and isinstance(call_info, tuple) and call_info[0]:
            return make_patch_session_key(call_info[0], current_session.get(None))
    except Exception:
        pass
    return "_direct"


def _canonical_patch_path(path: Path | str) -> str:
    return os.path.normcase(str(Path(path).resolve()))


def compute_edits_digest(edits) -> str:
    normalized = []
    for edit in edits:
        if isinstance(edit, dict):
            start_line = edit.get("start_line")
            old_text = edit.get("old_text", "")
            new_text = edit.get("new_text", "")
        else:
            start_line = edit.start_line
            old_text = edit.old_text
            new_text = edit.new_text
        normalized.append(
            (
                int(start_line) if start_line else 0,
                old_text.replace("\r\n", "\n"),
                new_text.replace("\r\n", "\n"),
            )
        )
    normalized.sort()
    payload = json.dumps(normalized, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def _prune_recent_patches_locked(now: float) -> None:
    expired = [k for k, rec in _recent_patches.items() if now - rec.recorded_at > _RECENT_PATCH_TTL_SEC]
    for k in expired:
        _recent_patches.pop(k, None)
    while len(_recent_patches) > _RECENT_PATCH_MAX_ENTRIES:
        _recent_patches.popitem(last=False)


def _record_recent_patch(
    path: Path | str,
    before_sha256: str,
    after_sha256: str,
    edits,
    session_key: str,
) -> None:
    now = time.monotonic()
    key = (_canonical_patch_path(path), before_sha256, session_key)
    record = _RecentPatchRecord(
        after_sha256=after_sha256,
        edits_digest=compute_edits_digest(edits),
        recorded_at=now,
    )
    with _recent_patches_lock:
        _recent_patches[key] = record
        _recent_patches.move_to_end(key)
        _prune_recent_patches_locked(now)


def classify_stale_patch(
    path: Path | str,
    expected_sha256: str,
    current_sha256: str,
    edits,
    session_key: str | None = None,
) -> tuple[str, _RecentPatchRecord | None, int]:
    eff_key = session_key if session_key is not None else current_patch_session_key()
    key = (_canonical_patch_path(path), expected_sha256, eff_key)
    now = time.monotonic()
    with _recent_patches_lock:
        rec = _recent_patches.get(key)
        if rec is None:
            return "unrelated", None, 0
        age = now - rec.recorded_at
        if age > _RECENT_PATCH_TTL_SEC:
            _recent_patches.pop(key, None)
            return "unrelated", None, 0
    if current_sha256 != rec.after_sha256:
        return "unrelated", None, 0
    age_s = max(0, int(age))
    if compute_edits_digest(edits) == rec.edits_digest:
        return "exact_replay", rec, age_s
    return "recent_different_edits", rec, age_s


def format_recent_stale_error(expected_sha256: str, current_sha256: str, age_s: int) -> str:
    return (
        f"Stale sha256: this file was already patched {age_s}s ago in this session "
        f"({expected_sha256[:8]}->{current_sha256[:8]}). Current sha256={current_sha256}. "
        "If you are retrying after a confirmation card, the prior patch is already on disk—do NOT re-read or resend. "
        "Only call read_lines if you need a genuinely new edit."
    )


def _build_already_applied_result(path: Path | str, expected_sha256: str, current_sha256: str) -> dict:
    return {
        "path": str(path),
        "before_sha256": expected_sha256,
        "after_sha256": current_sha256,
        "changed": False,
        "written": False,
        "already_applied": True,
        "syntax_check": "skipped",
        "diff": "",
        "diff_truncated": False,
        "message": "Identical patch was already applied in this session; file is up to date. Do not re-read or retry.",
    }


def try_idempotent_replay_for_ask(
    path: Path | str,
    expected_sha256: str,
    edits,
    session_key: str | None = None,
) -> dict | None:
    p = Path(path)
    try:
        current_sha, _ = read_text(p)
    except (OSError, ValueError, UnicodeError):
        return None
    if current_sha == expected_sha256:
        return None
    status, _, _ = classify_stale_patch(
        p, expected_sha256, current_sha, edits, session_key=session_key
    )
    if status == "exact_replay":
        return _build_already_applied_result(p, expected_sha256, current_sha)
    return None


def _clear_recent_patches_for_test() -> None:
    with _recent_patches_lock:
        _recent_patches.clear()


def read_text(path):
    fd = open_read(path)
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError("Only regular UTF-8 text files are supported.")
        raw = stream.read(MAX_FILE + 1)
    if len(raw) > MAX_FILE or b"\x00" in raw:
        raise ValueError("Use read_file for binary files or files above 8 MiB.")
    return hashlib.sha256(raw).hexdigest(), raw.decode("utf-8")


class Edit(BaseModel, extra="forbid"):
    old_text: Annotated[str, Field(min_length=1, max_length=96_000)]
    new_text: Annotated[str, Field(max_length=96_000)]
    start_line: Annotated[int | None, Field(ge=1)] = None


class FilePage(BaseModel, extra="forbid"):
    path: str
    start_line: Annotated[int, Field(ge=1)] = 1
    max_lines: Annotated[int, Field(ge=1, le=400)] = 100
    symbol: Annotated[str | None, Field(
        max_length=160,
        description="Optional symbol/heading name to jump to its definition (e.g. 'Class.method'), or '__outline__' for a file outline.",
    )] = None


_LINE_KEEPENDS_RE = re.compile(r"[^\n]*\n|[^\n]+")


def _slice_lines_from_text(path, sha, text, start, count, *, limit=RESPONSE_LIMIT, all_lines=None):
    lines = _LINE_KEEPENDS_RE.findall(text) if (all_lines is None and text) else (all_lines or [])
    total_lines = len(lines)
    if start > total_lines + 1:
        raise ValueError(f"File has {total_lines} lines; first line is 1.")
    page = []
    size = 0
    end_idx = min(total_lines, start - 1 + count)
    budget_hit = False
    for line in lines[start - 1 : end_idx]:
        if size + len(line) > limit:
            if not page:
                if limit < RESPONSE_LIMIT and len(line) <= RESPONSE_LIMIT:
                    raise _BatchBudgetExceeded()
                raise ValueError("Line exceeds response limit; use read_file with byte offsets.")
            if limit < RESPONSE_LIMIT:
                budget_hit = True
            break
        page.append(line)
        size += len(line)
    following = start + len(page)
    result = {
        "path": str(path),
        "sha256": sha,
        "start_line": start,
        "total_lines": total_lines,
        "text": "".join(page),
        "next_line": following if following <= total_lines else None,
    }
    if budget_hit:
        result["budget_truncated"] = True
    return result


def read_symbol_at(path, symbol, max_lines, *, limit=RESPONSE_LIMIT, cached_file=None, preparsed=None):
    sym = symbol.strip()
    if cached_file is not None:
        sha, text, all_lines = cached_file
    else:
        sha, text = read_text(path)
        all_lines = _LINE_KEEPENDS_RE.findall(text) if text else []
    if sym == OUTLINE_SENTINEL:
        cap = min(max(max_lines, 1), MAX_OUTLINE_SYMBOLS)
        outline = extract_outline(path, text, max_symbols=cap, preparsed=preparsed)
        payload = {
            "path": str(path),
            "sha256": sha,
            "total_lines": len(all_lines),
            "mode": "outline",
            "parser": outline["parser"],
            "symbols": list(outline["symbols"]),
            "truncated": bool(outline["truncated"]),
        }
        outline_limit = min(44_000, limit)
        popped_for_budget = False
        while len(json.dumps(payload, ensure_ascii=False)) > outline_limit and payload["symbols"]:
            payload["symbols"].pop()
            payload["truncated"] = True
            if outline_limit < 44_000:
                popped_for_budget = True
        if outline_limit < 44_000 and outline["symbols"] and not payload["symbols"]:
            raise _BatchBudgetExceeded()
        if popped_for_budget:
            payload["budget_truncated"] = True
        return payload
    hit = resolve_symbol_range(path, text, sym, preparsed=preparsed)
    s_start = int(hit["start_line"])
    s_end = hit["end_line"]
    want = min(max_lines, int(s_end) - s_start + 1) if s_end is not None else max_lines
    page = _slice_lines_from_text(path, sha, text, s_start, want, limit=limit, all_lines=all_lines)
    page["symbol"] = {
        "name": hit["name"],
        "kind": hit["kind"],
        "start_line": s_start,
        "end_line": s_end,
    }
    return page


def lines_at(path, start, count, *, limit=RESPONSE_LIMIT):
    fd = open_read(path)
    hasher = hashlib.sha256()
    page = []
    size = 0
    total_lines = 0
    stopped = False
    budget_hit = False
    end = start + count
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError("Only regular UTF-8 text files are supported.")
        for raw_line in stream:
            if b"\x00" in raw_line:
                raise ValueError("Use read_file for binary files.")
            hasher.update(raw_line)
            total_lines += 1
            if start <= total_lines < end and not stopped:
                line = raw_line.decode("utf-8")
                if size + len(line) > limit:
                    if not page:
                        if limit < RESPONSE_LIMIT and len(line) <= RESPONSE_LIMIT:
                            raise _BatchBudgetExceeded()
                        raise ValueError("Line exceeds response limit; use read_file with byte offsets.")
                    if limit < RESPONSE_LIMIT:
                        budget_hit = True
                    stopped = True
                else:
                    page.append(line)
                    size += len(line)
    if start > total_lines + 1:
        raise ValueError(f"File has {total_lines} lines; first line is 1.")
    following = start + len(page)
    result = {"path": str(path), "sha256": hasher.hexdigest(), "start_line": start, "total_lines": total_lines,
              "text": "".join(page), "next_line": following if following <= total_lines else None}
    if budget_hit:
        result["budget_truncated"] = True
    return result


def _unique_in_range(pattern, text, beg, end):
    """Return the single match whose start falls in [beg, end), None if absent, or False if ambiguous."""
    first = pattern.search(text, beg)
    if not first or first.start() >= end:
        return None
    second = pattern.search(text, first.start() + 1)
    if second and second.start() < end:
        return False
    return first


def _find_closest_patch_hint(
    original: str,
    needle: str,
    *,
    start_line: int | None = None,
) -> str:
    """Return a bounded fuzzy-match hint when old_text is not found, or '' if skipped/no close match."""
    if (
        not original
        or not needle
        or len(original) > _HINT_MAX_FILE_CHARS
        or len(needle) > _HINT_MAX_NEEDLE_CHARS
    ):
        return ""
    file_lines = original.splitlines()
    needle_lines = needle.splitlines()
    if (
        not file_lines
        or not needle_lines
        or len(file_lines) > _HINT_MAX_FILE_LINES
        or len(needle_lines) > _HINT_MAX_NEEDLE_LINES
    ):
        return ""
    norm_needle = "\n".join(ln.strip() for ln in needle_lines)
    if not norm_needle.strip():
        return ""

    win = len(needle_lines)
    max_start = max(0, len(file_lines) - win)
    candidates: list[int] = []
    seen: set[int] = set()

    def _add(idx: int) -> None:
        if 0 <= idx <= max_start and idx not in seen and len(candidates) < _HINT_MAX_CANDIDATES:
            seen.add(idx)
            candidates.append(idx)

    if start_line is not None:
        anchor = max(0, min(max_start, start_line - 1))
        lo = max(0, anchor - 60)
        hi = min(max_start, anchor + 60)
        for idx in range(lo, hi + 1):
            _add(idx)

    first_sig = next((ln.strip() for ln in needle_lines if ln.strip()), "")[:24]
    if first_sig and len(candidates) < _HINT_MAX_CANDIDATES:
        for idx in range(max_start + 1):
            if first_sig in file_lines[idx]:
                _add(idx)
                if len(candidates) >= _HINT_MAX_CANDIDATES:
                    break

    remaining = _HINT_MAX_CANDIDATES - len(candidates)
    if remaining > 0:
        total = max_start + 1
        step = max(1, total // remaining)
        for idx in range(0, total, step):
            _add(idx)
            if len(candidates) >= _HINT_MAX_CANDIDATES:
                break

    stripped_lines = [ln.strip() for ln in file_lines]
    best_ratio = 0.0
    best_start = -1
    for idx in candidates:
        chunk = "\n".join(stripped_lines[idx : idx + win])
        ratio = difflib.SequenceMatcher(None, norm_needle, chunk, autojunk=False).ratio()
        if ratio > best_ratio:
            best_ratio = ratio
            best_start = idx

    if best_start < 0 or best_ratio < _HINT_MIN_RATIO:
        return ""

    end_line = min(len(file_lines), best_start + win)
    preview_end = min(end_line, best_start + 6)
    preview = "\n".join(
        f"L{lineno}: {file_lines[lineno - 1][:120]}"
        for lineno in range(best_start + 1, preview_end + 1)
    )
    if len(preview) > 420:
        preview = preview[:417] + "..."
    pct = int(round(best_ratio * 100))
    return f" Closest match near L{best_start + 1}-L{end_line} ({pct}% similar):\n{preview}"


def _find_edit_match(original, offsets, needle, start_line, edit_index):
    """Locate old_text safely: exact at start_line -> unique whole-doc/nearby -> unique trailing-ws-tolerant."""
    exact_pattern = re.compile(r"\r?\n".join(re.escape(s) for s in needle.split("\n")))
    doc_len = len(original)

    if start_line is not None and start_line <= len(offsets):
        beg = offsets[start_line - 1]
        end = offsets[start_line] if start_line < len(offsets) else doc_len
        hit = _unique_in_range(exact_pattern, original, beg, end)
        if hit is False:
            raise ValueError(f"Edit {edit_index}: old_text is ambiguous; include context or a start_line.")
        if hit is not None:
            return hit

    # Fallback 1: exact match unique across whole document (handles off-by-N start_line).
    whole_hit = _unique_in_range(exact_pattern, original, 0, doc_len)
    if whole_hit is not None and whole_hit is not False:
        return whole_hit

    # Fallback 2: if exact match exists in multiple places, allow unique match within +-5 lines of start_line.
    if whole_hit is False and start_line is not None:
        win_beg = offsets[max(0, start_line - 6)]
        win_end_idx = min(len(offsets), start_line + 5)
        win_end = offsets[win_end_idx] if win_end_idx < len(offsets) else doc_len
        near_hit = _unique_in_range(exact_pattern, original, win_beg, win_end)
        if near_hit is not None and near_hit is not False:
            return near_hit

    # Fallback 3: tolerate trailing spaces/tabs per line when uniquely matched.
    lines = [s.rstrip(" \t") for s in needle.split("\n")]
    if len(lines) > 1:
        ws_pattern = re.compile(
            r"[ \t]*\r?\n".join(re.escape(s) for s in lines[:-1])
            + r"[ \t]*\r?\n"
            + re.escape(lines[-1])
            + r"[ \t]*(?=\r?\n|$)"
        )
    else:
        ws_pattern = re.compile(re.escape(lines[0]) + r"[ \t]*(?=\r?\n|$)")

    ws_hit = _unique_in_range(ws_pattern, original, 0, doc_len)
    if ws_hit is not None and ws_hit is not False:
        return ws_hit
    if ws_hit is False and start_line is not None:
        win_beg = offsets[max(0, start_line - 6)]
        win_end_idx = min(len(offsets), start_line + 5)
        win_end = offsets[win_end_idx] if win_end_idx < len(offsets) else doc_len
        ws_near = _unique_in_range(ws_pattern, original, win_beg, win_end)
        if ws_near is not None and ws_near is not False:
            return ws_near

    if start_line is not None and start_line > len(offsets):
        raise ValueError(f"Edit {edit_index}: start_line outside document.")
    if whole_hit is False or ws_hit is False:
        raise ValueError(f"Edit {edit_index}: old_text is ambiguous; include context or a start_line.")
    hint = _find_closest_patch_hint(original, needle, start_line=start_line)
    raise ValueError(f"Edit {edit_index}: old_text does not match; read_lines again.{hint}")


def make_edit(original, edits, *, target_path: Path | str | None = None):
    offsets = [0] + [m.end() for m in re.finditer("\n", original)]
    spans = []
    for i, edit in enumerate(edits, 1):
        assert_no_introduced_redactions(
            edit.new_text,
            old_text=edit.old_text,
            target_path=target_path,
        )
        needle = edit.old_text.replace("\r\n", "\n")
        match = _find_edit_match(original, offsets, needle, edit.start_line, i)
        # Preserve the local newline convention even when the client supplied LF.
        line_idx = bisect.bisect_right(offsets, match.start()) - 1
        nearby = original[offsets[line_idx]:offsets[line_idx+1]] if line_idx+1 < len(offsets) else original
        sample = match.group() if "\n" in match.group() else nearby
        first_nl = sample.find("\n")
        sep = "\r\n" if first_nl > 0 and sample[first_nl-1] == "\r" else "\n"
        spans.append((match.start(), match.end(), edit.new_text.replace("\r\n", "\n").replace("\n", sep)))
    parts, last = [], 0
    for a, b, value in sorted(spans):
        if a < last:
            raise ValueError("Overlapping edits; nothing was written.")
        parts.extend([original[last:a], value])
        last = b
    return "".join([*parts, original[last:]])


def unified(before, after, name):
    pieces = []
    for line in difflib.unified_diff(before.splitlines(keepends=True), after.splitlines(keepends=True),
                                     fromfile=f"a/{name}", tofile=f"b/{name}"):
        pieces.append(line if line.endswith("\n") else line + "\n\\ No newline at end of file\n")
    return "".join(pieces)


def validate_syntax_memory(path: Path | str, text: str) -> str:
    """Zero-subprocess in-memory syntax check for .py/.pyi and .json files.
    Returns 'passed' if checked and valid, 'skipped' for unsupported extensions.
    Raises ValueError with line/column diagnostics on syntax error.
    """
    p = Path(path)
    ext = p.suffix.lower()
    clean = text.lstrip("\ufeff")
    if ext in (".py", ".pyi"):
        try:
            with warnings.catch_warnings():
                warnings.simplefilter("ignore", SyntaxWarning)
                compile(clean, str(p), "exec")
        except (SyntaxError, ValueError) as exc:
            lineno = getattr(exc, "lineno", None) or "?"
            msg = getattr(exc, "msg", None) or str(exc)
            raise ValueError(
                f"Syntax check failed in {p.name} (line {lineno}): {msg}. Nothing was written."
            ) from exc
        return "passed"
    if ext == ".json":
        try:
            json.loads(clean)
        except json.JSONDecodeError as exc:
            raise ValueError(
                f"JSON syntax check failed in {p.name} (line {exc.lineno}, col {exc.colno}): {exc.msg}. Nothing was written."
            ) from exc
        return "passed"
    return "skipped"


def patch_at(path, name, expected, edits, dry_run, *, undo_ctx=None, check_syntax: bool = False, session_key: str | None = None):
    eff_session_key = session_key if session_key is not None else current_patch_session_key()
    with _writers, pin_parents(path):
        sha, before = read_text(path)
        if sha != expected:
            status, _, age_s = classify_stale_patch(
                path, expected, sha, edits, session_key=eff_session_key
            )
            if status == "exact_replay":
                return _build_already_applied_result(path, expected, sha)
            if status == "recent_different_edits":
                raise ValueError(format_recent_stale_error(expected, sha, age_s))
            raise ValueError(f"Stale sha256. Current sha256={sha}; re-read before editing.")
        after = make_edit(before, edits, target_path=path)
        syntax_status = validate_syntax_memory(path, after) if check_syntax else "disabled"
        data = after.encode()
        if len(data) > MAX_FILE:
            raise ValueError("Result would exceed the 8 MiB project text limit.")
        diff = unified(before, after, name)
        after_sha = hashlib.sha256(data).hexdigest()
        changed = before != after
        if changed and not dry_run:
            _, mode = prepare_write_target(path, overwrite=True)
            fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".bridge-edit-")
            try:
                with os.fdopen(fd, "wb") as f:
                    f.write(data)
                    set_file_mode(f.fileno(), mode)
                if read_text(path)[0] != sha:
                    raise ValueError("File changed while staging this edit; nothing was written.")
                if undo_ctx is not None:
                    capture_snapshot(
                        undo_ctx["state_dir"],
                        undo_ctx["project"],
                        path,
                        undo_ctx["checkout"],
                        "apply_patch",
                    )
                commit_temp_file(tmp, path, exists=True, overwrite=True)
            finally:
                Path(tmp).unlink(missing_ok=True)
            _record_recent_patch(path, sha, after_sha, edits, eff_session_key)
    return {"path": str(path), "before_sha256": sha, "after_sha256": after_sha,
            "changed": changed, "written": changed and not dry_run, "syntax_check": syntax_status,
            "diff": diff[:RESPONSE_LIMIT], "diff_truncated": len(diff) > RESPONSE_LIMIT}


def _batch_budget_entry(path: str, batch_limit: int) -> dict:
    return {
        "requested_path": path,
        "ok": False,
        "budget_exceeded": True,
        "error": (
            f"Batch payload budget ({batch_limit} chars) exhausted; "
            "re-request remaining items in a follow-up read_project_files/read_lines call."
        ),
    }


def _page_payload_chars(page: dict) -> int:
    text = page.get("text")
    return len(text) if isinstance(text, str) else len(json.dumps(page, ensure_ascii=False))


def _read_batch(projects, files, project, worktree, *, batch_limit: int = BATCH_RESPONSE_LIMIT):
    _, _, checkout = projects.select(project, worktree)
    results, file_cache, symbol_cache = [], {}, {}
    remaining = max(1, int(batch_limit))
    budget_exhausted, ok_count = False, 0
    for item in files:
        if remaining <= 0 or (ok_count > 0 and remaining < _MIN_BATCH_ITEM_BUDGET):
            budget_exhausted = True
            results.append(_batch_budget_entry(item.path, batch_limit))
            continue
        item_limit = min(RESPONSE_LIMIT, remaining)
        try:
            target = projects.path(checkout, item.path)
            if item.symbol and item.symbol.strip():
                cached_file = file_cache.get(target)
                if cached_file is None:
                    sha, text = read_text(target)
                    cached_file = (sha, text, _LINE_KEEPENDS_RE.findall(text) if text else [])
                    file_cache[target] = cached_file
                preparsed = symbol_cache.get(target)
                if preparsed is None:
                    preparsed = parse_symbols(target, cached_file[1])
                    symbol_cache[target] = preparsed
                page = read_symbol_at(
                    target, item.symbol, item.max_lines, limit=item_limit, cached_file=cached_file, preparsed=preparsed
                )
            elif target in file_cache:
                sha, text, all_lines = file_cache[target]
                page = _slice_lines_from_text(
                    target, sha, text, item.start_line, item.max_lines, limit=item_limit, all_lines=all_lines
                )
            else:
                page = lines_at(target, item.start_line, item.max_lines, limit=item_limit)
            remaining = max(0, remaining - _page_payload_chars(page))
            if page.get("budget_truncated"):
                budget_exhausted = True
            ok_count += 1
            results.append({"requested_path": item.path, "ok": True, **page})
        except _BatchBudgetExceeded:
            budget_exhausted, remaining = True, 0
            results.append(_batch_budget_entry(item.path, batch_limit))
        except (OSError, ValueError, UnicodeError) as exc:
            results.append({"requested_path": item.path, "ok": False, "error": str(exc)})
    payload = {"checkout": str(checkout), "results": results}
    if budget_exhausted:
        payload["batch_budget_truncated"] = True
        payload["batch_budget_chars"] = batch_limit
    return payload


def add_edit_tools(mcp, projects, *, state_dir=None):
    def _read_lines_sync(path: str, start_line: int, max_lines: int,
                         symbol: str | None, project: str | None, worktree: str | None) -> dict:
        _, _, checkout = projects.select(project, worktree)
        target = projects.path(checkout, path)
        if symbol and symbol.strip():
            return read_symbol_at(target, symbol, max_lines)
        return lines_at(target, start_line, max_lines)

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=False))
    async def read_lines(path: str, start_line: Annotated[int, Field(ge=1)] = 1,
                         max_lines: Annotated[int, Field(ge=1, le=400)] = 100,
                         symbol: Annotated[str | None, Field(max_length=160)] = None,
                         project: str | None = None, worktree: str | None = None) -> dict:
        """Read numbered UTF-8 lines (1-based) with whole-file sha256 for apply_patch. Pass symbol='__outline__' for an outline or a symbol name to jump to its definition."""
        return await asyncio.to_thread(_read_lines_sync, path, start_line, max_lines, symbol, project, worktree)

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=False))
    async def read_project_files(
        files: Annotated[list[FilePage], Field(min_length=1, max_length=12)],
        project: str | None = None, worktree: str | None = None,
    ) -> dict:
        """Batch-read up to 12 UTF-8 file ranges, symbols, or outlines in one call. Pass optional symbol ('Class.method', name, or '__outline__') per item. Returns full-file sha256, range, and next_line; failed/deferred items reported separately."""
        return await asyncio.to_thread(_read_batch, projects, files, project, worktree)

    def _apply_patch_sync(path: str, expected_sha256: str, edits: list[Edit],
                          dry_run: bool, check_syntax: bool,
                          project: str | None, worktree: str | None) -> dict:
        proj_id, _, checkout = projects.select(project, worktree)
        dest = projects.path(checkout, path)
        undo_ctx = (
            {"state_dir": state_dir, "project": proj_id, "checkout": checkout}
            if state_dir is not None
            else None
        )
        return patch_at(
            dest,
            str(dest.relative_to(checkout)),
            expected_sha256,
            edits,
            dry_run,
            undo_ctx=undo_ctx,
            check_syntax=check_syntax,
        )

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True, openWorldHint=False))
    async def apply_patch(path: str, expected_sha256: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")],
                          edits: Annotated[list[Edit], Field(min_length=1, max_length=24)],
                          dry_run: bool = False, check_syntax: bool = False,
                          project: str | None = None, worktree: str | None = None) -> dict:
        """Replace exact old_text with new_text in an existing file (rejects stale hashes/ambiguity). start_line disambiguates; dry_run previews diff; check_syntax=true validates .py/.json. Exact same-session replays return already_applied=true."""
        return await asyncio.to_thread(_apply_patch_sync, path, expected_sha256, edits, dry_run, check_syntax, project, worktree)
