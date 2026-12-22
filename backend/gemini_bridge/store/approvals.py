"""Approval queue, decision arbitration, and activity event persistence."""

from __future__ import annotations

import json
import time
import uuid

from ..command_policy import command_approval, command_prefix
from ..note_routing import Problem, stamp
from .db import KEYS, TTL


class ApprovalsMixin:
    @staticmethod
    def event(db, aid, cid, project, action, status, summary, log=None):
        db.execute(
            "INSERT INTO activity(aid,cid,project,action,status,created,summary,log) VALUES (?,?,?,?,?,?,?,?)",
            (aid, cid, project, action, status, time.time(), summary, log),
        )

    def finish(self, db, row, status, summary, result=None, log=None):
        db.execute(
            "UPDATE approvals SET status=?,result=?,args=NULL,snapshot=NULL WHERE id=?",
            (status, result, row["id"]),
        )
        self.event(db, row["id"], row["cid"], row["project"], row["action"], status, summary, log)

    def expire(self, db):
        for row in db.execute(
            "SELECT * FROM approvals WHERE expires<=? AND status IN ('pending','approved')",
            (time.time(),),
        ).fetchall():
            self.finish(db, row, "expired", "审批已过期。")

    def enqueue(
        self, db, instance, cid, project, action, targets, impact, diff, args, signature, revision
    ):
        self.expire(db)
        if (
            db.execute(
                "SELECT count(*) FROM approvals WHERE status IN ('pending','approved','running')"
            ).fetchone()[0]
            >= 64
        ):
            raise Problem("queue_full", "审批队列已满。")
        aid, now = uuid.uuid4().hex, time.time()
        db.execute(
            "INSERT INTO approvals VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)",
            (
                aid,
                instance,
                cid,
                project,
                action,
                json.dumps(targets),
                impact,
                diff,
                json.dumps(args),
                json.dumps(signature),
                revision,
                now,
                now + TTL,
                "pending",
            ),
        )
        self.event(db, aid, cid, project, action, "pending", impact)
        return aid

    @staticmethod
    def item(row):
        item = {
            "id": row["id"],
            "connectionId": row["cid"],
            "source": row["label"],
            "action": row["action"],
            "projectId": row["project"],
            "targets": json.loads(row["targets"]),
            "diff": row["diff"],
            "impact": row["impact"],
            "createdAt": stamp(row["created"]),
            "expiresAt": stamp(row["expires"]),
            "status": "running" if row["status"] == "approved" else row["status"],
        }
        if row["action"] == "run_command" and row["args"]:
            args = json.loads(row["args"])
            item.update(command_approval(args["command"], item["targets"][0]))
        return item

    def decide(self, aid, decision, cid=None, *, instance=None):
        state = {
            "allow_once": "approved",
            "allow_similar": "approved",
            "allow_all": "approved",
            "deny": "denied",
            "cancel": "cancelled",
        }.get(decision)
        if not state or (cid is not None and decision != "cancel"):
            raise Problem("invalid_decision", "Unknown decision.")
        with self.tx() as db:
            self.expire(db)
            query = "SELECT a.*,c.label FROM approvals a JOIN connections c ON c.id=a.cid WHERE a.id=?"
            row = db.execute(query, (aid,)).fetchone()
            if not row or (cid is not None and row["cid"] != cid) or (
                instance is not None and row["instance"] != instance
            ):
                raise Problem("not_found", "Unknown approval.")
            if row["status"] != "pending" and not (
                state == "cancelled" and row["status"] == "approved"
            ):
                raise Problem("already_decided", "审批已处理或过期。")
            if decision in ("allow_all", "allow_similar"):
                snap = json.loads(row["snapshot"]) if row["snapshot"] else None
                if isinstance(snap, dict) and snap.get("escalated") == "concurrent_mutation":
                    db.execute("UPDATE approvals SET status='approved' WHERE id=?", (aid,))
                else:
                    self.allow_all(db, row, instance, decision)
            elif state == "approved":
                db.execute("UPDATE approvals SET status=? WHERE id=?", (state, aid))
            else:
                self.finish(db, row, state, "请求已拒绝。" if state == "denied" else "请求已取消。")
            return self.item(db.execute(query, (aid,)).fetchone())

    def allow_all(self, db, row, instance, decision="allow_all"):
        aid, cid, project = row["id"], row["cid"], row["project"]
        if row["instance"] != instance or not db.execute(
            "SELECT 1 FROM current_links WHERE instance=? AND cid=?", (instance, cid)
        ).fetchone():
            raise Problem("unknown_connection", "此审批的连接已不可用。")

        revision, policy = self.policy(db, cid, project)
        if revision != row["revision"]:
            raise Problem("revision_conflict", "项目权限已更新，请重新发起请求。")

        snapshot = json.loads(row["snapshot"])
        if not isinstance(snapshot, dict) or not snapshot.get("permissions"):
            raise Problem(
                "approval_refresh_required",
                "此审批由旧版本创建。可允许一次，或重新发起后再选择允许全部。",
            )

        changed = []
        if row["action"] == "run_command":
            command = json.loads(row["args"])["command"]
            policy = {
                **dict.fromkeys(KEYS, "deny"), "connectionId": cid, "tasks": {},
                "plugins": {}, "command": "ask", "commandAllowPrefixes": [], **policy,
            }
            if policy["command"] != "ask":
                raise Problem("revision_conflict", "命令行权限已变化，请重新发起请求。")
            if decision == "allow_similar":
                prefix = command_prefix(command)
                prefixes = policy["commandAllowPrefixes"]
                if prefix is None or prefix in prefixes or len(prefixes) >= 64:
                    raise Problem("invalid_decision", "此命令不能加入同类放行。")
                policy["commandAllowPrefixes"] = [*prefixes, prefix]
                changed.append("同类命令 " + prefix)
            else:
                policy["command"] = "allow"
                changed.append("所有命令")
        elif decision == "allow_similar":
            raise Problem("invalid_decision", "同类放行只适用于简单命令。")
        else:
            for permission in dict.fromkeys(snapshot["permissions"]):
                if permission.startswith("task:"):
                    modes, key = policy["tasks"], permission[5:]
                elif permission.startswith("plugin:"):
                    modes, key = policy["plugins"], permission[7:]
                elif permission in KEYS:
                    modes, key = policy, permission
                else:
                    raise Problem("invalid_policy", "此审批包含未知权限。")
                mode = modes.get(key)
                if mode == "allow":
                    continue
                if mode != "ask":
                    raise Problem("revision_conflict", "此操作所需权限已变化，请重新发起请求。")
                modes[key] = "allow"
                changed.append(permission)
            if not changed:
                raise Problem("revision_conflict", "这些权限已更新，请重新发起请求。")

        revision += 1
        snapshot["decision"] = decision
        db.execute(
            "INSERT OR REPLACE INTO policies VALUES (?,?,?,?)",
            (cid, project, revision, json.dumps(policy)),
        )
        db.execute(
            "UPDATE approvals SET status='approved',revision=?,snapshot=? WHERE id=?",
            (revision, json.dumps(snapshot), aid),
        )
        self.event(
            db, aid, cid, project, "policy.save", "succeeded",
            f"已将 {', '.join(changed)} 设为允许，版本 {revision}。",
        )
        self.stale_approvals(db, cid, project, keep=aid)

    def approvals(self, cursor=None):
        bound = self.cursor_bound(cursor)
        items, size, last = [], 0, None
        with self.tx() as db:
            self.expire(db)
            rows = db.execute(
                """WITH recent AS (
                SELECT rowid AS seq,id,cid,project,action,targets,diff,impact,created,expires,status,
                       CASE WHEN action='run_command' THEN args END AS args FROM approvals
                ORDER BY (status IN ('pending','approved','running')) DESC,created DESC LIMIT 80)
                SELECT r.*,c.label FROM recent r JOIN connections c ON c.id=r.cid
                WHERE r.seq<? ORDER BY r.seq DESC""",
                (bound,),
            )
            for row in rows:
                item = self.item(row)
                size += len(json.dumps(item))
                if size > 800_000 and items:
                    return {"items": items, "nextCursor": last}
                items.append(item)
                last = str(row["seq"])
        return {"items": items, "nextCursor": None}
