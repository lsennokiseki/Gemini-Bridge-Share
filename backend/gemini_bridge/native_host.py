"""Owner-only Native Messaging v1 control plane."""

from collections import deque
from datetime import datetime
import http.client
import json
import os
import sqlite3
import struct
import sys

from . import __version__
from .control_store import Problem, Store
from .secret_redactor import redact_structure
from .settings import read_json, state_dir

from .workspace_admin import WorkspaceError, native_add, native_workspace_request
from .path_reveal import RevealError, desktop_available, show_target

MAX_REQUEST = 384 * 1024
MAX_REPLY = 1024 * 1024 - 1
DOM_SNAPSHOT_MAX_BYTES = 256 * 1024
DEBUG_BUNDLE_MAX_BYTES = 384 * 1024


def health(directory):
    runtime = read_json(directory / "runtime.json", {})
    if not runtime:
        return None, {}
    connection = http.client.HTTPConnection("127.0.0.1", runtime["port"], timeout=1.25)
    try:
        connection.request("GET", "/healthz", headers={"X-Gemini-Bridge-Check": runtime["nonce"]})
        reply = connection.getresponse()
        if (reply.status == 200 and reply.read(16) == b"ready\n"
            and reply.getheader("X-Gemini-Bridge-Enforcement") == "v1"
            and reply.getheader("X-Gemini-Bridge-Catalog") == runtime["origin"]):
            return runtime["origin"], {"port": runtime["port"], "version": __version__,
                                       "origin": runtime["origin"]}
    except (OSError, http.client.HTTPException):
        pass
    finally:
        connection.close()
    return None, {}


def dashboard(directory, store, instance, service, chat_path=None):
    projects, registry, plugins = [], "ready", []
    capabilities = {}
    try:
        data = (
            store.catalog(instance) if store else read_json(directory / "projects.json", {"projects": {}, "default": None})
        )
        capabilities = (
            dict(
                data.get("capabilities", {}),
                workspaceAdd=bool(data.get("workspaceEndpoint")),
                pathReveal=bool(data.get("revealSupported")) and desktop_available(),
                fileCards=bool(data.get("fileCardsSupported")) and desktop_available(),
                sessionTickets=True,
                pendingSessionTickets=True,
                sessionModes=True,
                ownerNotes=True,
                contextMetrics=True,
            )
            if store
            else {}
        )
        plugins = data.get("plugins", []) if store else []
        for name, p in list(data["projects"].items())[:64]:
            projects.append(
                {
                    "id": name,
                    "path": p["root"],
                    "tasks": list(p["tasks"])[:32],
                    "isDefault": name == data.get("default"),
                }
            )
    except (OSError, KeyError, TypeError, ValueError, AttributeError):
        projects, registry = [], "unavailable"
    summary = store.dashboard(instance) if store else {
        "paused": False, "connections": [], "policies": [], "pendingCount": 0, "activeCalls": [], "lastToolCall": None, "recentToolCalls": [],
    }
    if capabilities.get("command"):
        for row in summary["policies"]:
            row["policy"].setdefault("command", "ask")
            row["policy"].setdefault("commandAllowPrefixes", [])
    chat_session = store.get_chat_session_by_path(instance, chat_path) if (store and chat_path) else None
    session_mcp_usage = (
        store.get_session_mcp_usage(chat_session["sessionToken"])
        if (store and chat_session and chat_session.get("sessionToken"))
        else None
    )
    if store:
        if chat_session:
            owner_notes = store.list_notes(
                12, cid=chat_session["cid"], session_token=chat_session["sessionToken"]
            )
        elif chat_path:
            owner_notes = store.list_notes(12, global_only=True)
        else:
            owner_notes = store.list_notes(12)
    else:
        owner_notes = []
    return {
        "service": {"state": "ready" if instance else "offline", **service},
        "projects": projects,
        "registry": registry,
        "enforcement": "active" if store else "not_installed",
        "mode": "local",
        "plugins": plugins,
        "capabilities": capabilities,
        "chatSession": chat_session,
        "sessionMcpUsage": session_mcp_usage,
        "ownerNotes": owner_notes,
        **summary,
    }


def pick_directory():
    try:
        import tkinter as tk
        from tkinter import filedialog
    except Exception as exc:
        raise Problem("unsupported", "当前环境不支持弹出文件夹选择框，请手动粘贴路径。") from exc
    root = tk.Tk()
    try:
        root.withdraw()
        try:
            root.attributes("-topmost", True)
        except tk.TclError:
            pass
        selected = filedialog.askdirectory(title="选择要添加的工作目录", mustexist=True, parent=root)
    finally:
        try:
            root.destroy()
        except Exception:
            pass
    if not selected:
        return {"path": "", "cancelled": True}
    return {"path": os.path.normpath(selected), "cancelled": False}


def dispatch(request, directory=None):
    if not isinstance(request, dict) or type(request.get("v")) is not int or request["v"] != 1:
        return error("version", "Unsupported native protocol version.")
    fields = {
        "dashboard.get": set(),
        "projects.add": {"path"},
        "projects.pick": set(),
        "path.reveal": {"path"},
        "fileCards.resolve": {"fileRef", "chatPath"},
        "fileCards.reveal": {"fileRef", "chatPath"},
        "policy.save": {"projectId", "policy", "revision"},
        "approvals.list": set(),
        "approvals.decide": {"id", "decision"},
        "activity.list": {"cursor"},
        "calls.stop": {"id"},
        "bridge.pause": {"paused"},
        "dom.snapshot": {"snapshot"},
        "debug.bundle": {"snapshot"},
        "session.ticket": {"cid", "path"},
        "session.mode": {"cid", "path", "mode"},
        "notes.enqueue": {"text"},
        "notes.cancel": {"id"},
    }
    op = request.get("op")
    if not isinstance(op, str) or op not in fields:
        return error("unsupported", "Unknown native operation.")
    if op == "dashboard.get" and "chatPath" in request:
        fields[op].add("chatPath")
    if op == "path.reveal" and "projectId" in request:
        fields[op].add("projectId")
    if op == "projects.add":
        fields[op] |= set(request) & {"name", "makeDefault"}
    if op == "session.ticket":
        fields[op] |= set(request) & {"lookupOnly", "pending", "bindToken"}
    if op == "notes.enqueue":
        fields[op] |= set(request) & {"mode", "scope", "cid", "sessionPath", "from"}
    if op == "approvals.list" and "cursor" in request:
        fields[op] = {"cursor"}
    if request.keys() != fields[op] | {"v", "op"}:
        return error("invalid_request", "Unexpected or missing native message fields.")
    try:
        directory = directory if directory is not None else state_dir()
        instance, service = health(directory)
        path = directory / "control.sqlite3"
        store = Store(path, note_instance=instance) if instance and path.is_file() else None
        if op == "dashboard.get":
            chat_path = request.get("chatPath")
            if chat_path is not None and (not isinstance(chat_path, str) or (chat_path != "" and not chat_path.startswith("/"))):
                raise Problem("invalid_request", "chatPath must be a path starting with '/'.")
            data = dashboard(directory, store, instance, service, chat_path=chat_path or None)
        elif op == "projects.pick":
            data = pick_directory()
        elif op == "dom.snapshot":
            snap = request.get("snapshot")
            if not isinstance(snap, dict):
                raise Problem("invalid_request", "snapshot must be a JSON object.")
            raw_bytes = json.dumps(snap, ensure_ascii=False, indent=2).encode("utf-8")
            if len(raw_bytes) > DOM_SNAPSHOT_MAX_BYTES:
                raise Problem("invalid_request", "snapshot exceeds 256KB limit.")
            logs_dir = directory / "logs"
            logs_dir.mkdir(parents=True, exist_ok=True)
            out_path = logs_dir / "dom_snapshot.json"
            tmp_path = logs_dir / "dom_snapshot.json.tmp"
            tmp_path.write_bytes(raw_bytes)
            os.replace(tmp_path, out_path)
            data = {"path": str(out_path), "bytes": len(raw_bytes)}
        elif op == "debug.bundle":
            data = _write_debug_bundle(directory, instance, service, request.get("snapshot"))
        elif not store:
            return error("unavailable", "本机权限服务未就绪。")
        elif op == "path.reveal":
            catalog = store.catalog(instance)
            if not catalog.get("revealSupported"):
                return error("unavailable", "请更新并启动本机助手。")
            target = native_workspace_request(catalog, {"op": op, "path": request["path"],
                                                        "projectId": request.get("projectId")})
            data = show_target(target)
        elif op in ("fileCards.resolve", "fileCards.reveal"):
            catalog = store.catalog(instance)
            if not catalog.get("fileCardsSupported"):
                return error("unavailable", "请更新并启动本机助手。")
            message = {"op": "fileCards.resolve", "fileRef": request["fileRef"], "chatPath": request["chatPath"]}
            target = native_workspace_request(catalog, message)
            data = show_target(target) if op == "fileCards.reveal" else target
        elif op == "projects.add":
            data = native_add(store.catalog(instance), request)
        elif op == "policy.save":
            catalog = store.catalog(instance)
            data = store.save(
                request["projectId"], request["policy"], request["revision"], catalog["projects"],
                {item["permissionKey"] for item in catalog.get("plugins", [])},
                commands=bool(catalog.get("capabilities", {}).get("command")),
            )
        elif op == "calls.stop":
            data = store.stop_call(instance, request["id"])
        elif op == "bridge.pause":
            if type(request["paused"]) is not bool:
                raise Problem("invalid_request", "paused must be a boolean.")
            data = store.set_paused(instance, request["paused"])
        elif op == "session.ticket":
            has_pending = "pending" in request
            has_bind = "bindToken" in request
            lookup = request.get("lookupOnly", False)
            if type(lookup) is not bool:
                raise Problem("invalid_request", "lookupOnly must be a boolean.")
            if has_pending and type(request["pending"]) is not bool:
                raise Problem("invalid_request", "pending must be a boolean.")
            if has_bind and (not isinstance(request["bindToken"], str) or not request["bindToken"].strip()):
                raise Problem("invalid_request", "bindToken must be a non-empty string.")
            if has_pending and has_bind:
                raise Problem("invalid_request", "pending and bindToken are mutually exclusive.")
            if has_pending and request["pending"]:
                if lookup:
                    raise Problem("invalid_request", "lookupOnly cannot be combined with pending.")
                data = store.reserve_pending_ticket(instance, request["cid"])
            elif has_bind:
                if lookup:
                    raise Problem("invalid_request", "lookupOnly cannot be combined with bindToken.")
                data = store.bind_pending_ticket(instance, request["cid"], request["bindToken"], request["path"])
            else:
                data = store.chat_ticket(instance, request["cid"], request["path"], lookup_only=lookup)
        elif op == "session.mode":
            data = store.set_chat_mode(instance, request["cid"], request["path"], request["mode"])
        elif op == "notes.enqueue":
            data = {
                "note": store.enqueue_note(
                    request["text"],
                    cid=request.get("cid", "*"),
                    mode=request.get("mode", "note"),
                    scope=request.get("scope", "session"),
                    session_path=request.get("sessionPath"),
                    sender=request.get("from", "owner"),
                    state_dir=directory,
                )
            }
        elif op == "notes.cancel":
            data = {"note": store.cancel_note(request["id"])}
        elif op == "approvals.list":
            data = store.approvals(request.get("cursor"))
        elif op == "approvals.decide":
            data = store.decide(request["id"], request["decision"], instance=instance)
        else:
            data = store.activity(request["cursor"])
        return {"v": 1, "ok": True, "data": data}
    except (Problem, WorkspaceError, RevealError) as exc:
        return error(exc.code, str(exc))
    except (TypeError, ValueError, KeyError, RecursionError):
        return error("invalid_request", "Invalid control data.")
    except (OSError, sqlite3.Error):
        return error("unavailable", "无法访问本机权限数据。")


def _write_debug_bundle(directory, instance, service, snap):
    if not isinstance(snap, dict):
        raise Problem("invalid_request", "snapshot must be a JSON object.")
    logs_dir = directory / "logs"
    logs_dir.mkdir(parents=True, exist_ok=True)
    trace_path = logs_dir / "mcp_trace.jsonl"
    raw_tail = deque(maxlen=25)
    if trace_path.is_file():
        with trace_path.open("r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                if line.strip():
                    raw_tail.append(line)
    redacted_traces = []
    for raw_line in raw_tail:
        try:
            entry = json.loads(raw_line)
        except ValueError:
            entry = raw_line.rstrip("\r\n")
        redacted_traces.append(redact_structure(entry, state_dir=directory, mode="bundle"))

    safe_snap = redact_structure(snap, state_dir=directory, mode="bundle")
    bundle = {
        "schemaVersion": 1,
        "generatedAt": datetime.now().astimezone().isoformat(timespec="seconds"),
        "service": {"state": "ready" if instance else "offline", **service},
        "snapshot": safe_snap,
        "mcpTraceTail": redacted_traces,
    }
    raw_bytes = json.dumps(bundle, ensure_ascii=False, indent=2).encode("utf-8")
    if len(raw_bytes) > DEBUG_BUNDLE_MAX_BYTES:
        raw_bytes = json.dumps(bundle, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    if len(raw_bytes) > DEBUG_BUNDLE_MAX_BYTES:
        raise Problem("invalid_request", "debug bundle exceeds 384KB limit.")
    out_path = logs_dir / "debug_bundle.json"
    tmp_path = logs_dir / "debug_bundle.json.tmp"
    tmp_path.write_bytes(raw_bytes)
    os.replace(tmp_path, out_path)
    return {"path": str(out_path), "bytes": len(raw_bytes), "traceCount": len(redacted_traces)}


def error(code, message):
    return {"v": 1, "ok": False, "error": {"code": code, "message": message}}


def send(out, reply):
    payload = json.dumps(reply, ensure_ascii=False).encode("utf-8")
    if len(payload) > MAX_REPLY:
        payload = json.dumps(error("too_large", "Dashboard payload exceeded its limit.")).encode()
    out.write(struct.pack("=I", len(payload)) + payload)
    out.flush()


def serve_frames(source, out):
    while header := source.read(4):
        if len(header) != 4:
            return
        length = struct.unpack("=I", header)[0]
        if not 0 < length <= MAX_REQUEST:
            send(out, error("bad_length", "Invalid native message size."))
            return
        message = source.read(length)
        if len(message) != length:
            return
        try:
            request = json.loads(message)
        except (ValueError, RecursionError):
            send(out, error("invalid_json", "Expected a JSON object."))
            continue
        send(out, dispatch(request))


def main():
    if sys.platform == "win32":
        import msvcrt
        import os
        for stream in (sys.stdin, sys.stdout):
            msvcrt.setmode(stream.fileno(), os.O_BINARY)
    serve_frames(sys.stdin.buffer, sys.stdout.buffer)


if __name__ == "__main__":
    main()
