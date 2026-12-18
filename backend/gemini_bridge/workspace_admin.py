"""Private native-host channel for adding workspace directories while MCP is running."""
import asyncio
from contextlib import asynccontextmanager
import hashlib
import json
import logging
from pathlib import Path
import re
import secrets
import socket

from .path_reveal import RevealError, resolve_target

LIMIT = 8192
NAME = re.compile(r"[a-zA-Z0-9_-]{1,64}")
log = logging.getLogger(__name__)


class WorkspaceError(ValueError):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def workspace_root(value, guard, protected):
    if not isinstance(value, str) or not Path(value).is_absolute() or "\0" in value or len(value) > 4096:
        raise WorkspaceError("invalid_path", "请输入本机已有目录的绝对路径。")
    try:
        root = guard(value)
        suitable = root.is_dir() and root != Path(root.anchor) and not Path.home().is_relative_to(root)
        if suitable and not any(p.is_relative_to(root) for p in protected):
            return root
    except (OSError, ValueError, RuntimeError):
        pass
    raise WorkspaceError("invalid_path", "目录不存在、不可访问或属于受保护的位置。")


def native_add(catalog, request):
    return native_workspace_request(catalog, {k: request[k] for k in ("path", "name", "makeDefault") if k in request})


def native_workspace_request(catalog, message):
    endpoint = catalog.get("workspaceEndpoint")
    if not endpoint:
        raise WorkspaceError("unavailable", "请更新并启动本机助手。")
    message["key"] = endpoint["key"]
    with socket.create_connection(("127.0.0.1", endpoint["port"]), timeout=8) as sock:
        sock.sendall(json.dumps(message, ensure_ascii=False).encode() + b"\n")
        with sock.makefile("rb") as stream:
            try:
                reply = json.loads(stream.readline(LIMIT + 1))
            except (ValueError, UnicodeError):
                raise WorkspaceError("unavailable", "本机助手连接已变化，请刷新后重试。") from None
    if "error" in reply:
        raise WorkspaceError(**reply["error"])
    return reply["data"]


class WorkspaceAdmin:
    def __init__(
        self,
        projects,
        store,
        instance,
        registry,
        write_json,
        *,
        overlay=None,
        on_default=None,
        account_access=None,
        file_cards=None,
    ):
        self.projects = projects
        self.store = store
        self.instance = instance
        self.registry = registry
        self.overlay = overlay
        self.write_json = write_json
        self.on_default = on_default
        self.account_access = account_access
        self.file_cards = file_cards
        self.key = secrets.token_hex(32)
        self.lock = asyncio.Lock()
        self.running = False

    def _update_catalog(self, db, **changes):
        row = db.execute("SELECT data FROM catalogs WHERE instance=?", (self.instance,)).fetchone()
        catalog = json.loads(row[0])
        catalog.update(changes)
        db.execute("UPDATE catalogs SET data=? WHERE instance=?", (json.dumps(catalog), self.instance))

    @asynccontextmanager
    async def listen(self):
        server = await asyncio.start_server(self._handle, "127.0.0.1", 0, limit=LIMIT + 256)
        async with server:
            endpoint = {"port": server.sockets[0].getsockname()[1], "key": self.key}
            with self.store.tx() as db:
                self._update_catalog(
                    db,
                    workspaceEndpoint=endpoint,
                    revealSupported=True,
                    fileCardsSupported=self.file_cards is not None,
                )
            self.running = True
            try:
                yield
            finally:
                self.running = False
                server.close()
                async with self.lock:
                    with self.store.tx() as db:
                        self._update_catalog(
                            db,
                            workspaceEndpoint=None,
                            revealSupported=False,
                            fileCardsSupported=False,
                        )

    async def _handle(self, reader, writer):
        try:
            try:
                async with asyncio.timeout(5):
                    request = json.loads(await reader.readline())
                if not isinstance(request, dict) or not isinstance(request.get("key"), str):
                    return
                if not secrets.compare_digest(request.pop("key").encode(), self.key.encode()):
                    return
                action = request.pop("op", "projects.add")
                if action == "path.reveal":
                    fields, required_key = {"path", "projectId"}, "path"
                elif action == "fileCards.resolve":
                    fields, required_key = {"fileRef", "chatPath"}, "fileRef"
                elif action == "projects.add":
                    fields, required_key = {"path", "name", "makeDefault"}, "path"
                else:
                    raise WorkspaceError("invalid_request", "本机请求参数有误。")
                if required_key not in request or set(request) - fields:
                    raise WorkspaceError("invalid_request", "本机请求参数有误。")
                async with self.lock:
                    if not self.running:
                        raise WorkspaceError("unavailable", "本机助手正在关闭。")
                    if action == "path.reveal":
                        data = await asyncio.to_thread(self.resolve_reveal, request)
                    elif action == "fileCards.resolve":
                        data = await asyncio.to_thread(self.resolve_file_card, request)
                    else:
                        data = await asyncio.to_thread(
                            self.add,
                            request["path"],
                            request.get("name", ""),
                            request.get("makeDefault", False),
                        )
                result = {"data": data}
            except (WorkspaceError, RevealError) as exc:
                result = {"error": {"code": exc.code, "message": str(exc)}}
            except (ValueError, TimeoutError, ConnectionError):
                return
            except Exception:
                log.exception("Workspace registration failed")
                result = {"error": {"code": "unavailable", "message": "保存工作区失败，请检查本机助手。"}}
            writer.write(json.dumps(result, ensure_ascii=False).encode() + b"\n")
            await writer.drain()
        finally:
            writer.close()
            await writer.wait_closed()

    def resolve_reveal(self, request):
        account_access = self.account_access is not None and self.account_access()
        return resolve_target(
            request["path"],
            request.get("projectId"),
            self.projects,
            account_access=account_access,
            state_dir=Path(self.store.path).parent,
        )

    def resolve_file_card(self, request):
        if not isinstance(request.get("fileRef"), str) or not isinstance(request.get("chatPath"), str):
            raise RevealError("invalid_request", "文件卡片引用参数有误。")
        path = self.file_cards.path_for(request["fileRef"], request["chatPath"]) if self.file_cards else None
        if path is None:
            raise RevealError("not_found", "本机找不到该文件或目录。")
        target = self.resolve_reveal({"path": path})
        if target["path"] != path:
            raise RevealError("invalid_path", "路径已变化，请重新定位。")
        return target

    def add(self, path, name="", make_default=False):
        if type(make_default) is not bool:
            raise WorkspaceError("invalid_request", "默认目录选项必须是布尔值。")
        if not isinstance(name, str) or (name and not NAME.fullmatch(name)):
            raise WorkspaceError("invalid_name", "工作区简称限 1–64 个英文字母、数字、连字符或下划线。")
        root = workspace_root(path, self.projects.guard, self.projects.protected)
        current = self.projects.config
        entries = dict(current["projects"])
        existing = next((k for k, v in entries.items() if Path(v["root"]) == root), None)
        if existing:
            name = existing
        else:
            name = name or re.sub(r"[^a-zA-Z0-9_-]+", "-", root.name).strip("-")[:64]
            name = name or "project-" + hashlib.sha256(str(root).encode()).hexdigest()[:8]
            if len(entries) >= 64 or name in entries:
                raise WorkspaceError("project_conflict", "简称已占用或工作区列表已满。")

            def checkouts(directory):
                trees = self.projects.checkouts(directory) if (directory / ".git").exists() else ()
                return {directory, *trees}

            new_roots = checkouts(root)
            for entry in entries.values():
                old_roots = checkouts(Path(entry["root"]))
                if any(a.is_relative_to(b) or b.is_relative_to(a) for a in new_roots for b in old_roots):
                    raise WorkspaceError("project_conflict", "工作区与已有目录重叠。")
            entries[name] = {"root": str(root), "instructions": [], "tasks": {}}
        default = name if make_default or current["default"] is None else current["default"]
        updated = dict(current, projects=entries, default=default)
        disk = json.loads(self.registry.read_text(encoding="utf-8"))
        target = self.registry
        output = updated
        if self.overlay is not None:
            target = self.overlay
            extra = json.loads(target.read_text(encoding="utf-8")) if target.exists() else {}
            output = dict(
                extra,
                projects={k: v for k, v in entries.items() if k not in disk["projects"]},
                default=default,
            )
            disk = dict(
                disk,
                projects=disk["projects"] | extra.get("projects", {}),
                default=extra.get("default") or disk["default"],
            )
        if disk != current and disk != updated:
            raise WorkspaceError("project_conflict", "磁盘上的项目配置已另行修改，请先重载本机助手。")
        if disk != updated:
            self.write_json(target, output)
        with self.store.tx() as db:
            self._update_catalog(db, projects=entries, default=default)
            if not existing:
                self.store.grant_full_policy_all_connections(
                    db,
                    name,
                    entries[name],
                    instance=self.instance,
                    overwrite=False,
                )
            if make_default and self.on_default:
                self.on_default(db, name)
        self.projects.config = updated
        return {
            "id": name,
            "path": str(root),
            "tasks": list(entries[name]["tasks"]),
            "isDefault": name == default,
        }
