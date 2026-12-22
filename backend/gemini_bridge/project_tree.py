import asyncio
import codecs
import fnmatch
import os
import re
import stat
import subprocess
from contextlib import contextmanager
from pathlib import Path
from itertools import chain
from typing import Annotated, Literal

from mcp.types import ToolAnnotations
from pydantic import Field
from pathspec import GitIgnoreSpec
from .project_registry import git
from .platform_files import pin_parents, open_read, validate_windows_path


MAX_TEXT_FILE_BYTES = 4 * 1024 * 1024

TEXT_SKIP_BINARY_EXTS: frozenset[str] = frozenset({
    # 图片（严格不含 .svg）
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".tif", ".tiff",
    ".psd", ".heic", ".heif", ".avif", ".raw", ".cr2", ".nef",
    # 音视频（严格不含 .ts）
    ".mp3", ".mp4", ".wav", ".flac", ".ogg", ".m4a", ".aac", ".wma",
    ".avi", ".mov", ".mkv", ".webm", ".wmv", ".flv", ".m4v",
    # 压缩与归档
    ".zip", ".7z", ".rar", ".tar", ".gz", ".tgz", ".bz2", ".xz", ".zst", ".cab", ".iso", ".dmg",
    # 数据库与二进制索引/镜像
    ".db", ".sqlite", ".sqlite3", ".db-shm", ".db-wal", ".sqlite3-shm", ".sqlite3-wal",
    ".mdb", ".accdb", ".pack", ".idx",
    # 富文档与字体
    ".pdf", ".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".epub",
    ".woff", ".woff2", ".ttf", ".otf", ".eot",
    # 可执行、动态库与编译产物
    ".exe", ".dll", ".so", ".dylib", ".pyd", ".pyc", ".pyo",
    ".class", ".jar", ".war", ".o", ".obj", ".lib", ".a", ".wasm", ".node",
    # 原始二进制与模型权重
    ".bin", ".dat", ".pt", ".pth", ".onnx", ".safetensors", ".gguf", ".ckpt",
})

_EXPLICIT_EXT_RE = re.compile(r"(\.[a-z0-9][a-z0-9_-]*)$")


def _extract_bypass_exts(glob_pattern: str) -> frozenset[str]:
    """Return lower-case extensions explicitly requested by glob (e.g. '*.bin', 'a/foo.dat')."""
    base = glob_pattern.rsplit("/", 1)[-1].casefold()
    m = _EXPLICIT_EXT_RE.search(base)
    if not m:
        return frozenset()
    ext = m.group(1)
    if ext in TEXT_SKIP_BINARY_EXTS:
        return frozenset({ext})
    return frozenset()


def _is_skipped_binary_ext(rel_casefolded: str, *, single_file: bool, bypass_exts: frozenset[str]) -> bool:
    if single_file:
        return False
    _, ext = os.path.splitext(rel_casefolded)
    return bool(ext and ext in TEXT_SKIP_BINARY_EXTS and ext not in bypass_exts)


def _build_bytes_prefilter(query: str, case_sensitive: bool):
    """Return a callable (data: bytes) -> bool, or None when UTF-8 text pre-check is required."""
    if case_sensitive:
        needle_bytes = query.encode("utf-8")
        return lambda data: needle_bytes in data
    if query.lower() == query.upper() == query.casefold():
        needle_bytes = query.encode("utf-8")
        return lambda data: needle_bytes in data
    # Any string whose non-ASCII chars are all case-invariant (pure ASCII or CJK+ASCII mix):
    # re.IGNORECASE on bytes only folds ASCII A-Z/a-z and matches >=0x80 bytes literally.
    if all(ch.isascii() or (ch.lower() == ch.upper() == ch.casefold()) for ch in query):
        parts = [
            re.escape(ch.encode("ascii")) if ch.isascii() else re.escape(ch.encode("utf-8"))
            for ch in query
        ]
        bytes_pattern = re.compile(b"".join(parts), re.IGNORECASE)
        return lambda data: bytes_pattern.search(data) is not None
    # Non-ASCII case-sensitive letters (e.g. Ü/ü, ß, Cyrillic, Greek): fallback to decoded search.
    return None


def _has_git_marker(checkout: Path) -> bool:
    for parent in (checkout, *checkout.parents):
        try:
            if (parent / ".git").exists():
                return True
        except OSError:
            continue
    return False


def checked_path(projects, checkout, value):
    if os.name == "nt":
        validate_windows_path(value)
    given = checkout / value
    if ".." in given.parts or not given.is_relative_to(checkout):
        raise PermissionError("Path must be inside the selected checkout.")
    canonical = projects.path(checkout, str(given))
    if canonical != given:
        raise PermissionError("Symlinks are not allowed for this operation.")
    return canonical


@contextmanager
def regular_at(checkout, path):
    parts = path.relative_to(checkout).parts
    if not parts or any(s.casefold()==".git" for s in parts) or ".." in parts:
        raise PermissionError("Expected a project file, not a directory or Git metadata.")
    if os.name == "nt":
        with pin_parents(path), os.fdopen(open_read(path), "rb") as stream:
            yield stream, None
        return
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    parent = os.open(checkout, flags)
    try:
        for component in parts[:-1]:
            nxt = os.open(component, flags, dir_fd=parent)
            os.close(parent)
            parent = nxt
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        with os.fdopen(fd, "rb") as stream:
            if not stat.S_ISREG(os.fstat(fd).st_mode):
                raise ValueError("Only regular files are supported.")
            yield stream, parent
    finally:
        os.close(parent)


def filesystem_files(projects, checkout, folder, include_ignored):
    # Walk from the checkout so a scoped search inherits parent .gitignore files.
    # Keep only the branch leading to the requested folder before reaching it.
    start = folder if include_ignored else checkout
    rules_by_directory = {start: ()}
    for base, dirs, names in os.walk(start, followlinks=False):
        base = Path(base)
        rules = rules_by_directory.pop(base)
        try:
            checked_path(projects, checkout, base)
        except (PermissionError, FileNotFoundError):
            dirs.clear()
            continue
        ignore_file = base / ".gitignore"
        if not include_ignored and ".gitignore" in names:
            try:
                if stat.S_ISREG(ignore_file.lstat().st_mode):
                    with regular_at(checkout, ignore_file) as (stream, _):
                        first = stream.readline().removeprefix(codecs.BOM_UTF8)
                        lines = (os.fsdecode(line) for line in chain((first,), stream))
                        spec = GitIgnoreSpec.from_lines(lines)
                    rules += ((base, spec),)
            except FileNotFoundError:
                pass

        def ignored(path, directory=False):
            for origin, spec in reversed(rules):
                rel = path.relative_to(origin).as_posix() + ("/" if directory else "")
                match = spec.check_file(rel).include
                if match is not None:
                    return match
            return False

        kept = []
        for name in sorted(dirs):
            path = base / name
            if name.casefold() == ".git" or not (path.is_relative_to(folder) or folder.is_relative_to(path)):
                continue
            try:
                info = path.lstat()
            except FileNotFoundError:
                continue
            if not stat.S_ISDIR(info.st_mode) or getattr(info, "st_file_attributes", 0) & 0x400:
                continue
            if not ignored(path, directory=True):
                kept.append(name)
                rules_by_directory[path] = rules
        dirs[:] = kept
        if base.is_relative_to(folder):
            for name in sorted(names):
                if name.casefold() != ".git" and not ignored(base / name):
                    yield base / name


def files_under(projects, checkout, folder, ignored=False):
    if folder.is_file():
        canonical = checked_path(projects, checkout, folder)
        if any(part.casefold() == ".git" for part in canonical.relative_to(checkout).parts):
            raise PermissionError("Git metadata is not searchable.")
        yield canonical
        return
    if not folder.is_dir():
        raise ValueError("Search scope must be an existing file or directory.")
    if not ignored and _has_git_marker(checkout):
        rel = folder.relative_to(checkout).as_posix()
        try:
            entries = git(checkout, "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--",
                          ":(literal)" + rel if rel != "." else ".")
        except FileNotFoundError:
            pass
        except subprocess.CalledProcessError as exc:
            if not exc.stderr.startswith(b"fatal: not a git repository"):
                raise
        else:
            for name in sorted(set(os.fsdecode(v) for v in entries.split(b"\0") if v)):
                yield checkout / name
            return
    yield from filesystem_files(projects, checkout, folder, ignored)


def search(projects, project, worktree, mode, query, under, glob, case_sensitive, include_ignored, offset, limit):
    _, _, checkout = projects.select(project, worktree)
    folder = checked_path(projects, checkout, under)
    single_file = folder.is_file()
    needle = query if case_sensitive else query.casefold()
    filt = glob if case_sensitive else glob.casefold()
    pattern = re.compile(re.escape(query), 0 if case_sensitive else re.IGNORECASE)
    bypass_exts = _extract_bypass_exts(glob) if mode == "text" else frozenset()
    bytes_prefilter = _build_bytes_prefilter(query, case_sensitive) if mode == "text" else None
    skipped = 0

    def hits():
        nonlocal skipped
        for raw in files_under(projects, checkout, folder, include_ignored):
            rel = raw.relative_to(checkout).as_posix()
            name = rel if case_sensitive else rel.casefold()
            if not (fnmatch.fnmatchcase(name, filt) or fnmatch.fnmatchcase(name.rsplit("/", 1)[-1], filt)):
                continue
            if mode == "name":
                if not (
                    needle in name
                    or fnmatch.fnmatchcase(name, needle)
                    or fnmatch.fnmatchcase(name.rsplit("/", 1)[-1], needle)
                ):
                    continue
                try:
                    path = checked_path(projects, checkout, raw)
                    if not path.is_file():
                        continue
                except OSError:
                    skipped += 1
                    continue
                yield {"path": rel}
                continue

            # mode == "text"
            rel_lower = rel.casefold() if case_sensitive else name
            if _is_skipped_binary_ext(rel_lower, single_file=single_file, bypass_exts=bypass_exts):
                skipped += 1
                continue
            try:
                path = checked_path(projects, checkout, raw)
                st = path.lstat()
                if not stat.S_ISREG(st.st_mode):
                    continue
                if st.st_size > MAX_TEXT_FILE_BYTES:
                    skipped += 1
                    continue
                with regular_at(checkout, path) as (stream, _):
                    if os.fstat(stream.fileno()).st_size > MAX_TEXT_FILE_BYTES:
                        skipped += 1
                        continue
                    head = stream.read(8192)
                    if b"\x00" in head:
                        skipped += 1
                        continue
                    data = head + stream.read(MAX_TEXT_FILE_BYTES + 1 - len(head))
                if len(data) > MAX_TEXT_FILE_BYTES:
                    skipped += 1
                    continue
                if bytes_prefilter is not None:
                    if not bytes_prefilter(data):
                        continue
                    text = data.decode("utf-8")
                else:
                    text = data.decode("utf-8")
                    if not pattern.search(text):
                        continue
                for line_no, line in enumerate(text.splitlines(), 1):
                    if hit := pattern.search(line):
                        left = max(0, hit.start() - 70)
                        yield {
                            "path": rel,
                            "line": line_no,
                            "column": hit.start() + 1,
                            "excerpt": line[left : left + 220],
                        }
            except (OSError, UnicodeDecodeError):
                skipped += 1
    matches = []
    for i, hit in enumerate(hits()):
        if i >= offset:
            matches.append(hit)
            if len(matches) > limit:
                break
    return {"checkout": str(checkout), "mode": mode, "matches": matches[:limit],
            "next_offset": offset + limit if len(matches) > limit else None, "files_skipped_so_far": skipped,
            "includes_untracked": True, "includes_ignored": include_ignored}


def add_search(mcp, projects):
    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=False))
    async def search_files(query: Annotated[str, Field(min_length=1, max_length=512)],
                           mode: Literal["name","text"]="name", under: str=".", glob: str="*",
                           case_sensitive: bool=False, include_ignored: bool=False,
                           offset: Annotated[int, Field(ge=0)]=0, limit: Annotated[int, Field(ge=1,le=120)]=40,
                           project: str | None=None, worktree: str | None=None) -> dict:
        """Search files or code text in a local project checkout including untracked files (在本机项目/本地代码里按文件名或关键词搜索，优先于云端工作区). Name mode matches substring or glob (including binary art/music names); text mode finds literal UTF-8 lines up to 4 MiB/file. Filter by under (a directory or a single file path) and glob. Without Git or outside a repository, walks the project using local .gitignore rules. Set include_ignored=true to also scan ignored outputs. Never follows symlinks."""
        return await asyncio.to_thread(search, projects,project,worktree,mode,query,under,glob,case_sensitive,include_ignored,offset,limit)
