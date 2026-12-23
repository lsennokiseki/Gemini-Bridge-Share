"""MCP authorization and single-use execution. Owner decisions are local Native Messaging only."""

import asyncio
import contextvars
import json
import threading
import time
from datetime import datetime
from pathlib import Path

import anyio

from mcp import types
from mcp.server.auth.middleware.auth_context import get_access_token
from mcp.server.fastmcp import FastMCP

from .approval_worker import (
    ApprovalWorkerMixin,
    _compact_call_result,
    active_call,
    current_session,
    executing_job,
    last_call_id_box,
)
from .control_store import Store
from .instruction_delivery import InstructionDeliveryLedger
from .mcp_trace import (
    _TRACE_MAX_BYTES,
    _compact_trace_value,
    _summarize_trace_result,
    _write_mcp_trace,
)
from .permission_scope import Resolver, Scope, file_stamp, preview
from .project_edit import (
    make_patch_session_key,
    reset_patch_session_key,
    set_patch_session_key,
    try_idempotent_replay_for_ask,
)
from .secret_redactor import redact_text
from .session_concurrency import SessionConcurrencyGuard
from .usage_metrics import measure_args_payload, measure_result_payload

secret_url_subject = contextvars.ContextVar("bridge_secret_url_subject", default=None)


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
        messages_schema = {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "from": {"type": "string"},
                },
            },
        }
        interrupted = {
            "type": "object",
            "required": ["interrupted_by_owner", "_owner_messages"],
            "properties": {
                "interrupted_by_owner": {"const": True},
                "_owner_messages": messages_schema,
            },
        }
        for tool in tools:
            props = dict(tool.inputSchema.get("properties", {}))
            props["session_id"] = {
                "type": "string",
                "description": "Session ticket (GB-XXXX-XXXX-XXXX).",
            }
            tool.inputSchema = {**tool.inputSchema, "properties": props}
            if tool.outputSchema:
                original = dict(tool.outputSchema)
                definitions = original.pop("$defs", None)
                original["properties"] = {**original.get("properties", {}), "_owner_messages": messages_schema}
                variants = [original, interrupted]
                if tool.name not in ("approval_status", "cancel_approval"):
                    variants.append(receipt)
                tool.outputSchema = {"type": "object", "anyOf": variants}
                if definitions is not None:
                    tool.outputSchema["$defs"] = definitions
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


class Permissions(ApprovalWorkerMixin):
    def __init__(self, mcp, projects, auth, path, plugins):
        self.mcp, self.projects, self.auth = mcp, projects, auth
        self.instance = auth.issuer
        self.store = Store(path, note_instance=self.instance)
        self.plugins = plugins
        self.file_cards = None
        self.instruction_ledger = InstructionDeliveryLedger()
        self.concurrency = SessionConcurrencyGuard()
        self.resolver = Resolver(projects, self.store, plugins.tools)
        auth.ticket_binding = self.ticket_binding
        mcp.permissions = self
        self.local_jobs = {}
        self.background_jobs = set()
        self._links_lock = threading.Lock()
        self.links = None
        self.sync_links()
        self.store.register_catalog(
            self.instance,
            dict(projects.config, plugins=plugins.metadata, capabilities=plugins.capabilities),
            self.links,
        )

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

    @staticmethod
    def effective_mode(project_mode, scope, session_mode):
        if project_mode == "deny":
            return "deny", None
        if not session_mode or session_mode == "inherit":
            return project_mode, None
        if session_mode == "disabled":
            return "deny", "当前会话已暂停本机工具调用，已拦截操作。"
        is_read_only = scope.permissions == ("read",)
        if session_mode == "readonly":
            if is_read_only:
                return project_mode, None
            return "deny", "当前会话已设为仅只读模式，已拦截写/命令操作。"
        if session_mode == "ask":
            if not is_read_only and project_mode == "allow":
                return "ask", None
            return project_mode, None
        return project_mode, None

    @staticmethod
    def _session_cid(cid, session):
        return session["cid"] if session else cid

    @staticmethod
    def attach_notes(result, notes, raw=None):
        if not notes:
            return result
        extra = {"_owner_messages": notes}
        if isinstance(result, dict):
            return {**result, **extra}
        if isinstance(raw, dict):
            data = dict(raw if result.structuredContent is None else result.structuredContent)
            data.update(extra)
            result.structuredContent = data
            result.content = [
                types.TextContent(type="text", text=json.dumps(data, ensure_ascii=False, separators=(",", ":")))
            ]
        else:
            if result.structuredContent is not None:
                result.structuredContent.update(extra)
            result.content.append(
                types.TextContent(type="text", text=json.dumps(extra, ensure_ascii=False, separators=(",", ":")))
            )
        return result

    def owner_interruption(self, db, cid, tool, scope, session, *, deferred=False):
        if scope.permissions == ("read",):
            return None
        if "write" not in scope.permissions and tool and tool.annotations and tool.annotations.readOnlyHint:
            return None
        now = time.time()
        note_cid = self._session_cid(cid, session)
        sess_token = session["token"] if session else None
        if not self.store.pending_steer(db, note_cid, now, sess_token):
            return None
        data = {"interrupted_by_owner": True}
        if not deferred:
            data["_owner_messages"] = self.store.claim_notes(
                db, note_cid, tool.name if tool else "", now, sess_token
            )
        return types.CallToolResult(
            structuredContent=data,
            content=[types.TextContent(type="text", text=json.dumps(data, ensure_ascii=False, separators=(",", ":")))],
        )

    async def call(self, cid, name, arguments):
        await asyncio.to_thread(self.identity, cid)
        arguments = dict(arguments or {})
        session_id = arguments.pop("session_id", None)
        session = await asyncio.to_thread(self.store.check_chat_ticket, cid, session_id)
        sess_ctx = current_session.set(session)
        try:
            with self.projects.snapshot():
                try:
                    return await self._snapshot_call(
                        cid, name, arguments, session=session, raw_session_id=session_id
                    )
                except Exception as exc:
                    notes = await asyncio.to_thread(
                        self.store.claim_pending_notes,
                        self._session_cid(cid, session),
                        name,
                        session["token"] if session else None,
                    )
                    if not notes:
                        raise
                    err_result = types.CallToolResult(
                        isError=True,
                        content=[types.TextContent(type="text", text=str(exc))],
                    )
                    return self.attach_notes(err_result, notes)
        finally:
            current_session.reset(sess_ctx)

    def _authorize_call_sync(self, cid, name, a, trace, session=None):
        if self.store.is_paused():
            trace["status"] = "denied"
            trace["mode"] = "paused"
            trace["error"] = "PermissionError: Gemini Bridge is paused by the user. Stop calling local tools until resumed."
            with self.store.tx() as db:
                self.store.event(
                    db, None, cid, a.get("project"), name, "denied",
                    f"已暂停拦截 · {name}", "用户已在 Gemini Bridge 控制栏开启暂停。",
                )
            raise PermissionError(
                "Gemini Bridge is paused by the user. Stop calling local tools until resumed."
            )
        try:
            scope = self.resolver.resolve(cid, name, a)
        except (OSError, ValueError) as exc:
            err_text = self._redact_log(f"{type(exc).__name__}: {exc}")
            trace["status"] = "denied"
            trace["error"] = err_text
            with self.store.tx() as db:
                self.store.event(
                    db, None, cid, a.get("project"), name, "denied",
                    "操作的范围或参数未通过检查。", self._redact_log(str(exc)[:800]),
                )
            raise
        trace["project"] = scope.project
        with self.store.tx() as db:
            if self._maybe_inherit_initial_policies(db, cid):
                trace["inherited_policies"] = True
            revision, policy = self.store.policy(db, cid, scope.project)
            cur_sess = (
                self.store.resolve_chat_session(db, cid, session["token"])
                if session
                else None
            )
            project_mode = scope.mode(policy)
            mode, session_deny_reason = self.effective_mode(
                project_mode, scope, cur_sess["mode"] if cur_sess else None
            )
            trace["mode"] = mode
            if cur_sess:
                trace["session_mode"] = cur_sess["mode"]
            if mode == "deny":
                self.store.event(
                    db, None, cid, scope.project, name, "denied", session_deny_reason or scope.summary()
                )
        if mode == "deny":
            err_msg = session_deny_reason or "Connection lacks permission for this project action."
            trace["status"] = "denied"
            trace["error"] = f"PermissionError: {err_msg}"
            raise PermissionError(err_msg)
        return scope, revision, mode, cur_sess

    def _enqueue_ask_sync(self, cid, name, a, scope, revision, signature, diff, session=None, tool=None):
        with self.store.tx() as db:
            if self.store.policy(db, cid, scope.project)[0] != revision:
                raise PermissionError("Policy changed. Submit a fresh request.")
            if session:
                fresh_sess = self.store.resolve_chat_session(db, cid, session["token"])
                if not fresh_sess or fresh_sess["revision"] != session["revision"]:
                    raise PermissionError("当前会话模式已变更，请重新发起请求。")
            if interrupted := self.owner_interruption(db, cid, tool, scope, session):
                return None, interrupted, []
            snap_payload = {"signature": signature, "permissions": scope.permissions}
            if session:
                snap_payload["session"] = {
                    "token": session["token"],
                    "revision": session["revision"],
                }
            aid = self.store.enqueue(
                db, self.instance, cid, scope.project, name,
                scope.targets, scope.impact, diff, a, snap_payload, revision,
            )
            notes = self.store.claim_notes(
                db, self._session_cid(cid, session), name, time.time(),
                session["token"] if session else None,
            )
            return aid, None, notes

    def _redact_log(self, text):
        if not isinstance(text, str):
            return text
        return redact_text(text, state_dir=Path(self.store.path).parent, mode="log")

    def _record_call_event_sync(self, cid, project, name, status, summary, log=None):
        with self.store.tx() as db:
            self.store.event(db, None, cid, project, name, status, summary, log)

    async def _snapshot_call(self, cid, name, arguments, *, session=None, raw_session_id=None):
        t0 = time.monotonic()
        req_chars = 0
        req_tok = 0
        final_result = None
        call_id_box = [None]
        box_tok = last_call_id_box.set(call_id_box)
        patch_sess_key = make_patch_session_key(cid, session)
        patch_key_tok = set_patch_session_key(patch_sess_key)
        trace = {
            "ts": datetime.now().astimezone().isoformat(timespec="seconds"),
            "cid": cid,
            "tool": name,
            "project": None,
            "mode": None,
            "status": "started",
            "args": _compact_trace_value(arguments if isinstance(arguments, dict) else {}),
        }
        if session:
            trace["session_id"] = session["token"]
        if raw_session_id is not None:
            trace["session_ticket_matched"] = bool(session)
        try:
            tool = self.mcp._tool_manager.get_tool(name)
            if not tool:
                raise ValueError("Unknown tool.")
            metadata = tool.fn_metadata
            a = metadata.arg_model.model_validate(metadata.pre_parse_json(arguments)).model_dump(
                mode="json", by_alias=True
            )
            req_chars, req_tok = measure_args_payload(a)
            trace["request_chars"] = req_chars
            trace["args"] = _compact_trace_value(a)
            trace["project"] = a.get("project")
            sess_cid = self._session_cid(cid, session)
            sess_tok = session["token"] if session else None
            if name == "approval_status":
                res = await asyncio.to_thread(self.status, cid, a["id"])
                notes = await asyncio.to_thread(self.store.claim_pending_notes, sess_cid, name, sess_tok)
                res = self.attach_notes(res, notes)
                trace["status"] = "succeeded"
                trace["result_summary"] = _summarize_trace_result(res)
                final_result = res
                return res
            if name == "cancel_approval":
                row = await asyncio.to_thread(self.store.decide, a["id"], "cancel", cid)
                res = {"id": row["id"], "status": row["status"]}
                notes = await asyncio.to_thread(self.store.claim_pending_notes, sess_cid, name, sess_tok)
                res = self.attach_notes(res, notes)
                trace["status"] = "succeeded"
                trace["result_summary"] = res
                final_result = res
                return res
            scope, revision, mode, cur_sess = await asyncio.to_thread(
                self._authorize_call_sync, cid, name, a, trace, session
            )
            if mode == "ask":
                if name == "apply_patch":
                    replay = await asyncio.to_thread(
                        try_idempotent_replay_for_ask,
                        scope.targets[0],
                        a["expected_sha256"],
                        a["edits"],
                        patch_sess_key,
                    )
                    if replay is not None:
                        await asyncio.to_thread(
                            self._record_call_event_sync,
                            cid,
                            scope.project,
                            name,
                            "succeeded",
                            scope.summary() + " · already_applied",
                        )
                        result = _compact_call_result(tool, replay)
                        notes = await asyncio.to_thread(
                            self.store.claim_pending_notes, sess_cid, name, sess_tok
                        )
                        result = self.attach_notes(result, notes, replay)
                        trace["status"] = "succeeded"
                        trace["result_summary"] = _summarize_trace_result(result)
                        final_result = result
                        return result
                if len(json.dumps(a)) > 4 * 1024 * 1024:
                    raise ValueError("Operation is too large for the approval queue; use a transfer link.")
                signature, diff = await asyncio.to_thread(preview, name, a, scope)
                aid, interrupted, notes = await asyncio.to_thread(
                    self._enqueue_ask_sync, cid, name, a, scope, revision, signature, diff, cur_sess, tool
                )
                if interrupted is not None:
                    await asyncio.to_thread(
                        self._record_call_event_sync, cid, scope.project, name, "interrupted", scope.summary(),
                    )
                    trace["status"] = "interrupted"
                    trace["result_summary"] = _summarize_trace_result(interrupted)
                    final_result = interrupted
                    return interrupted
                receipt = {"id": aid, "status": "pending", "next": "Call approval_status with this id."}
                if notes:
                    receipt["_owner_messages"] = notes
                trace["status"] = "pending"
                trace["result_summary"] = receipt
                res = types.CallToolResult(
                    content=[
                        types.TextContent(
                            type="text",
                            text=json.dumps(receipt, ensure_ascii=False, separators=(",", ":")),
                        )
                    ],
                    structuredContent=receipt,
                )
                final_result = res
                return res
            lease, waited_ms = await self.concurrency.acquire(cid, name, scope, mode, cur_sess)
            if waited_ms > 0:
                trace["concurrency_wait_ms"] = round(waited_ms)
            try:
                result = await self.execute(cid, name, a, scope, revision, session=cur_sess)
            except Exception as exc:
                trace["status"] = "failed"
                trace["error"] = self._redact_log(f"{type(exc).__name__}: {exc}")
                await asyncio.to_thread(
                    self._record_call_event_sync, cid, scope.project, name, "failed",
                    self._redact_log(str(exc)[:800]),
                )
                raise
            finally:
                self.concurrency.release(lease)
            state, log = self.describe(result)
            await asyncio.to_thread(
                self._record_call_event_sync, cid, scope.project, name, state,
                scope.summary(), self._redact_log(log),
            )
            trace["status"] = state
            trace["result_summary"] = _summarize_trace_result(result)
            final_result = result
            return result
        except Exception as exc:
            if trace["status"] == "started":
                trace["status"] = "failed"
            if "error" not in trace:
                trace["error"] = f"{type(exc).__name__}: {exc}"
            raise
        finally:
            reset_patch_session_key(patch_key_tok)
            last_call_id_box.reset(box_tok)
            resp_chars, resp_tok = measure_result_payload(final_result)
            total_tok = req_tok + resp_tok
            trace["response_chars"] = resp_chars
            trace["est_tokens"] = total_tok
            trace["duration_ms"] = int((time.monotonic() - t0) * 1000)
            with anyio.CancelScope(shield=True):
                if (
                    final_result is not None
                    and trace.get("status") != "denied"
                    and (session or call_id_box[0])
                ):
                    try:
                        await asyncio.to_thread(
                            self.store.record_mcp_usage,
                            self.instance,
                            call_id=call_id_box[0],
                            cid=cid,
                            project=trace.get("project"),
                            action=name,
                            session_token=session["token"] if session else None,
                            chat_path=session["path"] if session else None,
                            request_chars=req_chars,
                            response_chars=resp_chars,
                            est_tokens=total_tok,
                        )
                    except Exception:
                        pass
                await asyncio.to_thread(_write_mcp_trace, self.store.path, trace)

    @staticmethod
    def describe(result):
        data = result.structuredContent or {}
        if data.get("interrupted_by_owner"):
            return "interrupted", None
        # Log task output on explicit status reads. Never persist bearer download URLs in the activity feed.
        state = data.get("state")
        if getattr(result, "isError", False):
            status = "failed"
        elif state in ("running", "pending", "failed", "cancelled", "timed_out", "interrupted"):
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
