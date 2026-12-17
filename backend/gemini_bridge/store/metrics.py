"""Per-session and recent tool-call payload metrics persistence."""

from __future__ import annotations

import time

from ..note_routing import stamp

_RECENT_TOOL_METRICS_LIMIT = 50


class MetricsMixin:
    """Mixin for recording and querying MCP payload character and token metrics."""

    def record_mcp_usage(
        self,
        instance: str,
        *,
        call_id: str | None,
        cid: str,
        project: str | None,
        action: str,
        session_token: str | None,
        chat_path: str | None,
        request_chars: int,
        response_chars: int,
        est_tokens: int,
    ) -> None:
        """Persist per-session cumulative MCP metrics and recent call-level metrics."""
        if not session_token and not call_id:
            return
        now = time.time()
        req_chars = max(0, int(request_chars))
        resp_chars = max(0, int(response_chars))
        tokens = max(0, int(est_tokens))
        with self.tx() as db:
            if session_token:
                db.execute(
                    """
                    INSERT INTO session_mcp_usage(
                        session_token, cid, chat_path, call_count,
                        request_chars, response_chars, est_tokens, updated
                    ) VALUES (?, ?, ?, 1, ?, ?, ?, ?)
                    ON CONFLICT(session_token) DO UPDATE SET
                        cid = excluded.cid,
                        chat_path = COALESCE(excluded.chat_path, session_mcp_usage.chat_path),
                        call_count = session_mcp_usage.call_count + 1,
                        request_chars = session_mcp_usage.request_chars + excluded.request_chars,
                        response_chars = session_mcp_usage.response_chars + excluded.response_chars,
                        est_tokens = session_mcp_usage.est_tokens + excluded.est_tokens,
                        updated = excluded.updated
                    """,
                    (session_token, cid, chat_path, req_chars, resp_chars, tokens, now),
                )
            if call_id:
                db.execute(
                    """
                    INSERT OR REPLACE INTO tool_call_metrics(
                        id, instance, project, action, session_token,
                        request_chars, response_chars, est_tokens, finished
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (call_id, instance, project, action, session_token, req_chars, resp_chars, tokens, now),
                )
                db.execute(
                    """
                    DELETE FROM tool_call_metrics
                    WHERE instance = ?
                      AND id NOT IN (
                          SELECT id FROM tool_call_metrics
                          WHERE instance = ?
                          ORDER BY finished DESC, rowid DESC
                          LIMIT ?
                      )
                    """,
                    (instance, instance, _RECENT_TOOL_METRICS_LIMIT),
                )

    def get_session_mcp_usage(self, session_token: str | None) -> dict | None:
        """Return cumulative MCP usage metrics for a session token, or None if absent."""
        if not isinstance(session_token, str) or not session_token.strip():
            return None
        with self.read_tx() as db:
            row = db.execute(
                "SELECT call_count, request_chars, response_chars, est_tokens, updated "
                "FROM session_mcp_usage WHERE session_token=?",
                (session_token.strip(),),
            ).fetchone()
            if not row:
                return None
            return {
                "callCount": int(row["call_count"]),
                "requestChars": int(row["request_chars"]),
                "responseChars": int(row["response_chars"]),
                "estTokens": int(row["est_tokens"]),
                "updatedAt": stamp(row["updated"]),
            }
