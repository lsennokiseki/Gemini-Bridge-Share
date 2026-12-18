"""Active tool calls, local job stops, pause flag, dashboard snapshot, and activity feed."""

from __future__ import annotations

from contextlib import closing
import json
import time
import uuid

from ..note_routing import Problem, stamp


class ActivityMixin:
    @staticmethod
    def start_tool_call(db, instance, project, action):
        call_id = uuid.uuid4().hex
        db.execute(
            "INSERT INTO active_tool_calls VALUES (?,?,?,?,?)",
            (instance, call_id, project, action, time.time()),
        )
        return call_id

    def bind_local_job(self, instance, call_id, approval_id, cid):
        with self.tx() as db:
            db.execute(
                "INSERT INTO local_job_controls(instance,id,approval_id,cid) VALUES (?,?,?,?)",
                (instance, call_id, approval_id, cid),
            )

    def requested_stops(self, instance):
        with closing(self._connect()) as db:
            return {
                row[0]
                for row in db.execute(
                    "SELECT id FROM local_job_controls WHERE instance=? AND requested=1 AND outcome IS NULL",
                    (instance,),
                )
            }

    def stop_call(self, instance, call_id):
        if not isinstance(call_id, str) or len(call_id) != 32:
            raise Problem("invalid_request", "Invalid call ID.")
        with self.tx() as db:
            # Keep completed acknowledgements briefly for concurrent native callers.
            db.execute("DELETE FROM local_job_controls WHERE finished<?", (time.time() - 60,))
            changed = db.execute(
                "UPDATE local_job_controls SET requested=1 WHERE instance=? AND id=? AND outcome IS NULL",
                (instance, call_id),
            ).rowcount
            if not changed:
                raise Problem("not_found", "This call is no longer stoppable.")
        deadline = time.monotonic() + 8
        with closing(self._connect()) as db:
            while time.monotonic() < deadline:
                row = db.execute(
                    "SELECT outcome FROM local_job_controls WHERE instance=? AND id=?",
                    (instance, call_id),
                ).fetchone()
                if row is None or row[0] is not None:
                    if row and row[0] == "interrupted":
                        return {"id": call_id, "stopped": True, "status": "interrupted"}
                    raise Problem("already_finished", "The job has already finished.")
                time.sleep(0.04)
        raise Problem("stop_pending", "Stop requested; refresh to see the final state.")

    def finish_tool_call(self, instance, call_id, status, *, background=False):
        with self.tx() as db:
            row = db.execute(
                "SELECT project,action FROM active_tool_calls WHERE instance=? AND id=?",
                (instance, call_id),
            ).fetchone()
            if row is not None:
                if background:
                    job = db.execute(
                        "SELECT approval_id,cid FROM local_job_controls WHERE instance=? AND id=?",
                        (instance, call_id),
                    ).fetchone()
                    if job:
                        if job["approval_id"] and status == "interrupted":
                            # The earlier success receipt only returned a background job ID.
                            db.execute(
                                "UPDATE approvals SET status=?,result=NULL WHERE id=? AND status='succeeded'",
                                (status, job["approval_id"]),
                            )
                        self.event(
                            db,
                            job["approval_id"],
                            job["cid"],
                            row["project"],
                            row["action"],
                            status,
                            f"{row['action']} · {status}",
                        )
                db.execute("DELETE FROM active_tool_calls WHERE instance=? AND id=?", (instance, call_id))
                db.execute(
                    "DELETE FROM local_job_controls WHERE instance=? AND id=? AND requested=0",
                    (instance, call_id),
                )
                db.execute(
                    "UPDATE local_job_controls SET outcome=?,finished=? WHERE instance=? AND id=?",
                    (status, time.time(), instance, call_id),
                )
                db.execute(
                    "INSERT OR REPLACE INTO last_tool_calls VALUES (?,?,?,?,?,?)",
                    (instance, call_id, row["project"], row["action"], status, time.time()),
                )

    def is_paused(self):
        with closing(self._connect()) as db:
            row = db.execute("SELECT value FROM bridge_flags WHERE key='paused'").fetchone()
            return bool(row and row[0] == "1")

    def set_paused(self, instance, paused):
        flag = "1" if paused else "0"
        now = time.time()
        stopped = 0
        with self.tx() as db:
            db.execute(
                "INSERT OR REPLACE INTO bridge_flags(key, value, updated) VALUES ('paused', ?, ?)",
                (flag, now),
            )
            if paused and instance:
                stopped = db.execute(
                    "UPDATE local_job_controls SET requested=1 WHERE instance=? AND outcome IS NULL",
                    (instance,),
                ).rowcount
            self.event(
                db,
                None,
                None,
                None,
                "bridge.pause" if paused else "bridge.resume",
                "succeeded",
                "用户已暂停本机工具调用" if paused else "用户已恢复本机工具调用",
            )
        return {"paused": bool(paused), "stoppedJobs": int(stopped)}

    def dashboard(self, instance):
        with self.tx() as db:
            self.expire(db)
            last = db.execute("SELECT * FROM last_tool_calls WHERE instance=?", (instance,)).fetchone()
            last_metrics = (
                db.execute(
                    "SELECT request_chars, response_chars, est_tokens, session_token "
                    "FROM tool_call_metrics WHERE id=?",
                    (last["id"],),
                ).fetchone()
                if last is not None
                else None
            )
            paused_row = db.execute("SELECT value FROM bridge_flags WHERE key='paused'").fetchone()
            return {
                "paused": bool(paused_row and paused_row[0] == "1"),
                "activeCalls": [
                    {
                        "id": row["id"],
                        "action": row["action"],
                        "projectId": row["project"],
                        "startedAt": stamp(row["started"]),
                        **({"stoppable": True} if row["stoppable"] else {}),
                        **({"approvalId": row["approval_id"]} if row["approval_id"] else {}),
                    }
                    for row in db.execute(
                        "SELECT a.*, j.id IS NOT NULL AS stoppable, j.approval_id FROM active_tool_calls a "
                        "LEFT JOIN local_job_controls j USING(instance,id) WHERE a.instance=? ORDER BY a.started DESC,a.id",
                        (instance,),
                    )
                ],
                "lastToolCall": (
                    {
                        "id": last["id"],
                        "action": last["action"],
                        "projectId": last["project"],
                        "status": last["status"],
                        "createdAt": stamp(last["finished"]),
                        **(
                            {
                                "requestChars": int(last_metrics["request_chars"]),
                                "responseChars": int(last_metrics["response_chars"]),
                                "estTokens": int(last_metrics["est_tokens"]),
                                "hasSession": bool(last_metrics["session_token"]),
                            }
                            if last_metrics is not None
                            else {}
                        ),
                    }
                    if last is not None
                    else None
                ),
                "recentToolCalls": self.list_recent_tool_metrics(db, instance, limit=80),
                "connections": [
                    dict(r)
                    for r in db.execute(
                        "SELECT * FROM connections WHERE id IN (SELECT cid FROM current_links) ORDER BY label,id"
                    )
                ],
                "policies": [
                    {
                        "projectId": r["project"],
                        "policy": json.loads(r["data"]),
                        "revision": r["revision"],
                    }
                    for r in db.execute(
                        "SELECT * FROM policies WHERE cid IN (SELECT cid FROM current_links)"
                    )
                ],
                "pendingCount": db.execute(
                    "SELECT count(*) FROM approvals WHERE status='pending'"
                ).fetchone()[0],
            }

    @staticmethod
    def cursor_bound(cursor):
        if cursor is not None and (
            not isinstance(cursor, str)
            or not cursor.isascii()
            or not cursor.isdigit()
            or len(cursor) > 18
        ):
            raise Problem("invalid_cursor", "Invalid cursor.")
        return int(cursor) if cursor else 2**63 - 1

    def activity(self, cursor):
        bound = self.cursor_bound(cursor)
        with closing(self._connect()) as db:
            rows = db.execute(
                """SELECT a.*,c.label FROM activity a JOIN connections c ON c.id=a.cid
                WHERE seq<? ORDER BY seq DESC LIMIT 31""",
                (bound,),
            ).fetchall()
        return {
            "items": [
                {
                    "id": str(r["seq"]),
                    "approvalId": r["aid"],
                    "connectionId": r["cid"],
                    "source": r["label"],
                    "projectId": r["project"],
                    "action": r["action"],
                    "status": r["status"],
                    "createdAt": stamp(r["created"]),
                    "summary": r["summary"],
                    "log": r["log"],
                }
                for r in rows[:30]
            ],
            "nextCursor": str(rows[29]["seq"]) if len(rows) > 30 else None,
        }
