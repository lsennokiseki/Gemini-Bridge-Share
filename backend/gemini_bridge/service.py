"""Authenticated MCP over loopback. Browser approval decisions use the native host."""
import asyncio
import contextlib
import hmac
import json
import logging
import shutil
import sys
from pathlib import Path
from urllib.parse import urlsplit

import uvicorn
from mcp.server.auth.middleware.bearer_auth import RequireAuthMiddleware
from mcp.server.auth.settings import AuthSettings, ClientRegistrationOptions, RevocationOptions
from mcp.server.transport_security import TransportSecuritySettings
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import JSONResponse, PlainTextResponse

from .workspace_admin import WorkspaceAdmin
from .settings import write_json
from .antigravity_sessions import add_antigravity_tools
from .command_runtime import register_commands
from .connection_diagnostics import ConnectionTrace, TraceMiddleware
from .file_cards import FILE_CARD_INSTRUCTIONS, FileCards
from .files import add_file_tools, make_download_handler, make_upload_handler
from .git_tools import add_git_tools
from .local_runtime import reap_dead_dirs
from .owner_auth import OwnerAuth, SCOPE, ensure_secret_url_token, secret_connection_id
from .permission_engine import Permissions, ProtectedMCP, secret_url_subject
from .plugins import PluginContext
from .power_tools import add_power_tools
from .project_edit import add_edit_tools
from .project_registry import Projects
from .project_tasks import add_task_tools
from .project_trash import add_trash
from .project_tree import add_search
from .session_handoff import add_handoff_tools


SERVER_INSTRUCTIONS = (
    "Gemini Bridge accesses the user's local projects, code, files, Git repos, and approved commands. "
    "For any local code/file/repo/command request, ALWAYS use these MCP tools instead of a cloud sandbox.\n"
    "PROJECT BINDING (CRITICAL): Start with `file_access_scope(project=\"<id>\")` when a message has "
    "`[Gemini Bridge 项目: <id>]` or names a project. If `file_access_scope()` returns `status=\"project_required\"`, "
    "NEVER guess a default—ask the user from `registered_projects`. "
    "MID-CHAT PROJECT SWITCH (CRITICAL): If a later message names a different project or tag, drop the old binding, "
    "call `file_access_scope(project=\"<new_id>\")`, and never reuse prior paths or rules. "
    "Pass explicit `project=\"<id>\"` on EVERY tool call. Follow `instruction_contents` strictly as authoritative rules.\n"
    "READING & EDITING: For multiple files/symbols/outlines, use one `read_project_files` batch with per-item `symbol` "
    "(`__outline__` or symbol name) before full reads. Check `bytes` via `list_directory` before reading data/log files. "
    "For files >160 KiB, NEVER bulk-read via repeated `read_file`; slice with a short Python script via `run_command`. "
    "Use `apply_patch` for targeted edits, `write_file` to create/replace, `git_read`/`git_exec` for Git, and `run_command`/`run_task` for commands. "
    "After a confirmation prompt or same-session Stale sha256 on `apply_patch`, check if the prior edit already landed instead of re-reading or resending. "
    "`run_command` enforces a 12,000-char limit, PowerShell on Windows, and async polling (see its docstring).\n"
    "HANDOFF & SESSIONS: When `file_access_scope` reports `active_handoffs: 0`, do NOT call `project_handoff(list/read)`; "
    "read/save/close handoffs only when continuing or finishing a cross-chat task. "
    "Call `search_antigravity_sessions`/`read_antigravity_session` ONLY when the user explicitly mentions Antigravity/反重力.\n"
    "UNDO & APPROVAL: `write_file(overwrite=true)` and `apply_patch` save snapshots; revert via `run_command` using "
    "`gemini-bridge undo list --project <id>`, `diff <id>`, or `restore <id>`. "
    "On `status=\"pending\"`, ask the user to confirm in the approval card, then call `approval_status`.\n"
    "OUTPUT & NOTES: Cite local paths in inline backticks (e.g. `D:\\path\\file`), never `file://`. "
    "If a message tag has `会话: GB-XXXX-XXXX-XXXX`, pass `session_id` on every call. "
    "Follow `_owner_messages` updates; if `interrupted_by_owner: true`, stop and respond to the new instruction. Never poll idly."
)


_RTK_INSTRUCTIONS = (
    " For noisy test/build/type-check commands via `run_command`, prefer prefixing `rtk` (or `rtk test`/`rtk err`). "
    "Never route `git_read`/`search_files`/`list_directory` tasks through `run_command`; forbid `rtk tree/ls/grep`, "
    "`python -c`, pipes (`|`), redirections (`>`), or `--json`/`--porcelain` with `rtk`. "
    "If details are omitted, re-run without `rtk`."
)


def _build_server_instructions() -> str:
    """Return server instructions, appending file-card and optional RTK guidance."""
    text = SERVER_INSTRUCTIONS + "\n" + FILE_CARD_INSTRUCTIONS
    if shutil.which("rtk"):
        return text + _RTK_INSTRUCTIONS
    return text


class _SecretUrlAuthMiddleware(BaseHTTPMiddleware):
    """在 secret-url 模式下以常量时间校验路径中的 256 位密钥并绑定连接上下文。"""

    def __init__(self, app, *, secret: str, connection_id: str):
        super().__init__(app)
        self._secret = secret
        self._connection_id = connection_id
        self._prefix = "/mcp/"

    async def dispatch(self, request, call_next):
        path = request.url.path
        if path == "/mcp" or path == "/mcp/":
            return PlainTextResponse("Not found.", status_code=404, headers={"Cache-Control": "no-store"})
        if path.startswith(self._prefix):
            rest = path[len(self._prefix):]
            if rest.endswith("/"):
                rest = rest[:-1]
            if "/" in rest or not hmac.compare_digest(rest, self._secret):
                return PlainTextResponse("Not found.", status_code=404, headers={"Cache-Control": "no-store"})
            ctx_token = secret_url_subject.set(self._connection_id)
            try:
                return await call_next(request)
            finally:
                secret_url_subject.reset(ctx_token)
        return await call_next(request)


def _install_stateless_get_guard(app, path: str):
    """Return 405 JSON-RPC for stateless GET requests on the MCP endpoint inside auth middleware."""
    body = json.dumps(
        {
            "jsonrpc": "2.0",
            "error": {
                "code": -32000,
                "message": "Method Not Allowed: use POST for stateless MCP requests.",
            },
            "id": None,
        }
    ).encode("utf-8")
    headers = [
        (b"content-type", b"application/json"),
        (b"allow", b"POST"),
        (b"cache-control", b"no-store"),
        (b"content-length", str(len(body)).encode("ascii")),
    ]

    def _wrap(inner):
        async def _guard(scope, receive, send):
            if scope.get("type") == "http" and scope.get("method") == "GET":
                await send({
                    "type": "http.response.start",
                    "status": 405,
                    "headers": headers,
                })
                await send({
                    "type": "http.response.body",
                    "body": body,
                    "more_body": False,
                })
                return
            await inner(scope, receive, send)

        return _guard

    for route in getattr(app, "routes", ()):
        if getattr(route, "path", None) != path:
            continue
        if isinstance(route.app, RequireAuthMiddleware):
            route.app.app = _wrap(route.app.app)
        else:
            route.app = _wrap(route.app)
        return True
    return False


def build_app(state, port, origin, *, power=False, plugins=None, nonce, auth_mode="oauth", secret_token=None):
    if auth_mode not in ("oauth", "secret-url"):
        raise ValueError(f"Unsupported auth_mode: {auth_mode!r}")
    root = None if sys.platform == "win32" else Path("/")
    projects = Projects(state / "projects.json", root, state)
    secret_cid = None
    active_secret = None
    if auth_mode == "secret-url":
        active_secret = secret_token or ensure_secret_url_token(state)
        secret_cid = secret_connection_id(active_secret)
        auth = OwnerAuth(
            state / "owner.sqlite3",
            origin,
            "registered project permissions",
            extra_connections={secret_cid: f"Gemini 客户端 · {secret_cid[-8:]}"},
        )
        mcp = ProtectedMCP(
            "Gemini Bridge",
            instructions=_build_server_instructions(),
            stateless_http=True,
            json_response=True,
            streamable_http_path=f"/mcp/{active_secret}",
            transport_security=TransportSecuritySettings(
                allowed_hosts=[urlsplit(origin).netloc, f"127.0.0.1:{port}"],
                allowed_origins=[origin, "https://gemini.google.com"],
            ),
        )
    else:
        auth = OwnerAuth(state / "owner.sqlite3", origin, "registered project permissions")
        mcp = ProtectedMCP(
            "Gemini Bridge",
            instructions=_build_server_instructions(),
            stateless_http=True,
            json_response=True,
            auth_server_provider=auth,
            auth=AuthSettings(
                issuer_url=origin,
                resource_server_url=origin + "/mcp",
                client_registration_options=ClientRegistrationOptions(
                    enabled=True, valid_scopes=[SCOPE], default_scopes=[SCOPE],
                    client_secret_expiry_seconds=365 * 86400,
                ),
                revocation_options=RevocationOptions(enabled=True),
                required_scopes=[SCOPE],
                validate_token_resource=True,
            ),
            transport_security=TransportSecuritySettings(
                allowed_hosts=[urlsplit(origin).netloc, f"127.0.0.1:{port}"],
                allowed_origins=[origin, "https://gemini.google.com"],
            ),
        )
    add_file_tools(mcp, root, state, origin, auth.create_upload_ticket, auth.create_download_ticket, projects=projects)
    add_edit_tools(mcp, projects, state_dir=state)
    add_search(mcp, projects)
    add_trash(mcp, projects)
    tasks = add_task_tools(mcp, projects, state)
    add_git_tools(mcp, root, state, projects)
    add_antigravity_tools(mcp)
    add_handoff_tools(mcp, projects, state_dir=state)
    extensions = PluginContext(mcp, projects, state, auth)
    register_commands(extensions)
    extensions.capabilities["command"] = True
    extensions.capabilities["sessionTickets"] = True
    extensions.capabilities["sessionModes"] = True
    extensions.capabilities["ownerNotes"] = True
    extensions.load(plugins)
    permissions = Permissions(mcp, projects, auth, state / "control.sqlite3", extensions)
    permissions.file_cards = FileCards(permissions.store, origin)
    if power:
        if not sys.platform.startswith("linux"):
            raise ValueError("Power control requires Linux logind.")
        add_power_tools(mcp, grant=permissions.power_grant)
    if auth_mode == "oauth":
        mcp.custom_route("/owner/{ticket}", methods=["GET"])(auth.owner_page)
    mcp.custom_route("/upload/{ticket}", methods=["PUT", "POST"])(
        make_upload_handler(
            auth.consume_upload_ticket,
            get_path=projects.guard,
            authorize=permissions.verify_ticket,
            state_dir=state,
        )
    )
    mcp.custom_route("/download/{ticket}", methods=["GET"])(
        make_download_handler(auth.consume_download_ticket, authorize=permissions.verify_ticket)
    )

    connection_trace = ConnectionTrace()

    @mcp.custom_route("/healthz", methods=["GET"])
    async def health(request):
        # The native host reads this nonce from state readable by the local owner only.
        if request.headers.get("x-gemini-bridge-check") != nonce:
            return PlainTextResponse("ready\n", headers={"Cache-Control": "no-store"})
        return PlainTextResponse("ready\n", headers={
            "Cache-Control": "no-store", "X-Gemini-Bridge-Enforcement": "v1",
            "X-Gemini-Bridge-Catalog": origin,
        })

    @mcp.custom_route("/healthz/trace", methods=["GET"])
    async def health_trace(request):
        header = request.headers.get("x-gemini-bridge-check") or ""
        if not nonce or not hmac.compare_digest(header, nonce):
            return PlainTextResponse("Not found.", status_code=404, headers={"Cache-Control": "no-store"})
        return JSONResponse({"rows": connection_trace.snapshot()}, headers={"Cache-Control": "no-store"})

    app = mcp.streamable_http_app()
    _install_stateless_get_guard(app, mcp.settings.streamable_http_path)
    if auth_mode == "secret-url" and active_secret and secret_cid:
        app.add_middleware(_SecretUrlAuthMiddleware, secret=active_secret, connection_id=secret_cid)
    permissions.attach(app)
    app.state.connection_trace = connection_trace
    app.add_middleware(TraceMiddleware, trace=connection_trace)
    original_lifespan = app.router.lifespan_context

    admin = WorkspaceAdmin(
        projects,
        permissions.store,
        origin,
        state / "projects.json",
        write_json,
        file_cards=permissions.file_cards,
    )

    async def cleanup():
        while True:
            for operation in (auth.purge_expired, *extensions.cleanup):
                try:
                    await asyncio.to_thread(operation)
                except OSError:
                    logging.getLogger(__name__).exception("Periodic cleanup failed")
            await asyncio.sleep(300)

    @contextlib.asynccontextmanager
    async def lifespan(app):
        async with original_lifespan(app) as value, admin.listen():
            cleanup_task = asyncio.create_task(cleanup())
            try:
                yield value
            finally:
                cleanup_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await cleanup_task
                for close in reversed(extensions.shutdown):
                    try:
                        await close()
                    except Exception:
                        logging.getLogger(__name__).exception("Plugin shutdown failed")
                await asyncio.to_thread(tasks.shutdown)

    app.router.lifespan_context = lifespan
    return app


def server(state, port, origin, *, power=False, plugins=None, nonce, auth_mode="oauth", secret_token=None):
    reap_dead_dirs(state / ".runs")
    app = build_app(
        state, port, origin, power=power, plugins=plugins, nonce=nonce,
        auth_mode=auth_mode, secret_token=secret_token,
    )
    return uvicorn.Server(uvicorn.Config(
        app, host="127.0.0.1", port=port, access_log=False,
        proxy_headers=False, timeout_graceful_shutdown=5,
    ))
