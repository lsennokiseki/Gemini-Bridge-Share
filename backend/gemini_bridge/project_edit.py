import asyncio
import bisect
import difflib
import hashlib
import os
import re
import stat
import tempfile
import threading
from pathlib import Path
from typing import Annotated

from mcp.types import ToolAnnotations
from pydantic import BaseModel, Field

from .platform_files import open_read, set_file_mode, pin_parents
from .files import commit_temp_file, prepare_write_target
from .undo_store import capture_snapshot


MAX_FILE = 8 * 1024 * 1024
RESPONSE_LIMIT = 48_000
_writers = threading.Lock()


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


def lines_at(path, start, count):
    fd = open_read(path)
    hasher = hashlib.sha256()
    page = []
    size = 0
    total_lines = 0
    stopped = False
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
                if size + len(line) > RESPONSE_LIMIT:
                    if not page:
                        raise ValueError("Line exceeds response limit; use read_file with byte offsets.")
                    stopped = True
                else:
                    page.append(line)
                    size += len(line)
    if start > total_lines + 1:
        raise ValueError(f"File has {total_lines} lines; first line is 1.")
    following = start + len(page)
    return {"path": str(path), "sha256": hasher.hexdigest(), "start_line": start, "total_lines": total_lines,
            "text": "".join(page), "next_line": following if following <= total_lines else None}


def _unique_in_range(pattern, text, beg, end):
    """Return the single match whose start falls in [beg, end), None if absent, or False if ambiguous."""
    first = pattern.search(text, beg)
    if not first or first.start() >= end:
        return None
    second = pattern.search(text, first.start() + 1)
    if second and second.start() < end:
        return False
    return first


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
    raise ValueError(f"Edit {edit_index}: old_text does not match; read_lines again.")


def make_edit(original, edits):
    offsets = [0] + [m.end() for m in re.finditer("\n", original)]
    spans = []
    for i, edit in enumerate(edits, 1):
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


def patch_at(path, name, expected, edits, dry_run, *, undo_ctx=None):
    with _writers, pin_parents(path):
        sha, before = read_text(path)
        if sha != expected:
            raise ValueError(f"Stale sha256. Current sha256={sha}; re-read before editing.")
        after = make_edit(before, edits)
        data = after.encode()
        if len(data) > MAX_FILE:
            raise ValueError("Result would exceed the 8 MiB project text limit.")
        diff = unified(before, after, name)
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
    return {"path": str(path), "before_sha256": sha, "after_sha256": hashlib.sha256(data).hexdigest(),
            "changed": changed, "written": changed and not dry_run,
            "diff": diff[:RESPONSE_LIMIT], "diff_truncated": len(diff) > RESPONSE_LIMIT}


def _read_batch(projects, files, project, worktree):
    _, _, checkout = projects.select(project, worktree)
    results = []
    for item in files:
        try:
            page = lines_at(projects.path(checkout, item.path), item.start_line, item.max_lines)
            results.append({"requested_path": item.path, "ok": True, **page})
        except (OSError, ValueError, UnicodeError) as exc:
            results.append({"requested_path": item.path, "ok": False, "error": str(exc)})
    return {"checkout": str(checkout), "results": results}


def add_edit_tools(mcp, projects, *, state_dir=None):
    def _read_lines_sync(path: str, start_line: int, max_lines: int,
                         project: str | None, worktree: str | None) -> dict:
        _, _, checkout = projects.select(project, worktree)
        return lines_at(projects.path(checkout, path), start_line, max_lines)

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=False))
    async def read_lines(path: str, start_line: Annotated[int, Field(ge=1)] = 1,
                         max_lines: Annotated[int, Field(ge=1, le=400)] = 100,
                         project: str | None = None, worktree: str | None = None) -> dict:
        """Read numbered lines (1-based) of a local UTF-8 source/project file (按行号读取本机项目代码/文本文件). Returns exact text, next_line and whole-file sha256 for apply_patch."""
        return await asyncio.to_thread(_read_lines_sync, path, start_line, max_lines, project, worktree)

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=False))
    async def read_project_files(
        files: Annotated[list[FilePage], Field(min_length=1, max_length=12)],
        project: str | None = None, worktree: str | None = None,
    ) -> dict:
        """Batch-read up to 12 local project UTF-8 file ranges in one call (批量读取本机项目多个代码/文本文件). Each result includes its full-file sha256 for apply_patch, numbered range and next_line. Paths stay in the selected checkout; a failed file is reported separately without losing other results."""
        return await asyncio.to_thread(_read_batch, projects, files, project, worktree)

    def _apply_patch_sync(path: str, expected_sha256: str, edits: list[Edit],
                          dry_run: bool, project: str | None, worktree: str | None) -> dict:
        proj_id, _, checkout = projects.select(project, worktree)
        dest = projects.path(checkout, path)
        undo_ctx = (
            {"state_dir": state_dir, "project": proj_id, "checkout": checkout}
            if state_dir is not None
            else None
        )
        return patch_at(dest, str(dest.relative_to(checkout)), expected_sha256, edits, dry_run, undo_ctx=undo_ctx)

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True, openWorldHint=False))
    async def apply_patch(path: str, expected_sha256: Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")],
                          edits: Annotated[list[Edit], Field(min_length=1, max_length=24)],
                          dry_run: bool = False, project: str | None = None, worktree: str | None = None) -> dict:
        """Edit an existing local project file by replacing exact old_text with new_text (精准修改本机代码/项目文件，优先使用，会弹出本机 Diff 审批); all edits refer to the original. Rejects stale hashes, ambiguous or overlapping matches. Optional start_line disambiguates; dry_run previews the unified diff."""
        return await asyncio.to_thread(_apply_patch_sync, path, expected_sha256, edits, dry_run, project, worktree)
