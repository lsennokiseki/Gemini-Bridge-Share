"""Cross-session project handoff persistence and recent change digests."""

from __future__ import annotations

from contextlib import closing
import json
import time
import uuid

from ..note_routing import Problem, stamp

HANDOFF_MAX_BYTES = 8192
HANDOFF_STALE_SECONDS = 86400
_VALID_HANDOFF_KINDS = frozenset({"handoff", "blocked", "done"})
HANDOFF_CHANGE_ACTIONS = (
    "write_file",
    "apply_patch",
    "delete_file",
    "move_file",
    "create_directory",
    "git_exec",
    "run_command",
)


def _parse_handoff_meta(payload_raw: str | None) -> tuple[str, str | None, dict]:
    try:
        data = json.loads(payload_raw) if payload_raw else {}
    except Exception:
        data = {}
    if not isinstance(data, dict):
        data = {}
    raw_kind = data.get("kind")
    kind = raw_kind if isinstance(raw_kind, str) and raw_kind in _VALID_HANDOFF_KINDS else "handoff"
    raw_report = data.get("report_path")
    report_path = raw_report.strip() if isinstance(raw_report, str) and raw_report.strip() else None
    return kind, report_path, data


class HandoffsMixin:
    def save_handoff(
        self,
        project: str,
        cid: str,
        title: str,
        payload: dict,
        handoff_id: str | None = None,
        max_per_project: int = 10,
    ) -> dict:
        if not isinstance(project, str) or not project.strip():
            raise ValueError("Project name is required.")
        if not isinstance(title, str) or not title.strip():
            raise ValueError("Handoff title must be non-empty.")
        if not isinstance(payload, dict):
            raise ValueError("Handoff payload must be a JSON object.")
        payload_json = json.dumps(payload, ensure_ascii=False)
        payload_bytes = len(payload_json.encode("utf-8"))
        if payload_bytes > HANDOFF_MAX_BYTES:
            raise ValueError(f"Handoff payload exceeds {HANDOFF_MAX_BYTES} bytes; keep it concise.")
        clean_title = title.strip()[:160]
        now = time.time()
        with self.tx() as db:
            if handoff_id is not None:
                row = db.execute(
                    "SELECT id, created FROM session_handoffs WHERE id=? AND project=?",
                    (handoff_id, project),
                ).fetchone()
                if not row:
                    raise Problem("not_found", f"Unknown handoff {handoff_id!r} for project {project!r}.")
                record_id, created_ts = row["id"], row["created"]
                db.execute(
                    "UPDATE session_handoffs SET status='superseded', updated=? "
                    "WHERE project=? AND status='active' AND id<>?",
                    (now, project, record_id),
                )
                db.execute(
                    "UPDATE session_handoffs SET cid=?, title=?, status='active', payload=?, updated=? "
                    "WHERE id=? AND project=?",
                    (cid, clean_title, payload_json, now, record_id, project),
                )
            else:
                record_id, created_ts = uuid.uuid4().hex[:16], now
                db.execute(
                    "UPDATE session_handoffs SET status='superseded', updated=? "
                    "WHERE project=? AND status='active'",
                    (now, project),
                )
                db.execute(
                    "INSERT INTO session_handoffs(id, project, cid, title, status, payload, created, updated) "
                    "VALUES (?, ?, ?, ?, 'active', ?, ?, ?)",
                    (record_id, project, cid, clean_title, payload_json, created_ts, now),
                )
            if max_per_project > 0:
                stale_ids = [
                    r[0]
                    for r in db.execute(
                        "SELECT id FROM session_handoffs WHERE project=? "
                        "ORDER BY updated DESC, rowid DESC LIMIT -1 OFFSET ?",
                        (project, max_per_project),
                    ).fetchall()
                ]
                if stale_ids:
                    placeholders = ",".join("?" for _ in stale_ids)
                    db.execute(f"DELETE FROM session_handoffs WHERE id IN ({placeholders})", stale_ids)
        return {
            "id": record_id,
            "project": project,
            "title": clean_title,
            "status": "active",
            "created_at": stamp(created_ts),
            "updated_at": stamp(now),
            "payload_bytes": payload_bytes,
        }

    def get_active_handoff_hint(self, project: str) -> dict | None:
        if not project:
            return None
        with closing(self._connect()) as db:
            row = db.execute(
                "SELECT id, title, payload, updated FROM session_handoffs "
                "WHERE project=? AND status='active' ORDER BY updated DESC, rowid DESC LIMIT 1",
                (project,),
            ).fetchone()
        if not row:
            return None
        kind, report_path, _ = _parse_handoff_meta(row["payload"])
        stale = (time.time() - float(row["updated"])) > HANDOFF_STALE_SECONDS
        hint = {
            "id": row["id"],
            "title": row["title"],
            "kind": kind,
            "updated_at": stamp(row["updated"]),
            "stale": stale,
        }
        if report_path:
            hint["report_path"] = report_path
        return hint

    def read_handoff(self, project: str, handoff_id: str | None = None) -> dict | None:
        with closing(self._connect()) as db:
            if handoff_id is not None:
                row = db.execute(
                    "SELECT * FROM session_handoffs WHERE id=? AND project=?",
                    (handoff_id, project),
                ).fetchone()
            else:
                row = db.execute(
                    "SELECT * FROM session_handoffs WHERE project=? AND status='active' "
                    "ORDER BY updated DESC, rowid DESC LIMIT 1",
                    (project,),
                ).fetchone()
                if not row:
                    row = db.execute(
                        "SELECT * FROM session_handoffs WHERE project=? "
                        "ORDER BY updated DESC, rowid DESC LIMIT 1",
                        (project,),
                    ).fetchone()
        if not row:
            return None
        kind, _, payload = _parse_handoff_meta(row["payload"])
        stale = (time.time() - float(row["updated"])) > HANDOFF_STALE_SECONDS
        return {
            "id": row["id"],
            "project": row["project"],
            "cid": row["cid"],
            "title": row["title"],
            "kind": kind,
            "status": row["status"],
            "payload": payload,
            "created_at": stamp(row["created"]),
            "updated_at": stamp(row["updated"]),
            "stale": stale,
        }

    def list_handoffs(self, project: str, limit: int = 10) -> list[dict]:
        safe_limit = max(1, min(int(limit), 50))
        with closing(self._connect()) as db:
            rows = db.execute(
                "SELECT id, title, status, payload, created, updated FROM session_handoffs "
                "WHERE project=? ORDER BY updated DESC, rowid DESC LIMIT ?",
                (project, safe_limit),
            ).fetchall()
        items: list[dict] = []
        for r in rows:
            kind, report_path, _ = _parse_handoff_meta(r["payload"])
            entry = {
                "id": r["id"],
                "title": r["title"],
                "kind": kind,
                "status": r["status"],
                "created_at": stamp(r["created"]),
                "updated_at": stamp(r["updated"]),
            }
            if report_path:
                entry["report_path"] = report_path
            items.append(entry)
        return items

    def close_handoff(self, project: str, handoff_id: str | None = None) -> dict:
        now = time.time()
        with self.tx() as db:
            if handoff_id is not None:
                row = db.execute(
                    "SELECT id, status FROM session_handoffs WHERE id=? AND project=?",
                    (handoff_id, project),
                ).fetchone()
                if not row:
                    raise Problem("not_found", f"Unknown handoff {handoff_id!r} for project {project!r}.")
                if row["status"] != "closed":
                    db.execute(
                        "UPDATE session_handoffs SET status='closed', updated=? WHERE id=? AND project=?",
                        (now, handoff_id, project),
                    )
                    closed_ids = [row["id"]]
                else:
                    closed_ids = []
            else:
                rows = db.execute(
                    "SELECT id FROM session_handoffs WHERE project=? AND status='active' "
                    "ORDER BY updated DESC, rowid DESC",
                    (project,),
                ).fetchall()
                closed_ids = [r["id"] for r in rows]
                if closed_ids:
                    db.execute(
                        "UPDATE session_handoffs SET status='closed', updated=? "
                        "WHERE project=? AND status='active'",
                        (now, project),
                    )
        return {"closed_count": len(closed_ids), "closed_ids": closed_ids}

    def recent_project_changes(self, project: str, limit: int = 20) -> list[dict]:
        safe_limit = max(1, min(int(limit), 50))
        placeholders = ",".join("?" for _ in HANDOFF_CHANGE_ACTIONS)
        with closing(self._connect()) as db:
            rows = db.execute(
                f"SELECT created, action, status, summary FROM activity "
                f"WHERE project=? AND action IN ({placeholders}) AND status NOT IN ('denied','pending') "
                f"ORDER BY seq DESC LIMIT ?",
                (project, *HANDOFF_CHANGE_ACTIONS, safe_limit),
            ).fetchall()
        return [
            {
                "time": stamp(r["created"]),
                "action": r["action"],
                "status": r["status"],
                "summary": (r["summary"] or "")[:240],
            }
            for r in rows
        ]
