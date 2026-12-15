"""Automatic pre-mutation Undo snapshot store (standard library only).

Stores pre-overwrite / pre-patch file snapshots under ``%LOCALAPPDATA%\\GeminiBridge\\undo\\``
with an independent JSON index (``undo/index.json``) so there is zero lock contention with
``control.sqlite3`` and snapshots never pollute user project directories.
"""

from __future__ import annotations

from datetime import datetime
import difflib
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import secrets
import stat
import tempfile
import threading
import time

logger = logging.getLogger(__name__)

MAX_UNDO_FILE_BYTES = 8 * 1024 * 1024
MAX_SNAPSHOTS_PER_PROJECT = 30
MAX_TOTAL_SNAPSHOTS = 200
MAX_TOTAL_BYTES = 100 * 1024 * 1024

_UNDO_LOCK = threading.RLock()
_SAFE_DIR_RE = re.compile(r"[^a-zA-Z0-9_.-]+")


def _undo_root(state_dir: Path) -> Path:
    return Path(state_dir) / "undo"


def _index_path(state_dir: Path) -> Path:
    return _undo_root(state_dir) / "index.json"


def _safe_project_dir(project: str | None) -> str:
    cleaned = _SAFE_DIR_RE.sub("_", (project or "default").strip()).strip("._")
    return cleaned or "default"


def _read_index(index_path: Path) -> list[dict]:
    """Read undo/index.json with brief Windows retries; return [] if missing or corrupt."""
    if not index_path.exists():
        return []
    for attempt in range(6):
        try:
            raw = index_path.read_text(encoding="utf-8")
            data = json.loads(raw)
            return data if isinstance(data, list) else []
        except FileNotFoundError:
            return []
        except (OSError, json.JSONDecodeError):
            if attempt < 5:
                time.sleep(0.05)
                continue
            return []
    return []


def _write_index_atomic(index_path: Path, items: list[dict]) -> None:
    """Atomically write undo/index.json via same-directory temp file + os.replace."""
    index_path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(items, indent=2, ensure_ascii=False).encode("utf-8")
    fd, tmp_name = tempfile.mkstemp(prefix=".undo-index-", dir=index_path.parent)
    tmp_path = Path(tmp_name)
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(payload)
        last_err: OSError | None = None
        for attempt in range(8):
            try:
                os.replace(tmp_name, index_path)
                last_err = None
                break
            except OSError as exc:
                last_err = exc
                if attempt < 7:
                    time.sleep(0.03)
        if last_err is not None:
            raise last_err
    finally:
        tmp_path.unlink(missing_ok=True)


def _delete_backup_file(undo_root: Path, entry: dict) -> None:
    rel = entry.get("backup_rel_path")
    if not rel:
        return
    try:
        bak = (undo_root / rel).resolve()
        if bak.is_relative_to(undo_root.resolve()):
            bak.unlink(missing_ok=True)
    except OSError:
        pass


def _prune_locked(undo_root: Path, items: list[dict]) -> list[dict]:
    """Enforce per-project count, global count, and global byte caps (oldest evicted first)."""
    evicted: list[dict] = []

    # 1. Per-project cap: keep newest MAX_SNAPSHOTS_PER_PROJECT per project
    by_proj_counts: dict[str, int] = {}
    kept_rev: list[dict] = []
    for entry in reversed(items):
        proj = str(entry.get("project") or "default")
        cnt = by_proj_counts.get(proj, 0)
        if cnt < MAX_SNAPSHOTS_PER_PROJECT:
            by_proj_counts[proj] = cnt + 1
            kept_rev.append(entry)
        else:
            evicted.append(entry)
    kept = list(reversed(kept_rev))

    # 2. Global count cap: keep newest MAX_TOTAL_SNAPSHOTS
    if len(kept) > MAX_TOTAL_SNAPSHOTS:
        overflow = len(kept) - MAX_TOTAL_SNAPSHOTS
        evicted.extend(kept[:overflow])
        kept = kept[overflow:]

    # 3. Global byte cap: evict oldest while total bytes exceed MAX_TOTAL_BYTES
    total_bytes = sum(int(e.get("bytes_before") or 0) for e in kept)
    while len(kept) > 1 and total_bytes > MAX_TOTAL_BYTES:
        oldest = kept.pop(0)
        total_bytes -= int(oldest.get("bytes_before") or 0)
        evicted.append(oldest)

    for entry in evicted:
        _delete_backup_file(undo_root, entry)

    return kept


def capture_snapshot(
    state_dir: Path,
    project: str,
    target_path: Path,
    project_root: Path | None,
    action: str,
) -> dict | None:
    """Capture pre-mutation snapshot of an existing regular file. Never raises to callers."""
    try:
        target = Path(target_path)
        if not target.exists():
            return None
        info = target.stat()
        if not stat.S_ISREG(info.st_mode):
            return None
        if info.st_size > MAX_UNDO_FILE_BYTES:
            logger.info("undo_skipped_too_large: %s (%d bytes)", target, info.st_size)
            return None

        payload = target.read_bytes()
        if len(payload) > MAX_UNDO_FILE_BYTES:
            logger.info("undo_skipped_too_large: %s (%d bytes)", target, len(payload))
            return None

        sha256_before = hashlib.sha256(payload).hexdigest()
        now = datetime.now().astimezone()
        snapshot_id = f"{now.strftime('%Y%m%d_%H%M%S')}_{secrets.token_hex(3)}"
        proj_id = (project or "default").strip() or "default"
        proj_dir_name = _safe_project_dir(proj_id)

        target_resolved = target.resolve()
        rel_path = target_resolved.name
        if project_root is not None:
            try:
                rel_path = str(target_resolved.relative_to(Path(project_root).resolve()))
            except ValueError:
                rel_path = target_resolved.name

        undo_root = _undo_root(state_dir)
        backup_rel = f"{proj_dir_name}/{snapshot_id}.bak"
        backup_file = undo_root / proj_dir_name / f"{snapshot_id}.bak"
        backup_file.parent.mkdir(parents=True, exist_ok=True)
        backup_file.write_bytes(payload)

        entry = {
            "snapshot_id": snapshot_id,
            "project": proj_id,
            "rel_path": rel_path,
            "abs_path": str(target_resolved),
            "action": action,
            "sha256_before": sha256_before,
            "bytes_before": len(payload),
            "created_at": now.isoformat(timespec="seconds"),
            "backup_rel_path": backup_rel,
            "restored": False,
            "restored_at": None,
        }

        idx_path = _index_path(state_dir)
        with _UNDO_LOCK:
            items = _read_index(idx_path)
            items.append(entry)
            items = _prune_locked(undo_root, items)
            _write_index_atomic(idx_path, items)
        return entry
    except Exception as exc:
        logger.warning("Undo snapshot failed for %s: %s", target_path, exc)
        return None


def list_snapshots(
    state_dir: Path,
    *,
    project: str | None = None,
    limit: int = 30,
) -> list[dict]:
    """Return newest-first snapshot metadata entries."""
    idx_path = _index_path(state_dir)
    with _UNDO_LOCK:
        items = _read_index(idx_path)
    if project:
        items = [e for e in items if str(e.get("project") or "") == project]
    items = list(reversed(items))
    if limit is not None and limit > 0:
        return items[:limit]
    return items


def _find_entry(state_dir: Path, snapshot_id: str) -> tuple[dict, Path]:
    idx_path = _index_path(state_dir)
    with _UNDO_LOCK:
        items = _read_index(idx_path)
    matched = next((e for e in items if e.get("snapshot_id") == snapshot_id), None)
    if matched is None:
        raise ValueError(f"Unknown snapshot_id: {snapshot_id!r}")
    undo_root = _undo_root(state_dir).resolve()
    backup_rel = matched.get("backup_rel_path") or ""
    backup_file = (undo_root / backup_rel).resolve()
    if not backup_file.is_relative_to(undo_root) or not backup_file.is_file():
        raise ValueError(f"Snapshot backup payload is missing for {snapshot_id!r}.")
    return matched, backup_file


def diff_snapshot(state_dir: Path, snapshot_id: str) -> str:
    """Return unified diff between snapshot payload and current file on disk."""
    entry, backup_file = _find_entry(state_dir, snapshot_id)
    snap_bytes = backup_file.read_bytes()
    snap_sha = hashlib.sha256(snap_bytes).hexdigest()

    target = Path(entry["abs_path"])
    if target.exists() and target.is_file():
        curr_bytes = target.read_bytes()
        curr_sha = hashlib.sha256(curr_bytes).hexdigest()
        curr_exists = True
    else:
        curr_bytes = b""
        curr_sha = None
        curr_exists = False

    is_binary = b"\x00" in snap_bytes or b"\x00" in curr_bytes
    snap_text: str | None = None
    curr_text: str | None = None
    if not is_binary:
        try:
            snap_text = snap_bytes.decode("utf-8")
            curr_text = curr_bytes.decode("utf-8")
        except UnicodeDecodeError:
            is_binary = True

    if is_binary:
        if not curr_exists:
            return (
                f"Binary file diff summary for {entry['rel_path']} ({snapshot_id}):\n"
                f"  snapshot: {len(snap_bytes)} bytes, sha256={snap_sha}\n"
                f"  current : (file does not exist on disk)\n"
            )
        same = "identical" if snap_sha == curr_sha else "different"
        return (
            f"Binary file diff summary for {entry['rel_path']} ({snapshot_id}) [{same}]:\n"
            f"  snapshot: {len(snap_bytes)} bytes, sha256={snap_sha}\n"
            f"  current : {len(curr_bytes)} bytes, sha256={curr_sha}\n"
        )

    assert snap_text is not None and curr_text is not None
    if curr_exists and snap_text == curr_text:
        return f"No differences: current file matches snapshot {snapshot_id} ({entry['rel_path']}).\n"

    diff_lines = list(
        difflib.unified_diff(
            snap_text.splitlines(keepends=True),
            curr_text.splitlines(keepends=True),
            fromfile=f"snapshot/{snapshot_id}/{entry['rel_path']}",
            tofile=f"current/{entry['rel_path']}" if curr_exists else f"deleted/{entry['rel_path']}",
        )
    )
    out = []
    for line in diff_lines:
        out.append(line if line.endswith("\n") else line + "\n\\ No newline at end of file\n")
    return "".join(out)


def _validate_project_boundary(target: Path, project: str, projects_config: dict) -> Path:
    """Verify target remains inside the registered project's root directory."""
    projects_map = projects_config.get("projects") if isinstance(projects_config, dict) else None
    if not isinstance(projects_map, dict) or not projects_map:
        raise PermissionError("No registered projects found; refusing to restore snapshot.")

    spec = projects_map.get(project)
    if isinstance(spec, dict) and spec.get("root"):
        root = Path(spec["root"]).resolve()
        if target.is_relative_to(root):
            return root
        raise PermissionError(
            f"Refusing to restore {target}: path is outside registered project {project!r} root ({root})."
        )

    # Fallback: check if target falls inside any currently registered project root
    for _, pspec in projects_map.items():
        if isinstance(pspec, dict) and pspec.get("root"):
            root = Path(pspec["root"]).resolve()
            if target.is_relative_to(root):
                return root

    raise PermissionError(
        f"Refusing to restore {target}: project {project!r} is not registered and path is outside all registered projects."
    )


def restore_snapshot(
    state_dir: Path,
    snapshot_id: str,
    *,
    projects_config: dict | None = None,
) -> dict:
    """Atomically restore target file from snapshot after validating project boundary and saving a reverse snapshot."""
    from .files import write_bytes_atomic

    entry, backup_file = _find_entry(state_dir, snapshot_id)
    payload_bytes = backup_file.read_bytes()
    snap_sha = hashlib.sha256(payload_bytes).hexdigest()

    target = Path(entry["abs_path"]).resolve()
    proj_id = str(entry.get("project") or "default")
    matched_root: Path | None = None
    if projects_config is not None:
        matched_root = _validate_project_boundary(target, proj_id, projects_config)

    # Save a reverse snapshot ("反悔快照") if current file exists and differs
    reverse_entry: dict | None = None
    if target.exists():
        info = target.stat()
        if stat.S_ISREG(info.st_mode):
            curr_sha = hashlib.sha256(target.read_bytes()).hexdigest()
            if curr_sha != snap_sha:
                reverse_entry = capture_snapshot(
                    state_dir,
                    proj_id,
                    target,
                    matched_root,
                    "undo_restore",
                )

    target.parent.mkdir(parents=True, exist_ok=True)
    written = write_bytes_atomic(target, payload_bytes, overwrite=True)

    now_iso = datetime.now().astimezone().isoformat(timespec="seconds")
    idx_path = _index_path(state_dir)
    with _UNDO_LOCK:
        items = _read_index(idx_path)
        for item in items:
            if item.get("snapshot_id") == snapshot_id:
                item["restored"] = True
                item["restored_at"] = now_iso
                break
        _write_index_atomic(idx_path, items)

    return {
        "snapshot_id": snapshot_id,
        "project": proj_id,
        "path": str(target),
        "rel_path": entry.get("rel_path"),
        "bytes_restored": written,
        "sha256": snap_sha,
        "restored_at": now_iso,
        "reverse_snapshot_id": reverse_entry["snapshot_id"] if reverse_entry else None,
    }
