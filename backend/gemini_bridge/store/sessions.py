"""Per-chat session ticket and permission mode persistence."""

from __future__ import annotations

import json
import secrets
import time

from ..note_routing import Problem
from .db import SESSION_MODES, _CHAT_PATH_RE


class SessionsMixin:
    @staticmethod
    def _generate_session_ticket() -> str:
        raw = secrets.token_hex(6).upper()
        return f"GB-{raw[0:4]}-{raw[4:8]}-{raw[8:12]}"

    @staticmethod
    def _migrate_session_owner(db, instance, old_cid, new_cid, token):
        if old_cid == new_cid:
            return
        db.execute(
            "UPDATE owner_notes SET cid=? WHERE instance=? AND session_token=?",
            (new_cid, instance, token),
        )

    def chat_ticket(self, instance, cid, path, *, lookup_only=False) -> dict:
        if not isinstance(path, str) or not _CHAT_PATH_RE.fullmatch(path):
            raise Problem("invalid_request", "无效的会话路径。")
        if not isinstance(cid, str) or not cid.strip():
            raise Problem("invalid_request", "无效的连接 ID。")
        with self.tx() as db:
            if not db.execute(
                "SELECT 1 FROM current_links WHERE instance=? AND cid=?",
                (instance, cid),
            ).fetchone():
                raise Problem("not_found", "当前连接不可用。")
            row = db.execute(
                "SELECT token, mode, revision FROM chat_sessions WHERE cid=? AND chat_path=?",
                (cid, path),
            ).fetchone()
            if row:
                return {
                    "sessionToken": row["token"],
                    "mode": row["mode"],
                    "revision": row["revision"],
                }
            if lookup_only:
                return {"sessionToken": None, "mode": "inherit", "revision": 0}
            is_gemini_target = bool(
                db.execute("SELECT 1 FROM connections WHERE id=? AND label LIKE 'Gemini%'", (cid,)).fetchone()
            )
            if is_gemini_target:
                stale = db.execute(
                    "SELECT cs.cid, cs.token, cs.mode, cs.revision "
                    "FROM chat_sessions cs "
                    "JOIN connections src ON src.id = cs.cid "
                    "WHERE cs.chat_path = ? AND src.label LIKE 'Gemini%' "
                    "AND cs.cid NOT IN (SELECT cid FROM current_links WHERE instance = ?) "
                    "ORDER BY cs.updated DESC, cs.rowid DESC LIMIT 1",
                    (path, instance),
                ).fetchone()
                if stale:
                    now = time.time()
                    db.execute(
                        "UPDATE chat_sessions SET cid=?, updated=? WHERE token=?",
                        (cid, now, stale["token"]),
                    )
                    self._migrate_session_owner(db, instance, stale["cid"], cid, stale["token"])
                    return {
                        "sessionToken": stale["token"],
                        "mode": stale["mode"],
                        "revision": stale["revision"],
                    }
            token = self._generate_session_ticket()
            db.execute(
                "INSERT INTO chat_sessions(cid, chat_path, token, mode, revision, updated) VALUES (?,?,?,'inherit',1,?)",
                (cid, path, token, time.time()),
            )
            return {"sessionToken": token, "mode": "inherit", "revision": 1}

    @staticmethod
    def get_chat_session(db, cid, token) -> dict | None:
        if not isinstance(token, str) or not token.strip():
            return None
        row = db.execute(
            "SELECT cid, chat_path, token, mode, revision, updated FROM chat_sessions WHERE cid=? AND token=?",
            (cid, token.strip()),
        ).fetchone()
        if not row:
            return None
        return {
            "cid": row["cid"],
            "path": row["chat_path"],
            "token": row["token"],
            "mode": row["mode"],
            "revision": row["revision"],
            "updated": row["updated"],
        }

    @classmethod
    def resolve_chat_session(cls, db, cid, token) -> dict | None:
        if session := cls.get_chat_session(db, cid, token):
            return session
        if isinstance(token, str) and token.strip():
            row = db.execute(
                "SELECT cs.cid, cs.chat_path, cs.token, cs.mode, cs.revision, cs.updated "
                "FROM chat_sessions cs "
                "JOIN connections target ON target.id=? "
                "JOIN current_links cl_target ON cl_target.cid=target.id "
                "JOIN current_links cl_src ON cl_src.cid=cs.cid AND cl_src.instance=cl_target.instance "
                "JOIN connections src ON src.id=cs.cid "
                "WHERE cs.token=? AND target.label LIKE 'Gemini%' AND src.label LIKE 'Gemini%' "
                "LIMIT 1",
                (cid, token.strip()),
            ).fetchone()
            if row:
                return {
                    "cid": row["cid"],
                    "path": row["chat_path"],
                    "token": row["token"],
                    "mode": row["mode"],
                    "revision": row["revision"],
                    "updated": row["updated"],
                }
        return None

    def check_chat_ticket(self, cid, token) -> dict | None:
        """Resolve an optional session ticket gracefully; never blocks legacy callers without session_id."""
        if token is None or not isinstance(token, str) or not token.strip():
            return None
        with self.read_tx() as db:
            return self.resolve_chat_session(db, cid, token.strip())

    def _stale_session_approvals(self, db, instance, token):
        for apr in db.execute(
            "SELECT * FROM approvals WHERE instance=? AND status IN ('pending','approved')",
            (instance,),
        ).fetchall():
            if not apr["snapshot"]:
                continue
            try:
                snap = json.loads(apr["snapshot"])
            except ValueError:
                snap = None
            if (
                isinstance(snap, dict)
                and isinstance(snap.get("session"), dict)
                and snap["session"].get("token") == token
            ):
                self.finish(db, apr, "stale", "当前会话权限模式已变更，请重新发起请求。")

    def set_chat_mode(self, instance, cid, path, mode) -> dict:
        if (
            not isinstance(cid, str)
            or not cid.strip()
            or not isinstance(path, str)
            or not _CHAT_PATH_RE.fullmatch(path)
            or mode not in SESSION_MODES
        ):
            raise Problem("invalid_request", "无效的会话路径或模式。")
        now = time.time()
        with self.tx() as db:
            if not db.execute(
                "SELECT 1 FROM current_links WHERE instance=? AND cid=?",
                (instance, cid),
            ).fetchone():
                raise Problem("not_found", "当前连接不可用。")
            row = db.execute(
                "UPDATE chat_sessions SET mode=?, revision=revision+1, updated=? "
                "WHERE cid=? AND chat_path=? RETURNING token, mode, revision",
                (mode, now, cid, path),
            ).fetchone()
            if row:
                token = row["token"]
                new_mode = row["mode"]
                revision = row["revision"]
                self._stale_session_approvals(db, instance, token)
            else:
                token = self._generate_session_ticket()
                new_mode = mode
                revision = 1
                db.execute(
                    "INSERT INTO chat_sessions(cid, chat_path, token, mode, revision, updated) "
                    "VALUES (?,?,?,?,?,?)",
                    (cid, path, token, new_mode, revision, now),
                )
            return {
                "cid": cid,
                "path": path,
                "sessionToken": token,
                "mode": new_mode,
                "revision": revision,
            }

    def get_chat_session_by_path(self, instance, chat_path) -> dict | None:
        if not isinstance(chat_path, str) or not _CHAT_PATH_RE.fullmatch(chat_path):
            return None
        with self.read_tx() as db:
            row = db.execute(
                "SELECT cs.cid, cs.chat_path, cs.token, cs.mode, cs.revision "
                "FROM chat_sessions cs "
                "JOIN current_links cl ON cl.cid=cs.cid AND cl.instance=? "
                "WHERE cs.chat_path=? "
                "ORDER BY cs.updated DESC, cs.rowid DESC LIMIT 1",
                (instance, chat_path),
            ).fetchone()
            if not row:
                return None
            return {
                "cid": row["cid"],
                "path": row["chat_path"],
                "sessionToken": row["token"],
                "mode": row["mode"],
                "revision": row["revision"],
            }
