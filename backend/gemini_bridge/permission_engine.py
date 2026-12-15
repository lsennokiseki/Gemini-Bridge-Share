"""MCP authorization and single-use execution. Owner decisions are local Native Messaging only."""

import asyncio
import contextlib
import contextvars
import json
import logging
import threading
import time
from datetime import datetime
from pathlib import Path

import anyio

from mcp import types
from mcp.server.auth.middleware.auth_context import get_access_token
from mcp.server.fastmcp import FastMCP

from .control_store import Problem, Store
from .files import before_publish, path_bindings
from .permission_scope import Resolver, Scope, file_stamp, preview

active_call = contextvars.ContextVar("bridge_authorized_call")
logger = logging.getLogger(__name__)
executing_job = contextvars.ContextVar("bridge_executing_job", default=None)
secret_url_subject = contextvars.ContextVar("bridge_secret_url_subject", default=None)

_TRACE_MAX_BYTES = 2 * 1024 * 1024


def _compact_trace_value(val, depth=0):
    if depth >= 3:
        return "<nested>"
    if isinstance(val, str):
        if len(val) > 240:
            return f"{val[:240]}... <truncated:{len(val)} chars>"
        return val
    if isinstance(val, dict):
        out = {}
        for idx, (k, v) in enumerate(val.items()):
            if idx >= 16:
                out["..."] = f"+{len(val) - 16} keys"
                break
            out[str(k)] = _compact_trace_value(v, depth + 1)
        return out
    if isinstance(val, list):
        items = [_compact_trace_value(x, depth + 1) for x in val[:10]]
        if len(val) > 10:
            items.append(f"...+{len(val) - 10} items")
        return items
    return val


def _summarize_trace_result(result):
    if result is None:
        return None
    if isinstance(result, dict):
        return _compact_trace_value(result)
    sc = getattr(result, "structuredContent", None)
    if sc is not None:
        return _compact_trace_value(sc)
    content = getattr(result, "content", None)
    if isinstance(content, list) and content:
        text = getattr(content[0], "text", None)
        if isinstance(text, str):
            return text[:400] + ("..." if len(text) > 400 else "")
    return None


def _write_mcp_trace(store_path, entry):
    try:
        log_dir = Path(store_path).parent / "logs"
        log_dir.mkdir(parents=True, exist_ok=True)
        log_file = log_dir / "mcp_trace.jsonl"
        if log_file.exists() and log_file.stat().st_size >= _TRACE_MAX_BYTES:
            prev_file = log_dir / "mcp_trace.prev.jsonl"
            if prev_file.exists():
                prev_file.unlink()
            log_file.replace(prev_file)
        with log_file.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except Exception:
        pass


class ProtectedMCP(FastMCP):
    async def list_tools(self):
        tools = await super().list_tools()
        receipt = {
            "type": "object",
            "required": ["id", "status", "next"],
            "properties": {
                "id": {"type": "string"},
                "status": {"const": "pending"},
                "next": {"type": "string"},
            },
        }
        for tool in tools:
            if tool.outputSchema and tool.name not in ("approval_status", "cancel_approval"):
                tool.outputSchema = {"type": "object", "anyOf": [tool.outputSchema, receipt]}
        return tools

    async def call_tool(self, name, arguments):
        token = get_access_token()
        subject = token.subject if token else secret_url_subject.get()
        if not subject:
            raise PermissionError("An authenticated connection is required.")
        if name == "run_command" and (cancellation := getattr(self, "command_cancellation", None)):
            request_id = self._mcp_server.request_context.request_id
            return await cancellation.track(
                subject, request_id, lambda: self.permissions.call(subject, name, arguments)
            )
        return await self.permissions.call(subject, name, arguments)


class Permissions:
    def __init__(self, mcp, projects, auth, path, plugins):
        self.mcp, self.projects, self.auth = mcp, projects, auth
        self.instance = auth.issuer
        self.store = Store(path)
        self.plugins = plugins
        self.resolver = Resolver(projects, self.store, plugins.tools)
        auth.ticket_binding = self.ticket_binding
        mcp.permissions = self
        self.local_jobs = {}
        self.background_jobs = set()
        self._links_lock = threading.Lock()
        self.links = None
        self.sync_links()
        self.store.register_catalog(self.instance, dict(projects.config, plugins=plugins.metadata, capabilities=plugins.capabilities), self.links)

        @mcp.tool(annotations=types.ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=False))
        def approval_status(id: str) -> dict:
            """Query your one-time request by ID. A succeeded request includes its result."""
            raise RuntimeError("Requires an authenticated connection.")

        @mcp.tool()
        def cancel_approval(id: str) -> dict:
            """Cancel your pending request before the owner decides it."""
            raise RuntimeError("Requires an authenticated connection.")

    @staticmethod
    def current_call():
        return active_call.get()

    def sync_links(self):
        with self._links_lock:
            links = self.auth.connections()
            if links != self.links:
                self.store.sync_links(self.instance, links)
                self.links = links

    def identity(self, cid):
        self.sync_links()
        if cid not in self.links:
            raise PermissionError("Connection expired or revoked. Reconnect Gemini Bridge.")

    def power_grant(self):
        cid, scope, revision = active_call.get()

        def still_allowed():
            if cid not in self.auth.connections():
                return False
            with self.store.tx() as db:
                current, policy = self.store.policy(db, cid, scope.project)
            return revision == current and scope.mode(policy) != "deny"

        return (cid, scope.project), still_allowed

    def target_allowed(self, path, scope):
        return str(path) in scope.targets or self.plugins.allows_download(Path(path), scope.permissions)

    def ticket_binding(self, path):
        cid, scope, revision = active_call.get()
        if not self.target_allowed(path, scope):
            raise PermissionError("Transfer target changed.")
        return {
            "cid": cid,
            "project": scope.project,
            "rights": scope.permissions,
            "revision": revision,
            "stamp": file_stamp(Path(path)),
        }

    def verify_ticket(self, info):
        b = info.get("binding")
        if not b or b["cid"] not in self.auth.connections():
            raise PermissionError("Transfer grant expired.")
        with self.store.tx() as db:
            revision, policy = self.store.policy(db, b["cid"], b["project"])
        path = Path(info["path"])
        generated = self.plugins.allows_download(path, b["rights"])
        if not generated and self.resolver.owner(path) != b["project"]:
            raise PermissionError("Transfer project changed.")
        if (
            path.resolve() != path
            or file_stamp(path) != b["stamp"]
            or revision != b["revision"]
            or Scope(b["project"], b["rights"], [], "").mode(policy) == "deny"
        ):
            raise PermissionError("Transfer target or permission changed.")

    def _maybe_inherit_initial_policies(self, db, cid: str) -> bool:
        """Inherit project policies from an existing connection on first call of a newly paired cid."""
        if not db.execute("SELECT 1 FROM connections WHERE id=?", (cid,)).fetchone():
            return False
        if db.execute("SELECT 1 FROM policies WHERE cid=? LIMIT 1", (cid,)).fetchone():
            return False
        template_row = db.execute(
            """SELECT p.cid FROM policies p
            WHERE p.cid<>?
            GROUP BY p.cid
            ORDER BY COUNT(*) DESC, MAX(p.revision) DESC
            LIMIT 1""",
            (cid,),
        ).fetchone()
        if not template_row:
            return False
        template_cid = template_row["cid"]
        rows = db.execute(
            "SELECT project, data FROM policies WHERE cid=?",
            (template_cid,),
        ).fetchall()
        if not rows:
            return False
        for row in rows:
            policy_data = json.loads(row["data"])
            if isinstance(policy_data, dict):
                policy_data["connectionId"] = cid
            db.execute(
                "INSERT INTO policies(cid, project, revision, data) VALUES (?,?,?,?)",
                (cid, row["project"], 1, json.dumps(policy_data)),
            )
        self.store.event(
            db,
            None,
            cid,
            None,
            "policy.inherit",
            "succeeded",
            f"首次调用自动从连接 {template_cid} 继承 {len(rows)} 个项目权限。",
        )
        return True

    async def call(self, cid, name, arguments):
        with self.projects.snapshot():
            return await self._snapshot_call(cid, name, arguments)

    def _authorize_call_sync(self, cid, name, a, trace):
        if self.store.is_paused():
            trace["status"] = "denied"
            trace["mode"] = "paused"
            trace["error"] = "PermissionError: Gemini Bridge is paused by the user. Stop calling local tools until resumed."
            with self.store.tx() as db:
                self.store.event(
                    db,
                    None,
                    cid,
                    a.get("project"),
                    name,
                    "denied",
                    f"已暂停拦截 · {name}",
                    "用户已在 Gemini Bridge 控制栏开启暂停。",
                )
            raise PermissionError(
                "Gemini Bridge is paused by the user. Stop calling local tools until resumed."
            )
        try:
            scope = self.resolver.resolve(cid, name, a)
        except (OSError, ValueError) as exc:
            trace["status"] = "denied"
            trace["error"] = f"{type(exc).__name__}: {exc}"
            with self.store.tx() as db:
                self.store.event(
                    db,
                    None,
                    cid,
                    a.get("project"),
                    name,
                    "denied",
                    "操作的范围或参数未通过检查。",
                    str(exc)[:800],
                )
            raise
        trace["project"] = scope.project
        with self.store.tx() as db:
            if self._maybe_inherit_initial_policies(db, cid):
                trace["inherited_policies"] = True
            revision, policy = self.store.policy(db, cid, scope.project)
            mode = scope.mode(policy)
            trace["mode"] = mode
            if mode == "deny":
                self.store.event(db, None, cid, scope.project, name, "denied", scope.summary())
        if mode == "deny":
            trace["status"] = "denied"
            trace["error"] = "PermissionError: Connection lacks permission for this project action."
            raise PermissionError("Connection lacks permission for this project action.")
        return scope, revision, mode

    def _enqueue_ask_sync(self, cid, name, a, scope, revision, signature, diff):
        with self.store.tx() as db:
            if self.store.policy(db, cid, scope.project)[0] != revision:
                raise PermissionError("Policy changed. Submit a fresh request.")
            return self.store.enqueue(
                db,
                self.instance,
                cid,
                scope.project,
                name,
                scope.targets,
                scope.impact,
                diff,
                a,
                {"signature": signature, "permissions": scope.permissions},
                revision,
            )

    def _record_call_event_sync(self, cid, project, name, status, summary, log=None):
        with self.store.tx() as db:
            self.store.event(db, None, cid, project, name, status, summary, log)

    async def _snapshot_call(self, cid, name, arguments):
        t0 = time.monotonic()
        trace = {
            "ts": datetime.now().astimezone().isoformat(timespec="seconds"),
            "cid": cid,
            "tool": name,
            "project": None,
            "mode": None,
            "status": "started",
            "args": _compact_trace_value(arguments if isinstance(arguments, dict) else {}),
        }
        try:
            await asyncio.to_thread(self.identity, cid)
            tool = self.mcp._tool_manager.get_tool(name)
            if not tool:
                raise ValueError("Unknown tool.")
            metadata = tool.fn_metadata
            a = metadata.arg_model.model_validate(metadata.pre_parse_json(arguments)).model_dump(
                mode="json", by_alias=True
            )
            trace["args"] = _compact_trace_value(a)
            trace["project"] = a.get("project")
            if name == "approval_status":
                res = await asyncio.to_thread(self.status, cid, a["id"])
                trace["status"] = "succeeded"
                trace["result_summary"] = _summarize_trace_result(res)
                return res
            if name == "cancel_approval":
                row = await asyncio.to_thread(self.store.decide, a["id"], "cancel", cid)
                res = {"id": row["id"], "status": row["status"]}
                trace["status"] = "succeeded"
                trace["result_summary"] = res
                return res
            scope, revision, mode = await asyncio.to_thread(self._authorize_call_sync, cid, name, a, trace)
            if mode == "ask":
                if len(json.dumps(a)) > 4 * 1024 * 1024:
                    raise ValueError("Operation is too large for the approval queue; use a transfer link.")
                signature, diff = await asyncio.to_thread(preview, name, a, scope)
                aid = await asyncio.to_thread(
                    self._enqueue_ask_sync, cid, name, a, scope, revision, signature, diff
                )
                receipt = {"id": aid, "status": "pending", "next": "Call approval_status with this id."}
                trace["status"] = "pending"
                trace["result_summary"] = receipt
                return types.CallToolResult(
                    content=[types.TextContent(type="text", text=json.dumps(receipt))],
                    structuredContent=receipt,
                )
            try:
                result = await self.execute(cid, name, a, scope, revision)
            except Exception as exc:
                trace["status"] = "failed"
                trace["error"] = f"{type(exc).__name__}: {exc}"
                await asyncio.to_thread(
                    self._record_call_event_sync, cid, scope.project, name, "failed", str(exc)[:800]
                )
                raise
            state, log = self.describe(result)
            await asyncio.to_thread(
                self._record_call_event_sync, cid, scope.project, name, state, scope.summary(), log
            )
            trace["status"] = state
            trace["result_summary"] = _summarize_trace_result(result)
            return result
        except Exception as exc:
            if trace["status"] == "started":
                trace["status"] = "failed"
            if "error" not in trace:
                trace["error"] = f"{type(exc).__name__}: {exc}"
            raise
        finally:
            trace["duration_ms"] = int((time.monotonic() - t0) * 1000)
            with anyio.CancelScope(shield=True):
                await asyncio.to_thread(_write_mcp_trace, self.store.path, trace)

    @staticmethod
    def describe(result):
        data = result.structuredContent or {}
        # Log task output on explicit status reads. Never persist bearer download URLs in the activity feed.
        state = data.get("state")
        if state in ("running", "pending", "failed", "cancelled", "timed_out", "interrupted"):
            status = state
        else:
            status = (
                "failed"
                if data.get("exit_code") not in (None, 0) or data.get("timed_out")
                else "succeeded"
            )
        log = (
            data.get("log_tail")
            or data.get("stderr_tail")
            or data.get("stderr")
            or data.get("stdout_tail")
            or data.get("stdout")
        )
        if not log:
            log = data.get("result") if isinstance(data.get("result"), str) else None
        return status, log[-1600:] if isinstance(log, str) else None

    def bind_job(self, stop, state):
        call_id, approval_id, cid = executing_job.get()
        self.store.bind_local_job(self.instance, call_id, approval_id, cid)
        self.local_jobs[call_id] = (stop, state)

    async def monitor_jobs(self):
        while True:
            if self.local_jobs:
                try:
                    requested = self.store.requested_stops(self.instance)
                    for call_id, (stop, state) in list(self.local_jobs.items()):
                        if call_id in requested and state() == "running":
                            await stop()
                        status = state()
                        if status != "running" and call_id in self.background_jobs:
                            self.background_jobs.remove(call_id)
                            self.store.finish_tool_call(self.instance, call_id, status, background=True)
                            self.local_jobs.pop(call_id)
                except Exception:
                    logger.exception("Could not update local job state")
            await asyncio.sleep(.12)

    async def execute(self, cid, name, args, scope, revision, signature=(), approval_id=None):
        token = path_bindings.set({})
        try:
            return await self._execute_bound(cid, name, args, scope, revision, signature, approval_id)
        finally:
            path_bindings.reset(token)

    def _start_execution_sync(self, cid, name, args, scope, revision):
        current = self.resolver.resolve(cid, name, args)
        if current != scope:
            raise PermissionError("Operation target changed.")
        with self.store.tx() as db:
            rev, policy = self.store.policy(db, cid, scope.project)
            if rev != revision or scope.mode(policy) == "deny":
                raise PermissionError("Project permissions changed.")
            return self.store.start_tool_call(db, self.instance, scope.project, name)

    async def _execute_bound(self, cid, name, args, scope, revision, signature, approval_id):
        tool = self.mcp._tool_manager.get_tool(name)
        call_id = await asyncio.to_thread(self._start_execution_sync, cid, name, args, scope, revision)

        token = executing_job.set((call_id, approval_id, cid))
        status = "failed"
        try:
            result = await self._invoke_tool(tool, cid, name, args, scope, revision, signature)
            status, _ = self.describe(result)
            if call_id in self.local_jobs:
                status = self.local_jobs[call_id][1]()
            return result
        except asyncio.CancelledError:
            status = "interrupted"
            raise
        finally:
            executing_job.reset(token)
            # A background job outlives the MCP response. Keep the same ID until exit.
            if status == "running" and call_id in self.local_jobs:
                self.background_jobs.add(call_id)
            else:
                self.local_jobs.pop(call_id, None)
                with anyio.CancelScope(shield=True):
                    await asyncio.to_thread(self.store.finish_tool_call, self.instance, call_id, status)

    def _enrich_file_access_scope_sync(self, cid, raw):
        with self.store.tx() as db:
            allowed_projects = [
                p
                for p in self.projects.config["projects"]
                if self.store.policy(db, cid, p)[1].get("read", "deny") != "deny"
            ]
            raw["registered_projects"] = allowed_projects
            if isinstance(raw.get("project_roots"), dict):
                allowed_set = set(allowed_projects)
                raw["project_roots"] = {
                    p: path
                    for p, path in raw["project_roots"].items()
                    if p in allowed_set
                }
        target_project = raw.get("project") if isinstance(raw, dict) else None
        if target_project:
            try:
                hint = self.store.get_active_handoff_hint(target_project)
                if hint:
                    raw["handoff_hint"] = {
                        **hint,
                        "note": "仅当用户明确要求继续历史任务时，再调用 project_handoff(action='read', project=...) 读取详情；全新无关任务请忽略。",
                    }
            except Exception:
                logger.exception("Could not query active handoff hint")
            jobs = getattr(self.mcp, "command_jobs", None)
            if jobs is not None:
                try:
                    active_jobs = jobs.list_for_project(
                        target_project, cid, limit=5, recent_seconds=600
                    )
                    if active_jobs:
                        raw["active_command_jobs"] = active_jobs
                except Exception:
                    logger.exception("Could not list active command jobs")

    async def _invoke_tool(self, tool, cid, name, args, scope, revision, signature):
        stamps = {path: stamp for path, stamp, *_ in signature}

        def validate_publish(path):
            if (
                not self.target_allowed(path, scope)
                or path.resolve() != path
                or (str(path) in stamps and file_stamp(path) != stamps[str(path)])
            ):
                raise PermissionError("File changed during execution.")
            if cid not in self.auth.connections():
                raise PermissionError("Connection revoked.")
            with self.store.tx() as db:
                if self.store.policy(db, cid, scope.project)[0] != revision:
                    raise PermissionError("Permission changed during execution.")

        context = active_call.set((cid, scope, revision))
        plugin_tool = self.plugins.tools.get(name)
        publishes = name in {"apply_patch", "write_file"} or (
            plugin_tool and plugin_tool.protects_publish
        )
        publish_token = before_publish.set(validate_publish if publishes else None)
        try:
            raw = await tool.run(args)
        finally:
            before_publish.reset(publish_token)
            active_call.reset(context)
        if name == "file_access_scope":
            await asyncio.to_thread(self._enrich_file_access_scope_sync, cid, raw)
        if name == "run_task":
            await asyncio.to_thread(self.remember_handle, raw["job_id"], "task", cid, scope)
        if plugin_tool and plugin_tool.on_result:
            await asyncio.to_thread(plugin_tool.on_result, self, cid, name, scope, raw)
        converted = tool.fn_metadata.convert_result(raw)
        blocks, data = converted if isinstance(converted, tuple) else (converted, None)
        return types.CallToolResult(content=blocks, structuredContent=data)

    def remember_handle(self, key, kind, cid, scope):
        with self.store.tx() as db:
            db.execute(
                "INSERT INTO handles VALUES (?,?,?,?,?,?)",
                (key, kind, cid, scope.project, scope.permissions[0], scope.targets[0]),
            )

    def status(self, cid, aid):
        with self.store.tx() as db:
            self.store.expire(db)
            row = db.execute("SELECT * FROM approvals WHERE id=? AND cid=?", (aid, cid)).fetchone()
            if not row:
                raise Problem("not_found", "Unknown approval.")
            reply = {"id": aid, "status": "running" if row["status"] == "approved" else row["status"]}
            if row["result"] and self.store.policy(db, cid, row["project"])[0] == row["revision"]:
                original = types.CallToolResult.model_validate_json(row["result"])
                reply["result"] = original.structuredContent
                receipt = types.TextContent(type="text", text=json.dumps(reply, ensure_ascii=False))
                return types.CallToolResult(
                    content=[receipt, *original.content], structuredContent=reply
                )
            return reply

    async def run_approved(self, row):
        with self.projects.snapshot():
            return await self._snapshot_run_approved(row)

    async def _snapshot_run_approved(self, row):
        aid, cid, name = row["id"], row["cid"], row["action"]
        try:
            self.identity(cid)
            args = json.loads(row["args"])
            scope = self.resolver.resolve(cid, name, args)
            signature, _ = await asyncio.to_thread(preview, name, args, scope)
            with self.store.tx() as db:
                self.store.expire(db)
                latest = db.execute("SELECT * FROM approvals WHERE id=?", (aid,)).fetchone()
                if latest["status"] != "approved":
                    return
                rev, policy = self.store.policy(db, cid, scope.project)
                snapshot = json.loads(latest["snapshot"])
                # Legacy rows stored only the file fingerprint and support single approval.
                expected_mode = "ask"
                if isinstance(snapshot, dict):
                    if snapshot.get("decision") in ("allow_all", "allow_similar"):
                        expected_mode = "allow"
                    expected_permissions = tuple(snapshot["permissions"])
                    expected_signature = snapshot["signature"]
                else:
                    expected_permissions = scope.permissions
                    expected_signature = snapshot
                if (
                    scope.project != row["project"]
                    or scope.permissions != expected_permissions
                    or scope.mode(policy) != expected_mode
                    or rev != latest["revision"]
                    or scope.targets != json.loads(row["targets"])
                    or signature != expected_signature
                    or scope.impact != row["impact"]
                ):
                    self.store.finish(db, row, "stale", "目标或权限已变化，须重新请求。")
                    return
                db.execute("UPDATE approvals SET status='running' WHERE id=?", (aid,))
            self.identity(cid)
            result = await self.execute(cid, name, args, scope, rev, signature, aid)
        except Exception as exc:
            with self.store.tx() as db:
                state = db.execute("SELECT status FROM approvals WHERE id=?", (aid,)).fetchone()[0]
                if state in ("running", "approved"):
                    self.store.finish(
                        db, row, "failed" if state == "running" else "stale", str(exc)[:800]
                    )
            return
        state, log = self.describe(result)
        with self.store.tx() as db:
            status = state if state in ("failed", "interrupted") else "succeeded"
            self.store.finish(
                db, row, status, scope.summary() + " · " + state, result.model_dump_json(), log
            )

    async def worker(self):
        with self.store.tx() as db:
            for r in db.execute(
                "SELECT * FROM approvals WHERE instance=? AND status='running'", (self.instance,)
            ).fetchall():
                self.store.finish(db, r, "failed", "服务在执行中断开，结果未知。")
        next_cleanup = next_sync = 0
        while True:
            try:
                if time.time() >= next_sync:
                    self.sync_links()
                    next_sync = time.time() + 5
                with self.store.tx() as db:
                    self.store.expire(db)
                    if time.time() >= next_cleanup:
                        cutoff = time.time() - 86400 * 7
                        db.execute(
                            "DELETE FROM approvals WHERE created<? AND status NOT IN ('approved','pending','running')",
                            (cutoff,),
                        )
                        db.execute("DELETE FROM activity WHERE created<?", (cutoff,))
                        next_cleanup = time.time() + 3600
                    row = db.execute(
                        "SELECT * FROM approvals WHERE instance=? AND status='approved' ORDER BY created LIMIT 1",
                        (self.instance,),
                    ).fetchone()
                if row:
                    await self.run_approved(row)
                    continue
            except Exception:
                logger.exception("Local approval worker failed")
            await asyncio.sleep(0.3)

    def attach(self, app):
        if cancellation := getattr(self.mcp, "command_cancellation", None):
            cancellation.install(app, self.mcp.settings.streamable_http_path)
        original = app.router.lifespan_context

        @contextlib.asynccontextmanager
        async def lifespan(app):
            async with original(app) as state:
                monitor = asyncio.create_task(self.monitor_jobs())
                worker = asyncio.create_task(self.worker())
                try:
                    yield state
                finally:
                    monitor.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await monitor
                    worker.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await worker

        app.router.lifespan_context = lifespan
