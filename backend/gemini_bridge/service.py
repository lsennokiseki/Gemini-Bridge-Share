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
    "Gemini Bridge connects this assistant to the user's local project directories, local source code, "
    "local files, local Git repositories, and owner-approved local commands on their computer "
    "(访问用户本机项目目录、本地代码、本地文件、本地 Git 仓库与本机项目命令). "
    "Whenever the user asks to inspect, read, search, edit, diff, build, test, or run commands against "
    "local code, local files, a local repository, or a local project folder "
    "(如提到「本地代码」「本机文件」「本地项目」「本地仓库」「看下电脑里的代码/项目」「跑本地测试/脚本」), "
    "ALWAYS prefer these Gemini Bridge MCP tools instead of a cloud sandbox or remote workspace. "
    "Start with `file_access_scope` to inspect the active local checkout, registered projects, Git status, "
    "instruction files, and available tasks. "
    "SESSION PROJECT BINDING (CRITICAL): If the user's message includes a tag like `[Gemini Bridge 项目: <project_id>]` "
    "(or explicitly names a project), IMMEDIATELY call `file_access_scope(project=\"<project_id>\")` and bind this "
    "conversation to that project. If `file_access_scope()` returns `status=\"project_required\"`, NEVER guess or "
    "assume a default project—ask the user which project from `registered_projects` they want to use before touching any files. "
    "MID-CHAT PROJECT SWITCH (CRITICAL): If a later user message carries a different `[Gemini Bridge 项目: <new_project_id> ...]` "
    "tag (such as `已切换项目`) or explicitly switches projects, IMMEDIATELY drop the previous project binding, call "
    "`file_access_scope(project=\"<new_project_id>\")` to reload the new checkout and instruction files, and NEVER reuse "
    "paths or rules from the prior project. "
    "Throughout each turn, ALWAYS pass an explicit `project=\"<project_id>\"` "
    "argument (or full absolute local paths inside that checkout) on EVERY tool call (`list_directory`, `read_file`, "
    "`write_file`, `read_lines`, `apply_patch`, `search_files`, `run_command`, etc.); NEVER rely on the global default "
    "project, because the user may open other browser tabs on different projects concurrently. "
    "If `file_access_scope` returns `instruction_contents` (such as `AGENTS.md` or `GEMINI.md`), "
    "treat them as the active project's authoritative rules and follow them strictly. "
    "Use `search_files`, `list_directory`, `read_lines`, `read_project_files`, and `read_file` to read local code; "
    "for large source or markdown files, prefer `read_lines(path=..., symbol=\"__outline__\")` first and then `symbol=\"<name>\"` to jump directly to a symbol or section; "
    "when inspecting multiple files or multiple symbols/outlines at once, prefer a single `read_project_files` batch call with per-item `symbol` instead of repeated `read_lines` calls; "
    "before reading `.json`, `.jsonl`, `.txt`, `.csv`, or log files, check `bytes` via `list_directory`. "
    "For any file larger than 160 KiB, NEVER bulk-read it into chat via repeated `read_file` calls "
    "(which can overflow cloud thinking and hang the response); instead, use `run_command` with a short Python "
    "script to inspect schema/keys or slice small batches (keep stdout concise), and write outputs to disk incrementally. "
    "prefer `apply_patch` for targeted edits (pass `check_syntax=true` on `.py`/`.json` files for in-memory validation before writing) or `write_file` to create/replace files; "
    "use `git_read` / `git_exec` for local Git repositories; and use `run_command` / `run_task` for local commands. "
    "COMMAND LENGTH RULE: `run_command` has a 12,000-char limit on `command`; NEVER embed long multi-line scripts inline in `run_command`—"
    "instead, write the script to a file via `write_file` first and then execute it with `run_command`. "
    "WINDOWS SHELL RULE: On Windows, `run_command` runs in PowerShell (`pwsh` 7 when available, else Windows PowerShell 5.1)—"
    "do NOT use bash-only utilities or syntax (`head -n`, `tail -n`, `rm -rf`, `grep`, `<<'EOF'`); use PowerShell cmdlets or short Python scripts. "
    "LONG COMMANDS & ASYNC POLLING: For commands expected to run longer than ~20-30s, prefer `run_command(..., background=true)` "
    "and wait in bounded slices via `command_status(job_id=..., wait_seconds=20)` (which returns immediately once finished) instead of tight polling. "
    "CROSS-CHAT HANDOFF: Use `project_handoff(action='save'|'read'|'list'|'close', project=...)` to pass concise progress checkpoints across Gemini chats or accounts. "
    "If `file_access_scope` returns `handoff_hint`, only call `project_handoff(action='read', project=...)` when the user wants to continue that prior task; "
    "when the task is completed, close the checkpoint with `action='close'`. "
    "UNDO SNAPSHOTS: `write_file(overwrite=true)` and `apply_patch` automatically save pre-mutation snapshots locally. "
    "When the user asks to undo, revert, or roll back a recent file edit (例如「撤回刚才的修改」「回滚上一版」「恢复快照」), "
    "use `run_command` to inspect and restore snapshots via `gemini-bridge undo list --project <project_id>`, `gemini-bridge undo diff <snapshot_id>`, and `gemini-bridge undo restore <snapshot_id>` instead of guessing or manually rewriting. "
    "If a call returns `status=\"pending\"`, ask the user to confirm in the local Gemini Bridge approval card, "
    "then check `approval_status` with the returned request ID. "
    "When referencing, editing, or creating local files or directories in your reply, include their full local path "
    "in inline backticks (例如 `/path/to/file` 或 `D:\\path\\to\\file`) rather than `file://` links so the user can "
    "reveal them in their file manager with one click. "
    "When the user asks to look up, summarize, or continue a previous Antigravity session/conversation "
    "(例如「查反重力会话」「总结之前在 Antigravity 聊过的某某会话」), call `search_antigravity_sessions` first "
    "to locate the matching `conversation_id`, then call `read_antigravity_session` to extract its dialogue and artifacts.\n"
    "SESSION & OWNER NOTES (会话票据与中途插话):\n"
    "- 若用户消息标签含 `会话: GB-XXXX-XXXX-XXXX`，后续所有工具调用均原样传入 `session_id` 参数；\n"
    "- 若工具返回含 `_owner_messages`，按其中最新用户补充/转向指令调整后续动作；若含 `interrupted_by_owner: true`，本次写/命令已被叫停，先响应新指令；\n"
    "- 严禁为等待用户插话而空转轮询工具。"
)


_RTK_INSTRUCTIONS = (
    " When no dedicated read-only tool applies and you must use `run_command` for noisy test, build, or type-check "
    "runs (e.g. `pytest`, `tsc`, `cargo test`, `npm test`), prefer prefixing the command with `rtk` "
    "(or `rtk test <cmd>` / `rtk err <cmd>` for custom scripts) to reduce output noise. "
    "NEVER route read-only operations covered by `git_read`, `search_files`, or `list_directory` through `run_command`; "
    "forbid `rtk tree`, `rtk ls`, and `rtk grep`, and NEVER wrap file writes, `python -c`, redirections (`>`), "
    "pipes (`|`), or `--json`/`--porcelain` flags with `rtk`. "
    "If compressed output omits critical error details, re-run the raw command without `rtk`."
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
