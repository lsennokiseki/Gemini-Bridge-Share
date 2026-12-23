"""Two-tier atomic ledger for fallback project instruction delivery."""

from __future__ import annotations

import os
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from typing import Callable

INSTRUCTION_ELIGIBLE_TOOLS = frozenset({
    "file_access_scope",
    "read_lines",
    "read_project_files",
    "search_files",
    "list_directory",
    "read_file",
    "git_read",
})
DEFAULT_TTL_SEC = 600
THROTTLE_SKIPS = 20
MAX_ENTRIES = 1024
MAX_CHARS_PER_FILE = 6000
MAX_TOTAL_CHARS = 8000

_MISSING = object()


def resolve_instruction_ttl_sec(raw: str | None = None) -> int:
    """Parse GEMINI_BRIDGE_INSTRUCTION_TTL_SEC into 0..86400 (0 disables tier-2 TTL)."""
    text = os.environ.get("GEMINI_BRIDGE_INSTRUCTION_TTL_SEC") if raw is None else raw
    if text is None or str(text).strip() == "":
        return DEFAULT_TTL_SEC
    try:
        val = int(str(text).strip())
    except ValueError:
        return DEFAULT_TTL_SEC
    if val < 0:
        return 0
    if val > 86400:
        return 86400
    return val


@dataclass(frozen=True)
class ClaimToken:
    session_key: tuple[str, str, str] | None
    prev_session: object
    ttl_key: tuple[str, str, str] | None
    prev_ttl: object


def _canon_checkout(checkout: object) -> str:
    return os.path.normcase(os.path.normpath(str(checkout)))


def _lru_set(store: OrderedDict, key: tuple[str, str, str], value: dict) -> None:
    if key in store:
        store.move_to_end(key)
    store[key] = value
    while len(store) > MAX_ENTRIES:
        store.popitem(last=False)


class InstructionDeliveryLedger:
    """Thread-safe session + cross-session TTL deduplication ledger (zero disk I/O under lock)."""

    def __init__(
        self,
        *,
        ttl_sec: int | None = None,
        throttle_skips: int = THROTTLE_SKIPS,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._lock = threading.Lock()
        self._ttl_sec = resolve_instruction_ttl_sec() if ttl_sec is None else max(0, min(86400, int(ttl_sec)))
        self._throttle_skips = max(0, int(throttle_skips))
        self._clock = clock
        self._sessions: OrderedDict[tuple[str, str, str], dict] = OrderedDict()
        self._ttls: OrderedDict[tuple[str, str, str], dict] = OrderedDict()
        self._inflight_scopes: dict[tuple[str, str], int] = {}

    def begin_scope_call(self, cid: str, session_token: str | None, project: str) -> tuple[str, str]:
        key = (session_token or f"cid:{cid}", project)
        with self._lock:
            self._inflight_scopes[key] = self._inflight_scopes.get(key, 0) + 1
        return key

    def end_scope_call(self, key: tuple[str, str] | None) -> None:
        if key is None:
            return
        with self._lock:
            cur = self._inflight_scopes.get(key, 0)
            if cur <= 1:
                self._inflight_scopes.pop(key, None)
            else:
                self._inflight_scopes[key] = cur - 1

    def try_claim(
        self,
        cid: str,
        session_token: str | None,
        project: str,
        checkout: object,
        content_hash: str,
        *,
        is_scope_call: bool = False,
        truncated: bool = False,
    ) -> ClaimToken | None:
        canon = _canon_checkout(checkout)
        session_key = (session_token, project, canon) if session_token else None
        ttl_key = (cid, project, canon)
        now = self._clock()

        with self._lock:
            if is_scope_call:
                if session_key is not None:
                    _lru_set(
                        self._sessions,
                        session_key,
                        {"hash": content_hash, "skipped": 0, "mono": now, "truncated": bool(truncated)},
                    )
                if self._ttl_sec > 0:
                    _lru_set(self._ttls, ttl_key, {"hash": content_hash, "expires_at": now + self._ttl_sec, "skipped": 0})
                return None

            inflight_key = (session_token or f"cid:{cid}", project)
            if self._inflight_scopes.get(inflight_key, 0) > 0:
                return None

            ttl_entry = self._ttls.get(ttl_key) if self._ttl_sec > 0 else None
            if session_key is not None and session_key in self._sessions:
                sess_entry = self._sessions[session_key]
                ttl_hash_conflict = ttl_entry is not None and ttl_entry["hash"] != content_hash
                if sess_entry["hash"] == content_hash and not ttl_hash_conflict and sess_entry["skipped"] < self._throttle_skips:
                    sess_entry["skipped"] += 1
                    self._sessions.move_to_end(session_key)
                    if ttl_entry is not None and ttl_entry["hash"] == content_hash and ttl_entry["expires_at"] > now:
                        ttl_entry["skipped"] += 1
                        self._ttls.move_to_end(ttl_key)
                    return None
            elif ttl_entry is not None:
                if (
                    ttl_entry["hash"] == content_hash
                    and ttl_entry["expires_at"] > now
                    and ttl_entry["skipped"] < self._throttle_skips
                ):
                    ttl_entry["skipped"] += 1
                    self._ttls.move_to_end(ttl_key)
                    return None

            prev_session = dict(self._sessions[session_key]) if (session_key is not None and session_key in self._sessions) else _MISSING
            prev_ttl = dict(self._ttls[ttl_key]) if (self._ttl_sec > 0 and ttl_key in self._ttls) else _MISSING

            if session_key is not None:
                _lru_set(
                    self._sessions,
                    session_key,
                    {"hash": content_hash, "skipped": 0, "mono": now, "truncated": bool(truncated)},
                )
            if self._ttl_sec > 0:
                _lru_set(self._ttls, ttl_key, {"hash": content_hash, "expires_at": now + self._ttl_sec, "skipped": 0})
            return ClaimToken(
                session_key=session_key if session_key is not None else None,
                prev_session=prev_session,
                ttl_key=ttl_key if self._ttl_sec > 0 else None,
                prev_ttl=prev_ttl,
            )

    def claim_scope(
        self,
        cid: str,
        session_token: str | None,
        project: str,
        checkout: object,
        content_hash: str,
        *,
        truncated: bool = False,
    ) -> bool:
        """Record a file_access_scope delivery; return True only for Tier-1 repeat delivery."""
        canon = _canon_checkout(checkout)
        session_key = (session_token, project, canon) if session_token else None
        ttl_key = (cid, project, canon)
        now = self._clock()

        with self._lock:
            ttl_entry = self._ttls.get(ttl_key) if self._ttl_sec > 0 else None
            if session_key is not None:
                sess_entry = self._sessions.get(session_key)
                ttl_hash_conflict = ttl_entry is not None and ttl_entry["hash"] != content_hash
                if (
                    sess_entry is not None
                    and sess_entry["hash"] == content_hash
                    and not ttl_hash_conflict
                    and sess_entry["skipped"] < self._throttle_skips
                    and not sess_entry.get("truncated", False)
                ):
                    sess_entry["skipped"] += 1
                    self._sessions.move_to_end(session_key)
                    if ttl_entry is not None and ttl_entry["hash"] == content_hash and ttl_entry["expires_at"] > now:
                        ttl_entry["skipped"] += 1
                        self._ttls.move_to_end(ttl_key)
                    return True

            if session_key is not None:
                _lru_set(
                    self._sessions,
                    session_key,
                    {"hash": content_hash, "skipped": 0, "mono": now, "truncated": bool(truncated)},
                )
            if self._ttl_sec > 0:
                _lru_set(self._ttls, ttl_key, {"hash": content_hash, "expires_at": now + self._ttl_sec, "skipped": 0})
            return False

    def rollback(self, token: ClaimToken | None) -> None:
        if token is None:
            return
        with self._lock:
            if token.session_key is not None:
                if token.prev_session is _MISSING:
                    self._sessions.pop(token.session_key, None)
                else:
                    _lru_set(self._sessions, token.session_key, dict(token.prev_session))
            if token.ttl_key is not None:
                if token.prev_ttl is _MISSING:
                    self._ttls.pop(token.ttl_key, None)
                else:
                    _lru_set(self._ttls, token.ttl_key, dict(token.prev_ttl))

    def purge_session(self, session_token: str) -> None:
        """Clear tier-1 session entries only; never touch tier-2 TTL cache."""
        if not session_token:
            return
        with self._lock:
            for k in [k for k in self._sessions if k[0] == session_token]:
                del self._sessions[k]

    def purge_connection(self, cid: str) -> None:
        """Clear tier-2 TTL entries for a revoked connection."""
        if not cid:
            return
        with self._lock:
            for k in [k for k in self._ttls if k[0] == cid]:
                del self._ttls[k]
