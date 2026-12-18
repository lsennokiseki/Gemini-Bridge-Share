"""SQLite schema initialization and transaction helpers for GeminiBridge control store."""

from __future__ import annotations

from contextlib import closing, contextmanager
from pathlib import Path
import re

MODES = {"allow", "ask", "deny"}
SESSION_MODES = frozenset({"inherit", "readonly", "ask", "disabled"})
KEYS = {"read", "write", "delete", "push", "power"}
TTL = 600
_CHAT_PATH_RE = re.compile(r"^/(?:u/\d+/)?app/[\w-]{1,160}$")
_PENDING_PATH_PREFIX = "/__pending__/"
_TICKET_RE = re.compile(r"^GB-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$")

_REQUIRED_SCHEMA_OBJECTS = frozenset({
    "connections",
    "catalogs",
    "current_links",
    "policies",
    "approvals",
    "activity",
    "active_tool_calls",
    "local_job_controls",
    "last_tool_calls",
    "handles",
    "bridge_flags",
    "session_handoffs",
    "approvals_state",
    "session_handoffs_project_updated",
    "chat_sessions",
    "chat_sessions_token",
    "owner_notes",
    "owner_notes_route",
    "note_deliveries",
    "session_mcp_usage",
    "tool_call_metrics",
    "tool_call_metrics_finished",
})


class BaseStore:
    def __init__(self, path, *, note_instance=None):
        self.path = path
        self.directory = Path(path).parent
        self.note_instance = note_instance
        with closing(self._connect()) as db:
            mode_row = db.execute("PRAGMA journal_mode").fetchone()
            if not mode_row or str(mode_row[0]).lower() != "wal":
                db.execute("PRAGMA journal_mode = WAL;")
            existing = {
                row[0]
                for row in db.execute(
                    "SELECT name FROM sqlite_master WHERE type IN ('table', 'index')"
                ).fetchall()
            }
            if not _REQUIRED_SCHEMA_OBJECTS.issubset(existing):
                db.executescript("""
                    CREATE TABLE IF NOT EXISTS connections(id TEXT PRIMARY KEY,label TEXT NOT NULL);
                    CREATE TABLE IF NOT EXISTS catalogs(instance TEXT PRIMARY KEY,data TEXT NOT NULL);
                    CREATE TABLE IF NOT EXISTS current_links(instance TEXT,cid TEXT,PRIMARY KEY(instance,cid));
                    CREATE TABLE IF NOT EXISTS policies(cid TEXT,project TEXT,revision INTEGER,data TEXT,
                        PRIMARY KEY(cid,project));
                    CREATE TABLE IF NOT EXISTS approvals(
                        id TEXT PRIMARY KEY, instance TEXT, cid TEXT, project TEXT, action TEXT,
                        targets TEXT, impact TEXT, diff TEXT, args TEXT, snapshot TEXT, revision INTEGER,
                        created REAL, expires REAL, status TEXT, result TEXT);
                    CREATE INDEX IF NOT EXISTS approvals_state ON approvals(instance,status);
                    CREATE TABLE IF NOT EXISTS activity(
                        seq INTEGER PRIMARY KEY AUTOINCREMENT, aid TEXT, cid TEXT, project TEXT,
                        action TEXT, status TEXT, created REAL, summary TEXT, log TEXT);
                    CREATE TABLE IF NOT EXISTS active_tool_calls(
                        instance TEXT NOT NULL, id TEXT NOT NULL, project TEXT NOT NULL,
                        action TEXT NOT NULL, started REAL NOT NULL, PRIMARY KEY(instance,id));
                    CREATE TABLE IF NOT EXISTS local_job_controls(
                        instance TEXT, id TEXT, approval_id TEXT, cid TEXT, requested INTEGER DEFAULT 0,
                        finished REAL, outcome TEXT, PRIMARY KEY(instance,id));
                    CREATE TABLE IF NOT EXISTS last_tool_calls(
                        instance TEXT PRIMARY KEY, id TEXT NOT NULL, project TEXT NOT NULL,
                        action TEXT NOT NULL, status TEXT NOT NULL, finished REAL NOT NULL);
                    CREATE TABLE IF NOT EXISTS handles(
                        id TEXT, kind TEXT, cid TEXT, project TEXT, permission TEXT, target TEXT,
                        PRIMARY KEY(id,kind));
                    CREATE TABLE IF NOT EXISTS bridge_flags(
                        key TEXT PRIMARY KEY, value TEXT NOT NULL, updated REAL NOT NULL);
                    CREATE TABLE IF NOT EXISTS session_handoffs(
                        id TEXT PRIMARY KEY,
                        project TEXT NOT NULL,
                        cid TEXT,
                        title TEXT NOT NULL,
                        status TEXT NOT NULL DEFAULT 'active',
                        payload TEXT NOT NULL,
                        created REAL NOT NULL,
                        updated REAL NOT NULL
                    );
                    CREATE INDEX IF NOT EXISTS session_handoffs_project_updated
                        ON session_handoffs(project, status, updated DESC);
                    CREATE TABLE IF NOT EXISTS chat_sessions(
                        cid TEXT NOT NULL,
                        chat_path TEXT NOT NULL,
                        token TEXT NOT NULL UNIQUE,
                        mode TEXT NOT NULL DEFAULT 'inherit',
                        revision INTEGER NOT NULL DEFAULT 1,
                        updated REAL NOT NULL,
                        PRIMARY KEY (cid, chat_path)
                    );
                    CREATE INDEX IF NOT EXISTS chat_sessions_token ON chat_sessions(token);
                    CREATE TABLE IF NOT EXISTS owner_notes(
                        id TEXT PRIMARY KEY,
                        instance TEXT NOT NULL,
                        cid TEXT NOT NULL,
                        text TEXT NOT NULL,
                        mode TEXT NOT NULL,
                        sender TEXT NOT NULL DEFAULT 'owner',
                        scope TEXT NOT NULL,
                        session_token TEXT,
                        status TEXT NOT NULL,
                        created_at REAL NOT NULL,
                        delivered_at REAL,
                        delivered_tool TEXT
                    );
                    CREATE INDEX IF NOT EXISTS owner_notes_route
                        ON owner_notes(instance, scope, status, created_at);
                    CREATE TABLE IF NOT EXISTS note_deliveries(
                        note_id TEXT NOT NULL,
                        cid TEXT NOT NULL,
                        recipient TEXT NOT NULL,
                        PRIMARY KEY (note_id, cid, recipient)
                    );
                    CREATE TABLE IF NOT EXISTS session_mcp_usage(
                        session_token TEXT PRIMARY KEY,
                        cid TEXT NOT NULL,
                        chat_path TEXT,
                        call_count INTEGER NOT NULL DEFAULT 0,
                        request_chars INTEGER NOT NULL DEFAULT 0,
                        response_chars INTEGER NOT NULL DEFAULT 0,
                        est_tokens INTEGER NOT NULL DEFAULT 0,
                        updated REAL NOT NULL
                    );
                    CREATE TABLE IF NOT EXISTS tool_call_metrics(
                        id TEXT PRIMARY KEY,
                        instance TEXT NOT NULL,
                        project TEXT,
                        action TEXT NOT NULL,
                        session_token TEXT,
                        request_chars INTEGER NOT NULL DEFAULT 0,
                        response_chars INTEGER NOT NULL DEFAULT 0,
                        est_tokens INTEGER NOT NULL DEFAULT 0,
                        finished REAL NOT NULL
                    );
                    CREATE INDEX IF NOT EXISTS tool_call_metrics_finished
                        ON tool_call_metrics(instance, finished DESC);
                """)

    @contextmanager
    def tx(self):
        db = self._connect()
        try:
            with db:
                db.execute("BEGIN IMMEDIATE")
                yield db
        finally:
            db.close()

    @contextmanager
    def read_tx(self):
        db = self._connect()
        try:
            db.execute("PRAGMA query_only=ON")
            yield db
        finally:
            db.close()
