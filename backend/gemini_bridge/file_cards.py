"""Opaque, chat-scoped references to paths returned by successful file tools."""

import logging
from pathlib import Path
import re
import secrets
import sqlite3


FILE_CARD_INSTRUCTIONS = (
    "若成功返回的工具结果含顶级 `file_cards` 列表且与回复相关，可在回答末尾追加一个 `text` 代码块：\n"
    "首行写 `GB_FILES_V1`，次行写严格 JSON `{\"files\":[{\"label\":\"简短名称\",\"fileRef\":\"原样复制fileRef\"}]}`（最多 8 项，严禁编造 ID）。"
    "无相关文件时省略此块，正文仍保留反引号完整路径作兜底。"
)

_CHAT_PATH = re.compile(r"/(?:u/\d+/)?app/[\w-]{1,160}")
_REFERENCE = re.compile(r"gbf_[0-9a-f]{32}")
_MAX_CARDS = 8
_MAX_STORED = 2048
log = logging.getLogger(__name__)


class FileCards:
    """Manage opaque, chat-scoped file card references backed by control.sqlite3."""

    def __init__(self, store, instance: str):
        self.store = store
        self.instance = instance
        with store.tx() as db:
            db.execute(
                """
                CREATE TABLE IF NOT EXISTS file_card_refs (
                    ref TEXT PRIMARY KEY,
                    instance TEXT NOT NULL,
                    chat_path TEXT NOT NULL,
                    path TEXT NOT NULL
                )
                """
            )
            db.execute(
                "CREATE INDEX IF NOT EXISTS file_card_refs_lookup "
                "ON file_card_refs(ref, instance, chat_path)"
            )

    def publish(self, name: str, result: dict, session: dict | None) -> None:
        """Attach slim file_cards [{label, fileRef}] to successful file tool dicts when session is valid."""
        chat_path = session.get("path", "") if isinstance(session, dict) else ""
        if (
            not isinstance(chat_path, str)
            or not _CHAT_PATH.fullmatch(chat_path)
            or not isinstance(result, dict)
        ):
            return

        if name in ("read_file", "read_lines", "write_file", "apply_patch", "list_directory"):
            paths = [result.get("path")]
        elif name == "read_project_files":
            paths = [
                item.get("path")
                for item in result.get("results", [])
                if isinstance(item, dict) and item.get("ok") is True
            ]
        elif name == "search_files":
            if not result.get("checkout"):
                return
            checkout = Path(result["checkout"])
            paths = [
                str(checkout / item["path"])
                for item in result.get("matches", [])
                if isinstance(item, dict) and isinstance(item.get("path"), str)
            ]
        else:
            return

        unique_paths: list[str] = []
        seen: set[str] = set()
        for p in paths:
            if not isinstance(p, str) or not p.strip():
                continue
            if not Path(p).is_absolute():
                continue
            if p in seen:
                continue
            seen.add(p)
            unique_paths.append(p)
            if len(unique_paths) >= _MAX_CARDS:
                break
        if not unique_paths:
            return

        rows = [("gbf_" + secrets.token_hex(16), p) for p in unique_paths]
        try:
            with self.store.tx() as db:
                db.executemany(
                    "INSERT INTO file_card_refs(ref,instance,chat_path,path) VALUES (?,?,?,?)",
                    [(ref, self.instance, chat_path, p) for ref, p in rows],
                )
                db.execute(
                    """
                    DELETE FROM file_card_refs WHERE rowid IN (
                        SELECT rowid FROM file_card_refs ORDER BY rowid DESC LIMIT -1 OFFSET ?
                    )
                    """,
                    (_MAX_STORED,),
                )
        except sqlite3.Error:
            # Optional reply decoration must not turn a successful tool call into an error.
            log.warning("Could not persist file-card references", exc_info=True)
            return

        result["file_cards"] = [
            {"label": (Path(p).name.strip() or "本地目录")[:120], "fileRef": ref}
            for ref, p in rows
        ]

    def path_for(self, ref: str, chat_path: str) -> str | None:
        """Resolve an opaque fileRef back to its stored absolute path for the matching chat_path."""
        if (
            not isinstance(ref, str)
            or not _REFERENCE.fullmatch(ref)
            or not isinstance(chat_path, str)
            or not _CHAT_PATH.fullmatch(chat_path)
        ):
            return None
        with self.store.read_tx() as db:
            row = db.execute(
                "SELECT path FROM file_card_refs WHERE ref=? AND instance=? AND chat_path=?",
                (ref, self.instance, chat_path),
            ).fetchone()
        return row[0] if row else None
