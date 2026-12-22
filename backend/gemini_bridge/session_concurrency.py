"""Pure in-memory guard that serializes concurrent mutating tool calls per session."""

from __future__ import annotations

import asyncio
from collections import deque
from dataclasses import dataclass
import threading
import time
import uuid

NON_MUTATING_ACTIONS: frozenset[str] = frozenset({
    "approval_status",
    "cancel_approval",
    "command_status",
    "stop_command",
    "task_status",
    "cancel_task",
    "power_status",
    "cancel_power_request",
})


@dataclass(frozen=True)
class ActiveMutation:
    lease_id: str
    key: tuple[str, str, str]
    tool: str
    summary: str
    started_at: float


@dataclass
class _Waiter:
    loop: asyncio.AbstractEventLoop
    future: asyncio.Future[None]
    lease: ActiveMutation


class SessionConcurrencyGuard:
    """Leaf-lock memory FIFO serializer for in-flight mutating calls per session or (cid, project).

    Lock discipline: never acquire SQLite transactions, file I/O, call_soon_threadsafe,
    or await while holding _lock.
    """

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._active: dict[tuple[str, str, str], ActiveMutation] = {}
        self._waiters: dict[tuple[str, str, str], deque[_Waiter]] = {}

    @staticmethod
    def is_mutating(action: str, scope) -> bool:
        if action in NON_MUTATING_ACTIONS:
            return False
        perms = getattr(scope, "permissions", ()) or ()
        return any(p != "read" for p in perms)

    @staticmethod
    def build_key(cid: str, scope, session: dict | None) -> tuple[str, str, str]:
        token = session.get("token") if isinstance(session, dict) else None
        if token:
            return ("session", cid, str(token))
        return ("connection_project", cid, str(scope.project))

    @staticmethod
    def _resolve_future(fut: asyncio.Future[None]) -> None:
        if not fut.done():
            fut.set_result(None)

    def _release_locked(
        self,
        lease: ActiveMutation,
    ) -> tuple[asyncio.AbstractEventLoop, asyncio.Future[None], ActiveMutation] | None:
        """Release active lease under _lock and return next waiter to wake (if any)."""
        current = self._active.get(lease.key)
        if current is None or current.lease_id != lease.lease_id:
            return None
        queue = self._waiters.get(lease.key)
        while queue:
            waiter = queue.popleft()
            if waiter.future.done():
                continue
            promoted = ActiveMutation(
                lease_id=waiter.lease.lease_id,
                key=waiter.lease.key,
                tool=waiter.lease.tool,
                summary=waiter.lease.summary,
                started_at=time.monotonic(),
            )
            self._active[lease.key] = promoted
            if not queue:
                self._waiters.pop(lease.key, None)
            return waiter.loop, waiter.future, promoted
        self._waiters.pop(lease.key, None)
        self._active.pop(lease.key, None)
        return None

    def _wake_next(
        self,
        wake: tuple[asyncio.AbstractEventLoop, asyncio.Future[None], ActiveMutation] | None,
    ) -> None:
        while wake is not None:
            next_loop, next_fut, next_lease = wake
            try:
                next_loop.call_soon_threadsafe(self._resolve_future, next_fut)
                return
            except RuntimeError:
                with self._lock:
                    wake = self._release_locked(next_lease)

    async def acquire(
        self,
        cid: str,
        action: str,
        scope,
        mode: str,
        session: dict | None,
        *,
        force: bool = False,
    ) -> tuple[ActiveMutation | None, float]:
        """Serialize mutating calls in FIFO order per session without escalating to approval."""
        if (not force and mode != "allow") or not self.is_mutating(action, scope):
            return None, 0.0
        key = self.build_key(cid, scope, session)
        lease = ActiveMutation(
            lease_id=uuid.uuid4().hex,
            key=key,
            tool=action,
            summary=scope.summary()[:240],
            started_at=time.monotonic(),
        )
        waiter: _Waiter | None = None
        with self._lock:
            if key not in self._active:
                self._active[key] = lease
                return lease, 0.0
            loop = asyncio.get_running_loop()
            fut = loop.create_future()
            waiter = _Waiter(loop=loop, future=fut, lease=lease)
            self._waiters.setdefault(key, deque()).append(waiter)

        wait_started = time.monotonic()
        try:
            await waiter.future
        except BaseException:
            wake = None
            with self._lock:
                queue = self._waiters.get(key)
                removed = False
                if queue:
                    try:
                        queue.remove(waiter)
                        removed = True
                    except ValueError:
                        removed = False
                    if not queue:
                        self._waiters.pop(key, None)
                if not removed:
                    # Ownership was already transferred to this waiter right before cancellation.
                    wake = self._release_locked(lease)
            self._wake_next(wake)
            raise
        waited_ms = (time.monotonic() - wait_started) * 1000.0
        return lease, waited_ms

    def release(self, lease: ActiveMutation | None) -> None:
        if lease is None:
            return
        with self._lock:
            wake = self._release_locked(lease)
        self._wake_next(wake)
