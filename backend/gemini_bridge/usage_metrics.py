"""Token heuristic estimation and MCP request/response payload measurement."""

from __future__ import annotations

import json
import math
import re
from typing import Any

_CJK_RE = re.compile(
    r"[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\uff00-\uffef]"
)
_IMAGE_BLOCK_TOKENS = 258


def estimate_tokens(text: str) -> int:
    """Estimate token count using CJK/non-CJK heuristics aligned with the frontend."""
    if not isinstance(text, str) or not text:
        return 0
    cjk = len(_CJK_RE.findall(text))
    other = len(text) - cjk
    return math.ceil(cjk / 1.1 + other / 3.8)


def measure_args_payload(args: Any) -> tuple[int, int]:
    """Measure serialized request argument characters and estimated tokens."""
    if args is None:
        return 0, 0
    try:
        raw = json.dumps(args, ensure_ascii=False, separators=(",", ":"), default=str)
        return len(raw), estimate_tokens(raw)
    except Exception:
        return 0, 0


def _measure_content_blocks(blocks: list[Any] | tuple[Any, ...]) -> tuple[int, int]:
    total_chars = 0
    total_tokens = 0
    for item in blocks:
        text = getattr(item, "text", None)
        if text is None and isinstance(item, dict):
            text = item.get("text")
        if isinstance(text, str):
            total_chars += len(text)
            total_tokens += estimate_tokens(text)
            continue
        item_type = getattr(item, "type", None)
        item_data = getattr(item, "data", None)
        if isinstance(item, dict):
            if item_type is None:
                item_type = item.get("type")
            if item_data is None:
                item_data = item.get("data")
        if item_type == "image" or (text is None and item_data is not None):
            total_tokens += _IMAGE_BLOCK_TOKENS
    return total_chars, total_tokens


def measure_result_payload(result: Any) -> tuple[int, int]:
    """Measure MCP tool result characters and estimated tokens before trace truncation."""
    if result is None:
        return 0, 0
    try:
        if isinstance(result, (dict, list)):
            raw = json.dumps(result, ensure_ascii=False, separators=(",", ":"), default=str)
            return len(raw), estimate_tokens(raw)
        sc = getattr(result, "structuredContent", None)
        if sc is not None and (not isinstance(sc, dict) or len(sc) > 0):
            raw = json.dumps(sc, ensure_ascii=False, separators=(",", ":"), default=str)
            return len(raw), estimate_tokens(raw)
        content = getattr(result, "content", None)
        if isinstance(content, (list, tuple)):
            return _measure_content_blocks(content)
        raw = result if isinstance(result, str) else str(result)
        return len(raw), estimate_tokens(raw)
    except Exception:
        return 0, 0
