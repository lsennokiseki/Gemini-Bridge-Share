"""Local owner control plane. SQLite write transactions arbitrate every approval decision."""

import sqlite3

from .note_routing import NoteRouting, Problem, stamp
from .store import (
    HANDOFF_CHANGE_ACTIONS,
    HANDOFF_MAX_BYTES,
    HANDOFF_STALE_SECONDS,
    KEYS,
    MODES,
    SESSION_MODES,
    TTL,
    ActivityMixin,
    ApprovalsMixin,
    BaseStore,
    HandoffsMixin,
    MetricsMixin,
    PoliciesMixin,
    SessionsMixin,
    _CHAT_PATH_RE,
    _REQUIRED_SCHEMA_OBJECTS,
    _TICKET_RE,
    _VALID_HANDOFF_KINDS,
    _parse_handoff_meta,
)


class Store(
    PoliciesMixin,
    ApprovalsMixin,
    SessionsMixin,
    HandoffsMixin,
    ActivityMixin,
    MetricsMixin,
    NoteRouting,
    BaseStore,
):
    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(self.path, timeout=10.0)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA busy_timeout = 10000;")
        db.execute("PRAGMA synchronous = NORMAL;")
        return db


__all__ = [
    "HANDOFF_CHANGE_ACTIONS",
    "HANDOFF_MAX_BYTES",
    "HANDOFF_STALE_SECONDS",
    "KEYS",
    "MODES",
    "NoteRouting",
    "Problem",
    "SESSION_MODES",
    "Store",
    "TTL",
    "_CHAT_PATH_RE",
    "_REQUIRED_SCHEMA_OBJECTS",
    "_TICKET_RE",
    "_VALID_HANDOFF_KINDS",
    "_parse_handoff_meta",
    "stamp",
]
