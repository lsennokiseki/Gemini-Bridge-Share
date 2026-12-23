"""Read-only MCP tools for searching and reading local Antigravity conversation history."""

from __future__ import annotations

import json
import re
import sqlite3
from pathlib import Path
from urllib.parse import unquote

from mcp.types import ToolAnnotations


_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9_-]{4,128}$")
_USER_REQUEST_RE = re.compile(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", re.DOTALL)
_PBTXT_TITLE_RE = re.compile(r'title:"((?:[^"\\]|\\.)*)"')


def antigravity_root() -> Path:
    """Return the local Antigravity appData directory."""
    return Path.home() / ".gemini" / "antigravity"


def antigravity_db_path() -> Path:
    """Return the path to Antigravity's conversation_summaries.db."""
    return antigravity_root() / "conversation_summaries.db"


def _open_ro_db(db_path: Path) -> sqlite3.Connection:
    if not db_path.is_file():
        raise FileNotFoundError(f"Antigravity database not found: {db_path}")
    return sqlite3.connect(f"file:{db_path.as_posix()}?mode=ro", uri=True, timeout=2.0)


def _decode_workspaces(raw_uris: str) -> list[str]:
    if not raw_uris:
        return []
    try:
        items = json.loads(raw_uris)
    except (json.JSONDecodeError, TypeError):
        return []
    result: list[str] = []
    for item in items:
        if not isinstance(item, str):
            continue
        decoded = unquote(item)
        if decoded.startswith("file:///"):
            decoded = decoded[len("file:///"):]
            if len(decoded) >= 2 and decoded[1] == ":":
                decoded = decoded[0].upper() + decoded[1:]
        result.append(decoded)
    return result


def _read_pbtxt_title(cid: str) -> str | None:
    pbtxt = antigravity_root() / "annotations" / f"{cid}.pbtxt"
    if not pbtxt.is_file():
        return None
    try:
        text = pbtxt.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    match = _PBTXT_TITLE_RE.search(text)
    if not match:
        return None
    raw = match.group(1)
    try:
        return json.loads(f'"{raw}"')
    except json.JSONDecodeError:
        return raw.replace('\\"', '"').replace("\\\\", "\\")


def _clean_user_input(raw_text: str) -> str:
    match = _USER_REQUEST_RE.search(raw_text)
    if match:
        return match.group(1).strip()
    return raw_text.strip()


def _truncate(text: str, limit: int) -> tuple[str, bool]:
    if len(text) <= limit:
        return text, False
    return text[:limit].rstrip() + f"\n... [已截断，原长 {len(text)} 字符]", True


def _session_artifacts(cid: str, max_files: int = 10, preview_chars: int = 1200) -> list[dict]:
    brain_dir = (antigravity_root() / "brain" / cid).resolve()
    brain_root = (antigravity_root() / "brain").resolve()
    if not brain_dir.is_dir() or not brain_dir.is_relative_to(brain_root):
        return []
    artifacts: list[dict] = []
    skip_dirs = {".system_generated", ".user_uploaded", "scratch"}
    for entry in sorted(brain_dir.iterdir(), key=lambda p: p.name.lower()):
        if entry.name in skip_dirs:
            continue
        if entry.is_file() and entry.suffix.lower() in {".md", ".txt", ".json"}:
            try:
                content = entry.read_text(encoding="utf-8", errors="replace")
                snippet, truncated = _truncate(content, preview_chars)
                artifacts.append({
                    "name": entry.name,
                    "path": str(entry),
                    "bytes": entry.stat().st_size,
                    "truncated": truncated,
                    "content": snippet,
                })
            except OSError:
                continue
        if len(artifacts) >= max_files:
            break
    return artifacts


def search_sessions_data(
    *,
    query: str = "",
    workspace: str = "",
    limit: int = 15,
    include_subagents: bool = False,
) -> dict:
    """Search local Antigravity conversation summaries and FTS body index."""
    limit = max(1, min(int(limit), 30))
    query_clean = (query or "").strip()
    ws_clean = (workspace or "").strip()
    db_path = antigravity_db_path()
    root = antigravity_root()

    conn = _open_ro_db(db_path)
    try:
        conn.row_factory = sqlite3.Row
        where_clauses: list[str] = ["killed = 0"]
        params: list[object] = []

        if not include_subagents:
            where_clauses.append("(nesting_depth = 0 AND (parent_conversation_id = '' OR parent_conversation_id IS NULL))")

        if ws_clean:
            where_clauses.append("workspace_uris LIKE ?")
            params.append(f"%{ws_clean}%")

        rows_by_id: dict[str, dict] = {}
        ordered_ids: list[str] = []

        if query_clean:
            like_q = f"%{query_clean}%"
            sql = (
                "SELECT conversation_id, title, preview, step_count, last_modified_time, "
                "workspace_uris, status, parent_conversation_id, nesting_depth "
                "FROM conversation_summaries "
                f"WHERE {' AND '.join(where_clauses)} "
                "AND (title LIKE ? OR preview LIKE ? OR workspace_uris LIKE ?) "
                "ORDER BY last_modified_time DESC LIMIT ?"
            )
            for row in conn.execute(sql, [*params, like_q, like_q, like_q, limit]):
                cid = row["conversation_id"]
                rows_by_id[cid] = dict(row)
                rows_by_id[cid]["matched_in"] = "title_or_preview"
                ordered_ids.append(cid)

            if len(ordered_ids) < limit:
                need = limit - len(ordered_ids)
                fts_cids: list[str] = []
                # Prefer FTS5 MATCH first, then fall back to substring scan on conversations_fts_content.
                try:
                    safe_fts = '"' + query_clean.replace('"', '""') + '"'
                    fts_sql = "SELECT DISTINCT conversation_id FROM conversations_fts WHERE conversations_fts MATCH ? LIMIT ?"
                    for r in conn.execute(fts_sql, (safe_fts, need * 3)):
                        fts_cids.append(r[0])
                except sqlite3.OperationalError:
                    pass

                if len(fts_cids) < need:
                    sub_sql = (
                        "SELECT DISTINCT c0 FROM conversations_fts_content "
                        "WHERE c10 LIKE ? OR c13 LIKE ? OR c14 LIKE ? "
                        "ORDER BY id DESC LIMIT ?"
                    )
                    for r in conn.execute(sub_sql, (like_q, like_q, like_q, need * 3)):
                        if r[0] not in fts_cids:
                            fts_cids.append(r[0])

                if fts_cids:
                    placeholders = ",".join("?" for _ in fts_cids)
                    meta_sql = (
                        "SELECT conversation_id, title, preview, step_count, last_modified_time, "
                        "workspace_uris, status, parent_conversation_id, nesting_depth "
                        "FROM conversation_summaries "
                        f"WHERE {' AND '.join(where_clauses)} AND conversation_id IN ({placeholders}) "
                        "ORDER BY last_modified_time DESC"
                    )
                    for row in conn.execute(meta_sql, [*params, *fts_cids]):
                        cid = row["conversation_id"]
                        if cid not in rows_by_id:
                            rows_by_id[cid] = dict(row)
                            rows_by_id[cid]["matched_in"] = "transcript_body"
                            ordered_ids.append(cid)
                            if len(ordered_ids) >= limit:
                                break
        else:
            sql = (
                "SELECT conversation_id, title, preview, step_count, last_modified_time, "
                "workspace_uris, status, parent_conversation_id, nesting_depth "
                "FROM conversation_summaries "
                f"WHERE {' AND '.join(where_clauses)} "
                "ORDER BY last_modified_time DESC LIMIT ?"
            )
            for row in conn.execute(sql, [*params, limit]):
                cid = row["conversation_id"]
                rows_by_id[cid] = dict(row)
                rows_by_id[cid]["matched_in"] = "recent"
                ordered_ids.append(cid)
    finally:
        conn.close()

    sessions: list[dict] = []
    for cid in ordered_ids[:limit]:
        item = rows_by_id[cid]
        pb_title = _read_pbtxt_title(cid)
        title = pb_title or item.get("title") or "(无标题)"
        transcript_path = root / "brain" / cid / ".system_generated" / "logs" / "transcript.jsonl"
        sessions.append({
            "conversation_id": cid,
            "title": title,
            "preview": (item.get("preview") or "")[:240],
            "workspaces": _decode_workspaces(item.get("workspace_uris") or ""),
            "step_count": item.get("step_count", 0),
            "last_modified_time": item.get("last_modified_time", ""),
            "has_transcript": transcript_path.is_file(),
            "matched_in": item.get("matched_in", ""),
        })

    return {
        "antigravity_dir": str(root),
        "query": query_clean,
        "workspace_filter": ws_clean,
        "count": len(sessions),
        "sessions": sessions,
    }


def _resolve_conversation_id(raw_id: str) -> str:
    candidate = (raw_id or "").strip()
    if not _SAFE_ID_RE.match(candidate):
        raise ValueError("Invalid conversation_id format. Pass the UUID returned by search_antigravity_sessions.")
    brain_root = (antigravity_root() / "brain").resolve()
    exact_dir = (brain_root / candidate).resolve()
    if exact_dir.is_dir() and exact_dir.is_relative_to(brain_root):
        return candidate

    conn = _open_ro_db(antigravity_db_path())
    try:
        rows = conn.execute(
            "SELECT conversation_id FROM conversation_summaries WHERE conversation_id LIKE ? LIMIT 5",
            (f"{candidate}%",),
        ).fetchall()
    finally:
        conn.close()

    if len(rows) == 1:
        return rows[0][0]
    if len(rows) > 1:
        raise ValueError(f"Ambiguous conversation_id prefix {candidate!r}; matches multiple sessions.")
    if len(candidate) >= 16:
        return candidate
    raise FileNotFoundError(f"Antigravity conversation not found: {candidate}")


def read_session_data(
    *,
    conversation_id: str,
    max_messages: int = 30,
    from_end: bool = True,
    include_artifacts: bool = True,
    max_chars_per_message: int = 1800,
) -> dict:
    """Read key user/assistant turns and artifacts from a local Antigravity conversation."""
    max_messages = max(1, min(int(max_messages), 100))
    max_chars_per_message = max(200, min(int(max_chars_per_message), 8000))
    cid = _resolve_conversation_id(conversation_id)
    root = antigravity_root()

    meta: dict = {}
    conn = _open_ro_db(antigravity_db_path())
    try:
        conn.row_factory = sqlite3.Row
        row = conn.execute(
            "SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris, status "
            "FROM conversation_summaries WHERE conversation_id = ?",
            (cid,),
        ).fetchone()
        if row:
            meta = dict(row)
        fts_rows = conn.execute(
            "SELECT c2, c13, c14 FROM conversations_fts_content WHERE c0 = ? ORDER BY c2 ASC",
            (cid,),
        ).fetchall()
    finally:
        conn.close()

    title = _read_pbtxt_title(cid) or meta.get("title") or "(无标题)"
    transcript_path = root / "brain" / cid / ".system_generated" / "logs" / "transcript.jsonl"

    messages: list[dict] = []
    source_used = "none"

    if transcript_path.is_file():
        source_used = "transcript.jsonl"
        with transcript_path.open("r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError:
                    continue
                etype = entry.get("type")
                content = entry.get("content")
                if not isinstance(content, str) or not content.strip():
                    continue
                if etype == "USER_INPUT":
                    cleaned = _clean_user_input(content)
                    if cleaned:
                        text, truncated = _truncate(cleaned, max_chars_per_message)
                        messages.append({
                            "step_index": entry.get("step_index"),
                            "role": "user",
                            "created_at": entry.get("created_at", ""),
                            "text": text,
                            "truncated": truncated,
                        })
                elif etype == "PLANNER_RESPONSE":
                    text, truncated = _truncate(content.strip(), max_chars_per_message)
                    messages.append({
                        "step_index": entry.get("step_index"),
                        "role": "assistant",
                        "created_at": entry.get("created_at", ""),
                        "text": text,
                        "truncated": truncated,
                    })
    elif fts_rows:
        source_used = "conversations_fts_content"
        for row in fts_rows:
            user_body = (row["c13"] or "").strip()
            agent_body = (row["c14"] or "").strip()
            if user_body:
                text, truncated = _truncate(user_body, max_chars_per_message)
                messages.append({"role": "user", "text": text, "truncated": truncated})
            if agent_body:
                text, truncated = _truncate(agent_body, max_chars_per_message)
                messages.append({"role": "assistant", "text": text, "truncated": truncated})

    total_messages = len(messages)
    if from_end and total_messages > max_messages:
        selected = messages[-max_messages:]
        slice_note = f"showing last {len(selected)} of {total_messages} messages"
    else:
        selected = messages[:max_messages]
        slice_note = f"showing first {len(selected)} of {total_messages} messages"

    artifacts = _session_artifacts(cid) if include_artifacts else []

    return {
        "conversation_id": cid,
        "title": title,
        "workspaces": _decode_workspaces(meta.get("workspace_uris", "")),
        "step_count": meta.get("step_count", 0),
        "last_modified_time": meta.get("last_modified_time", ""),
        "source": source_used,
        "total_messages": total_messages,
        "slice_note": slice_note,
        "messages": selected,
        "artifacts": artifacts,
    }


def add_antigravity_tools(mcp) -> None:
    """Register read-only Antigravity session lookup tools on the MCP server."""
    read_only = ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=False)

    @mcp.tool(annotations=read_only)
    def search_antigravity_sessions(
        query: str = "",
        workspace: str = "",
        limit: int = 15,
        include_subagents: bool = False,
    ) -> dict:
        """ONLY call when the user explicitly mentions Antigravity / 反重力 sessions. NEVER call proactively on project startup or general requests. Search local Antigravity sessions by title, workspace, or keyword (empty query lists recent)."""
        return search_sessions_data(
            query=query,
            workspace=workspace,
            limit=limit,
            include_subagents=include_subagents,
        )

    @mcp.tool(annotations=read_only)
    def read_antigravity_session(
        conversation_id: str,
        max_messages: int = 30,
        from_end: bool = True,
        include_artifacts: bool = True,
        max_chars_per_message: int = 1800,
    ) -> dict:
        """ONLY call after search_antigravity_sessions when the user explicitly asked about an Antigravity session. Reads messages and markdown artifacts by conversation_id."""
        return read_session_data(
            conversation_id=conversation_id,
            max_messages=max_messages,
            from_end=from_end,
            include_artifacts=include_artifacts,
            max_chars_per_message=max_chars_per_message,
        )
