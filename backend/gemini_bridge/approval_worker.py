"""Approved tool execution, local job monitoring, and background approval worker."""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import json
import logging
import time
from pathlib import Path

import anyio

from mcp import types

from .control_store import Problem
from .files import before_publish, path_bindings
from .instruction_delivery import INSTRUCTION_ELIGIBLE_TOOLS, MAX_CHARS_PER_FILE, MAX_TOTAL_CHARS
from .permission_scope import file_stamp, preview

active_call = contextvars.ContextVar("bridge_authorized_call")
current_session = contextvars.ContextVar("bridge_current_session", default=None)
executing_job = contextvars.ContextVar("bridge_executing_job", default=None)
last_call_id_box = contextvars.ContextVar("bridge_last_call_id_box", default=None)
logger = logging.getLogger(__name__)


def _compact_call_result(tool, raw) -> types.CallToolResult:
    """Re-encode dict TextContent as compact JSON while preserving output validation and non-dict blocks."""
    converted = tool.fn_metadata.convert_result(raw)
    if isinstance(converted, types.CallToolResult):
        return converted
    blocks, data = converted if isinstance(converted, tuple) else (converted, None)
    if (
        isinstance(raw, dict)
        and isinstance(blocks, list)
        and len(blocks) == 1
        and isinstance(blocks[0], types.TextContent)
    ):
        compact_text = json.dumps(
            data if data is not None else raw,
            ensure_ascii=False,
            separators=(",", ":"),
            default=str,
        )
        blocks = [types.TextContent(type="text", text=compact_text)]
    return types.CallToolResult(content=blocks, structuredContent=data)


class ApprovalWorkerMixin:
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
            await asyncio.sleep(0.12)

    async def execute(self, cid, name, args, scope, revision, signature=(), approval_id=None, session=None):
        token = path_bindings.set({})
        try:
            return await self._execute_bound(cid, name, args, scope, revision, signature, approval_id, session)
        finally:
            path_bindings.reset(token)

    def _start_execution_sync(self, cid, name, args, scope, revision, session=None, tool=None, approval_id=None):
        current = self.resolver.resolve(cid, name, args)
        if current != scope:
            raise PermissionError("Operation target changed.")
        with self.store.tx() as db:
            rev, policy = self.store.policy(db, cid, scope.project)
            if rev != revision or scope.mode(policy) == "deny":
                raise PermissionError("Project permissions changed.")
            cur_sess = session
            if session is not None:
                cur_sess = self.store.resolve_chat_session(db, cid, session["token"])
                if (
                    not cur_sess
                    or cur_sess["revision"] != session["revision"]
                    or self.effective_mode(scope.mode(policy), scope, cur_sess["mode"])[0] == "deny"
                ):
                    raise PermissionError("当前会话权限已变更，已中止本次操作。")
            if interrupted := self.owner_interruption(
                db, cid, tool, scope, cur_sess, deferred=approval_id is not None
            ):
                return None, interrupted, cur_sess
            call_id = self.store.start_tool_call(db, self.instance, scope.project, name)
            return call_id, None, cur_sess

    async def _execute_bound(self, cid, name, args, scope, revision, signature, approval_id, session=None):
        tool = self.mcp._tool_manager.get_tool(name)
        call_id, interrupted, cur_sess = await asyncio.to_thread(
            self._start_execution_sync, cid, name, args, scope, revision, session, tool, approval_id
        )
        if interrupted is not None:
            return interrupted
        if (box := last_call_id_box.get()) is not None:
            box[0] = call_id

        token = executing_job.set((call_id, approval_id, cid))
        status = "failed"
        try:
            result = await self._invoke_tool(tool, cid, name, args, scope, revision, signature, session=cur_sess)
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
                    raw["active_handoffs"] = 1
                    raw["handoff_hint"] = {
                        **hint,
                        "note": "仅当用户明确要求续接历史任务时调用 project_handoff(action='read', project=...)。",
                    }
                else:
                    raw["active_handoffs"] = 0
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

    def _maybe_attach_instructions(self, cid, name, scope, raw, session, *, is_inline=True):
        ledger = getattr(self, "instruction_ledger", None)
        if ledger is None or not is_inline or not isinstance(raw, dict) or name not in INSTRUCTION_ELIGIBLE_TOOLS:
            return None
        if name == "file_access_scope" and raw.get("status") == "project_required":
            return None
        spec = (self.projects.config.get("projects") or {}).get(scope.project)
        if not spec:
            return None
        with self.store.read_tx() as db:
            _, policy = self.store.policy(db, cid, scope.project)
        if policy.get("read") != "allow":
            return None
        raw_co = raw.get("checkout") or (raw.get("repo_path") if name == "git_read" else None) or spec["root"]
        try:
            checkout = Path(raw_co)
            if not checkout.is_dir():
                checkout = Path(spec["root"])
            bundle = self.projects.collect_instruction_bundle(
                checkout,
                spec,
                max_chars_per_file=MAX_CHARS_PER_FILE,
                max_total_chars=MAX_TOTAL_CHARS,
            )
        except Exception:
            logger.exception("Could not collect instruction bundle for %s", scope.project)
            return None
        if not bundle["items"]:
            return None
        session_token = session.get("token") if isinstance(session, dict) else None
        is_scope_call = name == "file_access_scope"
        if is_scope_call:
            already_delivered = ledger.claim_scope(
                cid,
                session_token,
                scope.project,
                checkout,
                bundle["content_hash"],
                truncated=False,
            )
            if already_delivered and "instruction_contents" in raw:
                raw.pop("instruction_contents", None)
                raw["instructions_already_delivered"] = True
            return None
        any_truncated = any(bool(item.get("truncated")) for item in bundle["items"])
        claim = ledger.try_claim(
            cid,
            session_token,
            scope.project,
            checkout,
            bundle["content_hash"],
            is_scope_call=False,
            truncated=any_truncated,
        )
        if claim is not None:
            raw["project_instructions"] = bundle["items"]
        return claim

    async def _invoke_tool(self, tool, cid, name, args, scope, revision, signature, session=None):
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
            with self.store.read_tx() as db:
                if self.store.policy(db, cid, scope.project)[0] != revision:
                    raise PermissionError("Permission changed during execution.")
                if session is not None:
                    cur_sess = self.store.resolve_chat_session(db, cid, session["token"])
                    if not cur_sess or cur_sess["revision"] != session["revision"]:
                        raise PermissionError("当前会话权限已变更，已中止写入。")

        context = active_call.set((cid, scope, revision))
        sess_ctx = current_session.set(session)
        plugin_tool = self.plugins.tools.get(name)
        publishes = name in {"apply_patch", "write_file"} or (
            plugin_tool and plugin_tool.protects_publish
        )
        publish_token = before_publish.set(validate_publish if publishes else None)
        ledger = getattr(self, "instruction_ledger", None)
        scope_inflight_key = None
        if name == "file_access_scope" and ledger is not None and scope.project:
            session_token = session.get("token") if isinstance(session, dict) else None
            scope_inflight_key = ledger.begin_scope_call(cid, session_token, scope.project)
        try:
            try:
                raw = await tool.run(args)
            finally:
                before_publish.reset(publish_token)
                current_session.reset(sess_ctx)
                active_call.reset(context)
            if name == "file_access_scope":
                await asyncio.to_thread(self._enrich_file_access_scope_sync, cid, raw)
            if name == "run_task":
                await asyncio.to_thread(self.remember_handle, raw["job_id"], "task", cid, scope)
            if plugin_tool and plugin_tool.on_result:
                sess_ctx2 = current_session.set(session)
                try:
                    await asyncio.to_thread(plugin_tool.on_result, self, cid, name, scope, raw)
                finally:
                    current_session.reset(sess_ctx2)
            if self.file_cards is not None and isinstance(raw, dict):
                active_sess = session if session is not None else current_session.get()
                await asyncio.to_thread(self.file_cards.publish, name, raw, active_sess)
            is_inline = executing_job.get()[1] is None
            inst_claim = await asyncio.to_thread(
                self._maybe_attach_instructions, cid, name, scope, raw, session, is_inline=is_inline
            )
        finally:
            if scope_inflight_key is not None and ledger is not None:
                ledger.end_scope_call(scope_inflight_key)
        try:
            result = _compact_call_result(tool, raw)
            if is_inline:
                notes = await asyncio.to_thread(
                    self.store.claim_pending_notes,
                    self._session_cid(cid, session),
                    name,
                    session["token"] if session else None,
                )
                return self.attach_notes(result, notes, raw)
            return result
        except Exception:
            if inst_claim is not None and getattr(self, "instruction_ledger", None) is not None:
                self.instruction_ledger.rollback(inst_claim)
            raise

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
                if original.structuredContent and original.structuredContent.get("interrupted_by_owner"):
                    reply["interrupted_by_owner"] = True
                receipt = types.TextContent(
                    type="text",
                    text=json.dumps(reply, ensure_ascii=False, separators=(",", ":")),
                )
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
                expected_impact = row["impact"]
                sess_snap = None
                decision = None
                if isinstance(snapshot, dict):
                    decision = snapshot.get("decision")
                    if decision in ("allow_all", "allow_similar") or snapshot.get("escalated") == "concurrent_mutation":
                        expected_mode = "allow"
                    expected_impact = snapshot.get("base_impact", row["impact"])
                    expected_permissions = tuple(snapshot["permissions"])
                    expected_signature = snapshot["signature"]
                    sess_snap = snapshot.get("session")
                else:
                    expected_permissions = scope.permissions
                    expected_signature = snapshot
                cur_sess = None
                session_ok = True
                if isinstance(sess_snap, dict):
                    cur_sess = self.store.resolve_chat_session(db, cid, sess_snap.get("token"))
                    session_ok = bool(cur_sess and cur_sess["revision"] == sess_snap.get("revision"))
                proj_mode = scope.mode(policy)
                eff_mode, _ = self.effective_mode(
                    proj_mode, scope, cur_sess["mode"] if cur_sess else None
                )
                mode_ok = (
                    (proj_mode == "allow" and eff_mode != "deny")
                    if decision in ("allow_all", "allow_similar")
                    else (eff_mode == expected_mode)
                )
                if (
                    scope.project != row["project"]
                    or scope.permissions != expected_permissions
                    or not session_ok
                    or not mode_ok
                    or rev != latest["revision"]
                    or scope.targets != json.loads(row["targets"])
                    or signature != expected_signature
                    or scope.impact != expected_impact
                ):
                    self.store.finish(db, row, "stale", "目标或权限已变化，须重新请求。")
                    return
                db.execute("UPDATE approvals SET status='running' WHERE id=?", (aid,))
            self.identity(cid)
            lease, _ = await self.concurrency.acquire(cid, name, scope, "allow", cur_sess, force=True)
            try:
                result = await self.execute(cid, name, args, scope, rev, signature, aid, session=cur_sess)
            finally:
                self.concurrency.release(lease)
        except Exception as exc:
            with self.store.tx() as db:
                state = db.execute("SELECT status FROM approvals WHERE id=?", (aid,)).fetchone()[0]
                if state in ("running", "approved"):
                    self.store.finish(
                        db,
                        row,
                        "failed" if state == "running" else "stale",
                        self._redact_log(str(exc)[:800]),
                    )
            return
        state, log = self.describe(result)
        with self.store.tx() as db:
            status = state if state in ("failed", "interrupted") else "succeeded"
            self.store.finish(
                db,
                row,
                status,
                scope.summary() + " · " + state,
                result.model_dump_json(),
                self._redact_log(log),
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
