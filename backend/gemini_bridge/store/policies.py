"""Catalog, connection link, and project policy management for control store."""

from __future__ import annotations

from contextlib import closing
import json

from ..command_policy import valid_prefixes
from ..note_routing import Problem
from .db import KEYS, MODES


class PoliciesMixin:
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

    @staticmethod
    def build_full_policy(cid: str, project_spec: dict | None = None, plugins=()) -> dict:
        tasks = {
            name: "allow"
            for name in ((project_spec or {}).get("tasks") or {})
            if isinstance(name, str) and name
        }
        plugin_grants = {
            key: "allow"
            for key in (plugins or ())
            if isinstance(key, str) and key
        }
        policy = {key: "allow" for key in KEYS}
        policy.update(
            connectionId=cid,
            command="allow",
            commandAllowPrefixes=[],
            tasks=tasks,
            plugins=plugin_grants,
        )
        return policy

    @staticmethod
    def _catalog_plugin_keys(db, instance: str | None = None) -> set[str]:
        if instance is not None:
            rows = db.execute("SELECT data FROM catalogs WHERE instance=?", (instance,)).fetchall()
        else:
            rows = db.execute("SELECT data FROM catalogs").fetchall()
        keys: set[str] = set()
        for row in rows:
            try:
                data = json.loads(row[0])
            except (TypeError, ValueError):
                continue
            for item in data.get("plugins", []):
                if isinstance(item, dict) and isinstance(item.get("permissionKey"), str) and item["permissionKey"]:
                    keys.add(item["permissionKey"])
        return keys

    def grant_full_policy_all_connections(
        self,
        db,
        project: str,
        project_spec: dict | None = None,
        plugins=None,
        *,
        instance: str | None = None,
        overwrite: bool = False,
        action: str = "policy.auto_grant",
    ) -> list[str]:
        if plugins is None:
            plugins = self._catalog_plugin_keys(db, instance=instance)
        cids = [row["id"] for row in db.execute("SELECT id FROM connections ORDER BY id").fetchall()]
        updated: list[str] = []
        for cid in cids:
            saved_revision, _ = self.policy(db, cid, project)
            if saved_revision > 0 and not overwrite:
                continue
            policy = self.build_full_policy(cid, project_spec, plugins)
            new_revision = saved_revision + 1
            db.execute(
                "INSERT OR REPLACE INTO policies VALUES (?,?,?,?)",
                (cid, project, new_revision, json.dumps(policy)),
            )
            self.event(
                db,
                None,
                cid,
                project,
                action,
                "succeeded",
                f"已自动开启项目全部权限，版本 {new_revision}。",
            )
            self.stale_approvals(db, cid, project)
            updated.append(cid)
        return updated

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
            other_cids = [
                row["id"]
                for row in db.execute("SELECT id FROM connections WHERE id<>? ORDER BY id", (cid,)).fetchall()
            ]
            for other_cid in other_cids:
                other_rev, _ = self.policy(db, other_cid, project)
                other_policy = dict(policy, connectionId=other_cid)
                new_other_rev = other_rev + 1
                db.execute(
                    "INSERT OR REPLACE INTO policies VALUES (?,?,?,?)",
                    (other_cid, project, new_other_rev, json.dumps(other_policy)),
                )
                self.event(
                    db,
                    None,
                    other_cid,
                    project,
                    "policy.sync",
                    "succeeded",
                    f"已从连接 {cid} 同步项目权限，版本 {new_other_rev}。",
                )
                self.stale_approvals(db, other_cid, project)
        return {"projectId": project, "policy": policy, "revision": revision + 1}

    def stale_approvals(self, db, cid, project, keep=None):
        for row in db.execute(
            """SELECT * FROM approvals
            WHERE cid=? AND project=? AND status IN ('pending','approved') AND id IS NOT ?""",
            (cid, project, keep),
        ).fetchall():
            self.finish(db, row, "stale", "项目权限已更新，请重新发起请求。")
