"""Local owner control plane. SQLite write transactions arbitrate every approval decision."""

import json
import sqlite3
import time
import uuid
from contextlib import closing, contextmanager
from datetime import datetime, timezone

from .command_policy import command_approval, command_prefix, valid_prefixes

MODES = {"allow", "ask", "deny"}
KEYS = {"read", "write", "delete", "push", "power"}
TTL = 600
HANDOFF_MAX_BYTES = 8192
HANDOFF_CHANGE_ACTIONS = (
    "write_file",
    "apply_patch",
    "delete_file",
    "move_file",
    "create_directory",
    "git_exec",
    "run_command",
)

_REQUIRED_SCHEMA_OBJECTS = frozenset({
    "connections",
    "catalogs",
    "current_links",
    "policies",
    "approvals",
    "activity",
    "active_tool_calls",
    "local_job_controls",
    "last_tool_calls",
    "handles",
    "bridge_flags",
    "session_handoffs",
    "approvals_state",
    "session_handoffs_project_updated",
})


class Problem(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def stamp(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat(timespec="milliseconds")


class Store:
    def __init__(self, path):
        self.path = path
        with closing(self._connect()) as db:
            mode_row = db.execute("PRAGMA journal_mode").fetchone()
            if not mode_row or str(mode_row[0]).lower() != "wal":
                db.execute("PRAGMA journal_mode = WAL;")
            existing = {
                row[0]
                for row in db.execute(
                    "SELECT name FROM sqlite_master WHERE type IN ('table', 'index')"
                ).fetchall()
            }
            if not _REQUIRED_SCHEMA_OBJECTS.issubset(existing):
                db.executescript("""
                    CREATE TABLE IF NOT EXISTS connections(id TEXT PRIMARY KEY,label TEXT NOT NULL);
                    CREATE TABLE IF NOT EXISTS catalogs(instance TEXT PRIMARY KEY,data TEXT NOT NULL);
                    CREATE TABLE IF NOT EXISTS current_links(instance TEXT,cid TEXT,PRIMARY KEY(instance,cid));
                    CREATE TABLE IF NOT EXISTS policies(cid TEXT,project TEXT,revision INTEGER,data TEXT,
                        PRIMARY KEY(cid,project));
                    CREATE TABLE IF NOT EXISTS approvals(
                        id TEXT PRIMARY KEY, instance TEXT, cid TEXT, project TEXT, action TEXT,
                        targets TEXT, impact TEXT, diff TEXT, args TEXT, snapshot TEXT, revision INTEGER,
                        created REAL, expires REAL, status TEXT, result TEXT);
                    CREATE INDEX IF NOT EXISTS approvals_state ON approvals(instance,status);
                    CREATE TABLE IF NOT EXISTS activity(
                        seq INTEGER PRIMARY KEY AUTOINCREMENT, aid TEXT, cid TEXT, project TEXT,
                        action TEXT, status TEXT, created REAL, summary TEXT, log TEXT);
                    CREATE TABLE IF NOT EXISTS active_tool_calls(
                        instance TEXT NOT NULL, id TEXT NOT NULL, project TEXT NOT NULL,
                        action TEXT NOT NULL, started REAL NOT NULL, PRIMARY KEY(instance,id));
                    CREATE TABLE IF NOT EXISTS local_job_controls(
                        instance TEXT, id TEXT, approval_id TEXT, cid TEXT, requested INTEGER DEFAULT 0,
                        finished REAL, outcome TEXT, PRIMARY KEY(instance,id));
                    CREATE TABLE IF NOT EXISTS last_tool_calls(
                        instance TEXT PRIMARY KEY, id TEXT NOT NULL, project TEXT NOT NULL,
                        action TEXT NOT NULL, status TEXT NOT NULL, finished REAL NOT NULL);
                    CREATE TABLE IF NOT EXISTS handles(
                        id TEXT, kind TEXT, cid TEXT, project TEXT, permission TEXT, target TEXT,
                        PRIMARY KEY(id,kind));
                    CREATE TABLE IF NOT EXISTS bridge_flags(
                        key TEXT PRIMARY KEY, value TEXT NOT NULL, updated REAL NOT NULL);
                    CREATE TABLE IF NOT EXISTS session_handoffs(
                        id TEXT PRIMARY KEY,
                        project TEXT NOT NULL,
                        cid TEXT,
                        title TEXT NOT NULL,
                        status TEXT NOT NULL DEFAULT 'active',
                        payload TEXT NOT NULL,
                        created REAL NOT NULL,
                        updated REAL NOT NULL
                    );
                    CREATE INDEX IF NOT EXISTS session_handoffs_project_updated
                        ON session_handoffs(project, status, updated DESC);
                """)

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.path, timeout=10.0)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA busy_timeout = 10000;")
        db.execute("PRAGMA synchronous = NORMAL;")
        return db

    @contextmanager
    def tx(self):
        db = self._connect()
        try:
            with db:
                db.execute("BEGIN IMMEDIATE")
                yield db
        finally:
            db.close()

    def register_catalog(self, instance, config, links):
        with self.tx() as db:
            # A previous server could have exited during an invocation.
            db.execute("DELETE FROM active_tool_calls WHERE instance=?", (instance,))
            db.execute("DELETE FROM local_job_controls WHERE instance=?", (instance,))
            db.execute("DELETE FROM current_links WHERE instance<>?", (instance,))
            for row in db.execute(
                "SELECT * FROM approvals WHERE instance<>? AND status IN ('pending','approved')",
                (instance,),
            ).fetchall():
                self.finish(db, row, "stale", "连接地址已变，请在新连接下重新发起请求。")
            previous = db.execute("SELECT data FROM catalogs WHERE instance=?", (instance,)).fetchone()
            if previous:
                old = json.loads(previous["data"])
                if old.get("plugins", []) != config.get("plugins", []):
                    self.reset_plugin_grants(db, links)
                for project, spec in old["projects"].items():
                    if spec != config["projects"].get(project):
                        for cid in links:
                            policy = {key: "deny" for key in KEYS}
                            policy.update(connectionId=cid, tasks={}, plugins={})
                            db.execute(
                                "UPDATE policies SET revision=revision+1,data=? WHERE cid=? AND project=?",
                                (json.dumps(policy), cid, project),
                            )
                        rows = db.execute(
                            "SELECT * FROM approvals WHERE instance=? AND project=? AND status IN ('pending','approved')",
                            (instance, project),
                        ).fetchall()
                        for row in rows:
                            self.finish(db, row, "stale", "项目路径或任务配置已更新。")
            db.execute("INSERT OR REPLACE INTO catalogs VALUES (?,?)", (instance, json.dumps(config)))

    def reset_plugin_grants(self, db, links):
        for cid in links:
            for row in db.execute("SELECT * FROM policies WHERE cid=?", (cid,)).fetchall():
                policy = json.loads(row["data"])
                if policy.get("plugins"):
                    policy["plugins"] = {}
                    db.execute(
                        "UPDATE policies SET revision=revision+1,data=? WHERE cid=? AND project=?",
                        (json.dumps(policy), cid, row["project"]),
                    )
                    self.stale_approvals(db, cid, row["project"])

    def catalog(self, instance):
        with closing(self._connect()) as db:
            row = db.execute("SELECT data FROM catalogs WHERE instance=?", (instance,)).fetchone()
        if not row:
            raise Problem("unavailable", "无法读取正在运行的服务的项目清单。")
        return json.loads(row[0])

    def sync_links(self, instance, links):
        with self.tx() as db:
            db.execute("DELETE FROM current_links WHERE instance=?", (instance,))
            db.executemany("INSERT OR REPLACE INTO connections VALUES (?,?)", links.items())
            db.executemany("INSERT INTO current_links VALUES (?,?)", ((instance, cid) for cid in links))

    @staticmethod
    def policy(db, cid, project):
        row = db.execute(
            "SELECT revision,data FROM policies WHERE cid=? AND project=?", (cid, project)
        ).fetchone()
        return (row[0], json.loads(row[1])) if row else (0, {})

    def save(self, project, policy, revision, projects, plugins, *, commands=False):
        if not isinstance(project, str) or project not in projects or not isinstance(policy, dict):
            raise Problem("invalid_policy", "Unknown project or invalid policy.")
        tasks = policy.get("tasks")
        plugin_modes = policy.get("plugins")
        required = KEYS | {"tasks", "plugins", "connectionId"}
        allowed = required | ({"command", "commandAllowPrefixes"} if commands else set())
        if (
            not required <= set(policy) <= allowed
            or type(revision) is not int
            or not isinstance(policy["connectionId"], str)
            or any(policy[k] not in MODES for k in KEYS)
            or ("command" in policy and policy["command"] not in MODES)
            or ("commandAllowPrefixes" in policy and not valid_prefixes(policy["commandAllowPrefixes"]))
            or not isinstance(tasks, dict)
            or set(tasks) - set(projects[project]["tasks"])
            or any(v not in MODES for v in tasks.values())
            or not isinstance(plugin_modes, dict)
            or set(plugin_modes) - plugins
            or any(v not in MODES for v in plugin_modes.values())
        ):
            raise Problem("invalid_policy", "Invalid permission names, modes or revision.")
        cid = policy["connectionId"]
        with self.tx() as db:
            if not db.execute("SELECT 1 FROM current_links WHERE cid=?", (cid,)).fetchone():
                raise Problem("unknown_connection", "Unknown connection.")
            saved_revision, previous = self.policy(db, cid, project)
            if saved_revision != revision:
                raise Problem("revision_conflict", "权限已被修改，请刷新后再保存。")
            policy = dict(policy)
            if commands:
                policy.setdefault("command", previous.get("command", "ask"))
                policy.setdefault("commandAllowPrefixes", previous.get("commandAllowPrefixes", []))
            db.execute(
                "INSERT OR REPLACE INTO policies VALUES (?,?,?,?)",
                (cid, project, revision + 1, json.dumps(policy)),
            )
            self.event(
                db,
                None,
                cid,
                project,
                "policy.save",
                "succeeded",
                f"已保存项目权限，版本 {revision + 1}。",
            )
            self.stale_approvals(db, cid, project)
        return {"projectId": project, "policy": policy, "revision": revision + 1}

    def stale_approvals(self, db, cid, project, keep=None):
        for row in db.execute(
            """SELECT * FROM approvals
            WHERE cid=? AND project=? AND status IN ('pending','approved') AND id IS NOT ?""",
            (cid, project, keep),
        ).fetchall():
            self.finish(db, row, "stale", "项目权限已更新，请重新发起请求。")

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
            db.execute("INSERT INTO local_job_controls(instance,id,approval_id,cid) VALUES (?,?,?,?)",
                       (instance, call_id, approval_id, cid))

    def requested_stops(self, instance):
        with closing(self._connect()) as db:
            return {row[0] for row in db.execute(
                "SELECT id FROM local_job_controls WHERE instance=? AND requested=1 AND outcome IS NULL",
                (instance,),
            )}

    def stop_call(self, instance, call_id):
        if not isinstance(call_id, str) or len(call_id) != 32:
            raise Problem("invalid_request", "Invalid call ID.")
        with self.tx() as db:
            # Keep completed acknowledgements briefly for concurrent native callers.
            db.execute("DELETE FROM local_job_controls WHERE finished<?",
                       (time.time() - 60,))
            changed = db.execute(
                "UPDATE local_job_controls SET requested=1 WHERE instance=? AND id=? AND outcome IS NULL",
                (instance, call_id),
            ).rowcount
            if not changed:
                raise Problem("not_found", "This call is no longer stoppable.")
        deadline = time.monotonic() + 8
        with closing(self._connect()) as db:
            while time.monotonic() < deadline:
                row = db.execute("SELECT outcome FROM local_job_controls WHERE instance=? AND id=?",
                                 (instance, call_id)).fetchone()
                if row is None or row[0] is not None:
                    if row and row[0] == "interrupted":
                        return {"id": call_id, "stopped": True, "status": "interrupted"}
                    raise Problem("already_finished", "The job has already finished.")
                time.sleep(.04)
        raise Problem("stop_pending", "Stop requested; refresh to see the final state.")

    def finish_tool_call(self, instance, call_id, status, *, background=False):
        with self.tx() as db:
            row = db.execute(
                "SELECT project,action FROM active_tool_calls WHERE instance=? AND id=?",
                (instance, call_id),
            ).fetchone()
            if row is not None:
                if background:
                    job = db.execute("SELECT approval_id,cid FROM local_job_controls WHERE instance=? AND id=?",
                                     (instance, call_id)).fetchone()
                    if job:
                        if job["approval_id"] and status == "interrupted":
                            # The earlier success receipt only returned a background job ID.
                            db.execute("UPDATE approvals SET status=?,result=NULL WHERE id=? AND status='succeeded'",
                                       (status, job["approval_id"]))
                        self.event(db, job["approval_id"], job["cid"], row["project"], row["action"],
                                   status, f"{row['action']} · {status}")
                db.execute("DELETE FROM active_tool_calls WHERE instance=? AND id=?", (instance, call_id))
                db.execute("DELETE FROM local_job_controls WHERE instance=? AND id=? AND requested=0",
                           (instance, call_id))
                db.execute("UPDATE local_job_controls SET outcome=?,finished=? WHERE instance=? AND id=?",
                           (status, time.time(), instance, call_id))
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
                db, None, None, None,
                "bridge.pause" if paused else "bridge.resume",
                "succeeded",
                "用户已暂停本机工具调用" if paused else "用户已恢复本机工具调用",
            )
        return {"paused": bool(paused), "stoppedJobs": int(stopped)}

    def dashboard(self, instance):
        with self.tx() as db:
            self.expire(db)
            last = db.execute("SELECT * FROM last_tool_calls WHERE instance=?", (instance,)).fetchone()
            paused_row = db.execute("SELECT value FROM bridge_flags WHERE key='paused'").fetchone()
            return {
                "paused": bool(paused_row and paused_row[0] == "1"),
                "activeCalls": [
                    {
                        "id": row["id"], "action": row["action"], "projectId": row["project"],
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
                "lastToolCall": {
                    "id": last["id"], "action": last["action"], "projectId": last["project"],
                    "status": last["status"], "createdAt": stamp(last["finished"]),
                } if last is not None else None,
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
                record_id = row["id"]
                created_ts = row["created"]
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
                record_id = uuid.uuid4().hex[:16]
                created_ts = now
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
                "SELECT id, title, updated FROM session_handoffs "
                "WHERE project=? AND status='active' ORDER BY updated DESC, rowid DESC LIMIT 1",
                (project,),
            ).fetchone()
        if not row:
            return None
        return {
            "id": row["id"],
            "title": row["title"],
            "updated_at": stamp(row["updated"]),
        }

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
        return {
            "id": row["id"],
            "project": row["project"],
            "cid": row["cid"],
            "title": row["title"],
            "status": row["status"],
            "payload": json.loads(row["payload"]),
            "created_at": stamp(row["created"]),
            "updated_at": stamp(row["updated"]),
        }

    def list_handoffs(self, project: str, limit: int = 10) -> list[dict]:
        safe_limit = max(1, min(int(limit), 50))
        with closing(self._connect()) as db:
            rows = db.execute(
                "SELECT id, title, status, created, updated FROM session_handoffs "
                "WHERE project=? ORDER BY updated DESC, rowid DESC LIMIT ?",
                (project, safe_limit),
            ).fetchall()
        return [
            {
                "id": r["id"],
                "title": r["title"],
                "status": r["status"],
                "created_at": stamp(r["created"]),
                "updated_at": stamp(r["updated"]),
            }
            for r in rows
        ]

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
