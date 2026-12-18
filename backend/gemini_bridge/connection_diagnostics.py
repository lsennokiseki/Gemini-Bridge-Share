"""In-memory redacted connection diagnostics ring buffer and ASGI middleware."""

from __future__ import annotations

import json
import threading
import time
from collections import deque
from datetime import datetime, timezone

_RPC_METHOD_ALLOWLIST = frozenset({
    "initialize",
    "notifications/initialized",
    "tools/list",
    "tools/call",
    "ping",
    "prompts/list",
    "resources/list",
})
_MAX_INSPECT_BODY = 8192
_MAX_ROWS = 50
_SKIP_PATHS = frozenset({"/healthz", "/healthz/trace"})


def redact_diag_path(path: str) -> str:
    raw = (path or "/").split("?", 1)[0]
    for prefix in ("/mcp/", "/owner/", "/upload/", "/download/"):
        if raw.startswith(prefix):
            return f"{prefix}***"
    return raw[:80]


def _status_hint(status: object) -> str:
    if not isinstance(status, int):
        return ""
    if status == 401:
        return " [auth_required]"
    if status == 403:
        return " [host_or_origin_forbidden]"
    if status == 404:
        return " [not_found_or_bad_secret]"
    if status == 405:
        return " [use_POST_for_stateless_mcp]"
    if status >= 500:
        return " [server_error_check_logs]"
    return ""


def _extract_rpc_method(body: bytes) -> str:
    if not body or len(body) > _MAX_INSPECT_BODY:
        return ""
    try:
        parsed = json.loads(body)
    except (ValueError, UnicodeDecodeError):
        return ""
    if not isinstance(parsed, dict):
        return ""
    method = parsed.get("method")
    if isinstance(method, str) and method in _RPC_METHOD_ALLOWLIST:
        return method
    return ""


class ConnectionTrace:
    """Thread-safe 50-entry head-inserted ring buffer of redacted HTTP/MCP diagnostics."""

    def __init__(self, maxlen: int = _MAX_ROWS) -> None:
        self._lock = threading.Lock()
        self._rows: deque[str] = deque(maxlen=max(1, int(maxlen)))

    def record(self, line: str) -> None:
        with self._lock:
            self._rows.appendleft(str(line))

    def snapshot(self) -> list[str]:
        with self._lock:
            return list(self._rows)


class TraceMiddleware:
    """Pure ASGI middleware recording redacted method/path/rpc/status/latency without buffering headers or secrets."""

    def __init__(self, app, *, trace: ConnectionTrace) -> None:
        self.app = app
        self.trace = trace

    async def __call__(self, scope, receive, send) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        raw_path = scope.get("path") or "/"
        if raw_path in _SKIP_PATHS:
            await self.app(scope, receive, send)
            return

        method = str(scope.get("method") or "?").upper()[:12]
        red_path = redact_diag_path(raw_path)
        rpc_method = ""
        recv_for_app = receive

        if method == "POST" and red_path.startswith("/mcp"):
            declared_len = None
            for k, v in scope.get("headers") or ():
                if k.lower() == b"content-length":
                    try:
                        declared_len = int(v.decode("ascii"))
                    except (ValueError, UnicodeDecodeError):
                        declared_len = None
                    break
            if declared_len is None or declared_len <= _MAX_INSPECT_BODY:
                msgs = []
                buf = bytearray()
                too_large = False
                while True:
                    msg = await receive()
                    msgs.append(msg)
                    if msg.get("type") != "http.request":
                        break
                    chunk = msg.get("body") or b""
                    if len(buf) + len(chunk) > _MAX_INSPECT_BODY:
                        too_large = True
                        break
                    buf.extend(chunk)
                    if not msg.get("more_body"):
                        break
                if not too_large and buf:
                    rpc_method = _extract_rpc_method(bytes(buf))
                idx = 0

                async def _replay_receive():
                    nonlocal idx
                    if idx < len(msgs):
                        m = msgs[idx]
                        idx += 1
                        return m
                    return await receive()

                recv_for_app = _replay_receive

        started = time.monotonic()
        status_code: object = "err"

        async def _send_wrapper(message):
            nonlocal status_code
            if message.get("type") == "http.response.start":
                status_code = int(message.get("status", 0))
            await send(message)

        try:
            await self.app(scope, recv_for_app, _send_wrapper)
        finally:
            dur_ms = int((time.monotonic() - started) * 1000)
            ts = datetime.now(timezone.utc).strftime("%H:%M:%S")
            rpc_part = f" rpc={rpc_method}" if rpc_method else ""
            hint = _status_hint(status_code)
            self.trace.record(f"{ts} {method} {red_path}{rpc_part} status={status_code} {dur_ms}ms{hint}")
