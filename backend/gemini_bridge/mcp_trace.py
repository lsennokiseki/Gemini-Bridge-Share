"""MCP tool trace compaction, summarization, and log rotation."""

from __future__ import annotations

import json
from pathlib import Path

from .secret_redactor import redact_structure

_TRACE_MAX_BYTES = 2 * 1024 * 1024


def _compact_trace_value(val, depth=0):
    if depth >= 3:
        return "<nested>"
    if isinstance(val, str):
        if len(val) > 240:
            return f"{val[:240]}... <truncated:{len(val)} chars>"
        return val
    if isinstance(val, dict):
        out = {}
        for idx, (k, v) in enumerate(val.items()):
            if idx >= 16:
                out["..."] = f"+{len(val) - 16} keys"
                break
            out[str(k)] = _compact_trace_value(v, depth + 1)
        return out
    if isinstance(val, list):
        items = [_compact_trace_value(x, depth + 1) for x in val[:10]]
        if len(val) > 10:
            items.append(f"...+{len(val) - 10} items")
        return items
    return val


def _summarize_trace_result(result):
    if result is None:
        return None
    if isinstance(result, dict):
        return _compact_trace_value(result)
    sc = getattr(result, "structuredContent", None)
    if sc is not None:
        return _compact_trace_value(sc)
    content = getattr(result, "content", None)
    if isinstance(content, list) and content:
        text = getattr(content[0], "text", None)
        if isinstance(text, str):
            return text[:400] + ("..." if len(text) > 400 else "")
    return None


def _write_mcp_trace(store_path, entry):
    try:
        log_dir = Path(store_path).parent / "logs"
        log_dir.mkdir(parents=True, exist_ok=True)
        log_file = log_dir / "mcp_trace.jsonl"
        if log_file.exists() and log_file.stat().st_size >= _TRACE_MAX_BYTES:
            prev_file = log_dir / "mcp_trace.prev.jsonl"
            if prev_file.exists():
                prev_file.unlink()
            log_file.replace(prev_file)
        with log_file.open("a", encoding="utf-8") as fh:
            safe_entry = redact_structure(entry, state_dir=Path(store_path).parent, mode="log")
            fh.write(json.dumps(safe_entry, ensure_ascii=False) + "\n")
    except Exception:
        pass
