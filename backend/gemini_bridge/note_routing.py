"""Local mailbox and session-scoped owner note routing for Gemini Bridge."""

from __future__ import annotations

from datetime import datetime, timezone
import time
import uuid

from .secret_redactor import redact_text

NOTE_TTL = 30 * 60
NOTE_MAX_CHARS = 2000
VALID_NOTE_MODES = frozenset({"note", "steer"})
VALID_NOTE_SCOPES = frozenset({"session", "global"})


class Problem(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def stamp(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat(timespec="milliseconds")


class NoteRouting:
    """Mixin providing session-isolated owner notes and steer interruption routing."""

    def _note_dict(self, db, row) -> dict:
        path = None
        if row["session_token"]:
            chat = self.get_chat_session(db, row["cid"], row["session_token"])
            if not chat:
                found = db.execute(
                    "SELECT chat_path FROM chat_sessions WHERE token=? LIMIT 1",
                    (row["session_token"],),
                ).fetchone()
                if found:
                    path = found["chat_path"]
            else:
                path = chat["path"]
        return {
            "id": row["id"],
            "cid": row["cid"],
            "text": row["text"],
            "mode": row["mode"],
            "from": row["sender"],
            "scope": row["scope"],
            "sessionPath": path,
            "status": row["status"],
            "createdAt": stamp(row["created_at"]),
            "deliveredAt": stamp(row["delivered_at"]) if row["delivered_at"] is not None else None,
            "deliveredTool": row["delivered_tool"],
        }

    def enqueue_note(
        self,
        text: str,
        *,
        cid: str = "*",
        mode: str = "note",
        scope: str = "session",
        session_path: str | None = None,
        sender: str = "owner",
        state_dir=None,
    ) -> dict:
        if self.note_instance is None:
            raise Problem("unavailable", "当前留言邮箱尚未就绪。")
        if not isinstance(text, str) or not text.strip():
            raise Problem("invalid_request", "留言内容不能为空。")
        stripped = text.strip()
        if len(text) > NOTE_MAX_CHARS or len(stripped) > NOTE_MAX_CHARS:
            raise Problem("invalid_request", f"留言内容不能超过 {NOTE_MAX_CHARS} 个字符。")
        if mode not in VALID_NOTE_MODES:
            raise Problem("invalid_request", "留言模式仅支持 note 或 steer。")
        if scope not in VALID_NOTE_SCOPES:
            raise Problem("invalid_request", "留言范围仅支持 session 或 global。")
        if not isinstance(sender, str) or not sender.strip() or len(sender) > 64 or not sender.isprintable():
            raise Problem("invalid_request", "无效的留言发送者。")
        if not isinstance(cid, str) or not cid.strip():
            raise Problem("invalid_request", "无效的连接 ID。")
        if scope == "session":
            if cid == "*" or not isinstance(session_path, str) or not session_path.strip():
                raise Problem("invalid_request", "当前会话留言需要提供有效连接与会话路径。")
            session_path = session_path.strip()

        eff_state_dir = state_dir if state_dir is not None else getattr(self, "directory", None)
        safe_text = redact_text(stripped, state_dir=eff_state_dir, mode="runtime").strip()
        if not safe_text:
            raise Problem("invalid_request", "脱敏后留言内容为空。")

        with self.tx() as db:
            token = None
            if scope == "session":
                chat = db.execute(
                    """SELECT token FROM chat_sessions JOIN current_links USING(cid)
                       WHERE instance=? AND cid=? AND chat_path=?""",
                    (self.note_instance, cid, session_path),
                ).fetchone()
                if not chat:
                    raise Problem("not_found", "当前会话尚未建立会话编号，请先发送一条消息或刷新页面。")
                token = chat["token"]
            else:
                cid = "*"
            row = db.execute(
                """INSERT INTO owner_notes(
                       id, instance, cid, text, mode, sender, scope, session_token, status, created_at
                   ) VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING *""",
                (
                    uuid.uuid4().hex[:16],
                    self.note_instance,
                    cid,
                    safe_text,
                    mode,
                    sender.strip(),
                    scope,
                    token,
                    "queued",
                    time.time(),
                ),
            ).fetchone()
            return self._note_dict(db, row)

    def cancel_note(self, note_id: str) -> dict | None:
        if self.note_instance is None:
            return None
        if not isinstance(note_id, str) or not note_id.strip():
            raise Problem("invalid_request", "无效的留言 ID。")
        with self.tx() as db:
            row = db.execute(
                """UPDATE owner_notes SET status='cancelled'
                   WHERE id=? AND instance=?
                     AND (status='queued' OR (scope='global' AND status='delivered'))
                   RETURNING *""",
                (note_id.strip(), self.note_instance),
            ).fetchone()
            return self._note_dict(db, row) if row else None

    def list_notes(
        self,
        limit: int = 12,
        *,
        cid: str | None = None,
        session_token: str | None = None,
        global_only: bool = False,
    ) -> list[dict]:
        if self.note_instance is None:
            return []
        safe_limit = max(1, min(int(limit or 12), 50))
        cutoff = time.time() - NOTE_TTL
        with self.read_tx() as db:
            has_expired = (
                db.execute(
                    "SELECT 1 FROM owner_notes WHERE instance=? AND status='queued' AND created_at<? LIMIT 1",
                    (self.note_instance, cutoff),
                ).fetchone()
                is not None
            )
        if has_expired:
            with self.tx() as db:
                db.execute(
                    "UPDATE owner_notes SET status='expired' WHERE instance=? AND status='queued' AND created_at<?",
                    (self.note_instance, cutoff),
                )
        with self.read_tx() as db:
            if session_token:
                rows = db.execute(
                    """SELECT * FROM owner_notes
                       WHERE instance=? AND (scope='global' OR session_token=?)
                       ORDER BY created_at DESC, rowid DESC LIMIT ?""",
                    (self.note_instance, session_token, safe_limit),
                ).fetchall()
            elif global_only:
                rows = db.execute(
                    """SELECT * FROM owner_notes
                       WHERE instance=? AND scope='global'
                       ORDER BY created_at DESC, rowid DESC LIMIT ?""",
                    (self.note_instance, safe_limit),
                ).fetchall()
            elif cid:
                rows = db.execute(
                    """SELECT * FROM owner_notes
                       WHERE instance=? AND (scope='global' OR cid=?)
                       ORDER BY created_at DESC, rowid DESC LIMIT ?""",
                    (self.note_instance, cid, safe_limit),
                ).fetchall()
            else:
                rows = db.execute(
                    """SELECT * FROM owner_notes
                       WHERE instance=?
                       ORDER BY created_at DESC, rowid DESC LIMIT ?""",
                    (self.note_instance, safe_limit),
                ).fetchall()
            return [self._note_dict(db, row) for row in rows]

    def _eligible_notes(self, db, cid: str, now: float, session_token: str | None, *, steer_only: bool = False):
        if self.note_instance is None:
            return db.execute("SELECT * FROM owner_notes WHERE 0")
        cutoff = now - NOTE_TTL
        if session_token:
            query = """SELECT n.* FROM owner_notes n
                WHERE n.instance=? AND n.cid IN ('*', ?) AND n.created_at>=? AND (
                    (n.scope='session' AND n.status='queued' AND n.session_token=?) OR
                    (n.scope='global' AND n.status IN ('queued','delivered') AND NOT EXISTS (
                        SELECT 1 FROM note_deliveries d
                        WHERE d.note_id=n.id AND d.cid=? AND d.recipient=?
                    ))
                )"""
            params = (self.note_instance, cid, cutoff, session_token, cid, session_token)
        else:
            # 未带 session_id 的调用绝不命中任何 scope='session' 留言
            query = """SELECT n.* FROM owner_notes n
                WHERE n.instance=? AND n.cid IN ('*', ?) AND n.created_at>=? AND (
                    n.scope='global' AND n.status IN ('queued','delivered') AND NOT EXISTS (
                        SELECT 1 FROM note_deliveries d
                        WHERE d.note_id=n.id AND d.cid=? AND d.recipient=''
                    )
                )"""
            params = (self.note_instance, cid, cutoff, cid)
        query += " AND n.mode='steer' LIMIT 1" if steer_only else " ORDER BY n.created_at, n.rowid"
        return db.execute(query, params)

    def pending_steer(self, db, cid: str, now: float, session_token: str | None = None) -> bool:
        return self._eligible_notes(db, cid, now, session_token, steer_only=True).fetchone() is not None

    def claim_notes(self, db, cid: str, tool_name: str, now: float, session_token: str | None = None) -> list[dict]:
        rows = self._eligible_notes(db, cid, now, session_token).fetchall()
        if not rows:
            return []
        recipient = session_token or ""
        db.executemany(
            "INSERT OR IGNORE INTO note_deliveries(note_id, cid, recipient) VALUES (?,?,?)",
            ((r["id"], cid, recipient) for r in rows if r["scope"] == "global"),
        )
        db.executemany(
            "UPDATE owner_notes SET status='delivered', delivered_at=?, delivered_tool=? WHERE id=?",
            ((now, tool_name, r["id"]) for r in rows),
        )
        return [
            {
                "id": r["id"],
                "mode": r["mode"],
                "text": r["text"],
                "from": r["sender"],
                "scope": r["scope"],
                "createdAt": stamp(r["created_at"]),
            }
            for r in rows
        ]

    def claim_pending_notes(self, cid: str, tool_name: str, session_token: str | None = None) -> list[dict]:
        if self.note_instance is None:
            return []
        now = time.time()
        with self.read_tx() as db:
            if self._eligible_notes(db, cid, now, session_token).fetchone() is None:
                return []
        with self.tx() as db:
            return self.claim_notes(db, cid, tool_name, time.time(), session_token)
