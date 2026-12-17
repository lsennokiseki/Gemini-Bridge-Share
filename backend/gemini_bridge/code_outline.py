"""Zero-dependency multi-language symbol outline and symbol range resolver."""

from __future__ import annotations

import ast
import difflib
import re
from pathlib import Path

OUTLINE_SENTINEL = "__outline__"
DEFAULT_MAX_SYMBOLS = 200
MAX_OUTLINE_SYMBOLS = 400
_MAX_SCAN_LINES = 400
_MAX_SIG_CHARS = 120

_LINE_SPLIT_RE = re.compile(r"[^\n]*\n|[^\n]+")
_PY_FALLBACK_RE = re.compile(r"^[ \t]*(class|async[ \t]+def|def)[ \t]+([A-Za-z_]\w*)")

_JS_EXTS = frozenset({".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx"})
_PS1_EXTS = frozenset({".ps1", ".psm1"})
_MD_EXTS = frozenset({".md", ".markdown"})
_PY_EXTS = frozenset({".py", ".pyi"})

_JS_DECL_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "class",
        re.compile(
            r"^[ \t]*(?:export[ \t]+(?:default[ \t]+)?)?(?:abstract[ \t]+)?class[ \t]+([A-Za-z_$][\w$]*)"
        ),
    ),
    (
        "interface",
        re.compile(r"^[ \t]*(?:export[ \t]+)?interface[ \t]+([A-Za-z_$][\w$]*)"),
    ),
    (
        "type",
        re.compile(r"^[ \t]*(?:export[ \t]+)?type[ \t]+([A-Za-z_$][\w$]*)\b"),
    ),
    (
        "enum",
        re.compile(r"^[ \t]*(?:export[ \t]+)?(?:const[ \t]+)?enum[ \t]+([A-Za-z_$][\w$]*)"),
    ),
    (
        "function",
        re.compile(
            r"^[ \t]*(?:export[ \t]+(?:default[ \t]+)?)?(?:async[ \t]+)?function(?:\s*\*[ \t]*|[ \t]+)([A-Za-z_$][\w$]*)"
        ),
    ),
    (
        "function",
        re.compile(
            r"^[ \t]*(?:export[ \t]+)?(?:const|let|var)[ \t]+([A-Za-z_$][\w$]*)"
            r"(?:[ \t]*:[^=]+)?[ \t]*=[ \t]*(?:async[ \t]+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)[ \t]*(?::[^=]+)?=>"
        ),
    ),
    (
        "function",
        re.compile(
            r"^[ \t]*(?:export[ \t]+)?(?:const|let|var)[ \t]+([A-Za-z_$][\w$]*)"
            r"[ \t]*=[ \t]*(?:async[ \t]+)?function\b"
        ),
    ),
)

_PS1_DECL_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("function", re.compile(r"^[ \t]*(?:function|filter)[ \t]+([A-Za-z_][\w:-]*)", re.IGNORECASE)),
    ("class", re.compile(r"^[ \t]*class[ \t]+([A-Za-z_]\w*)", re.IGNORECASE)),
)

_GO_DECL_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("type", re.compile(r"^[ \t]*type[ \t]+([A-Za-z_]\w*)\b")),
    (
        "function",
        re.compile(
            r"^[ \t]*func[ \t]+(?:\([ \t]*[A-Za-z_]\w*[ \t]+\*?([A-Za-z_]\w*)[ \t]*\)[ \t]+)?([A-Za-z_]\w*)[ \t]*\("
        ),
    ),
)

_RUST_DECL_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("mod", re.compile(r"^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?mod[ \t]+([A-Za-z_]\w*)\b")),
    ("struct", re.compile(r"^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?struct[ \t]+([A-Za-z_]\w*)\b")),
    ("enum", re.compile(r"^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?enum[ \t]+([A-Za-z_]\w*)\b")),
    ("trait", re.compile(r"^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?(?:unsafe[ \t]+)?trait[ \t]+([A-Za-z_]\w*)\b")),
    ("impl", re.compile(r"^[ \t]*(?:unsafe[ \t]+)?impl(?:<[^>]*>)?[ \t]+([A-Za-z_][\w:]*(?:[ \t]+for[ \t]+[A-Za-z_][\w:]*)?)")),
    (
        "function",
        re.compile(
            r"^[ \t]*(?:pub(?:\([^)]*\))?[ \t]+)?(?:const[ \t]+)?(?:async[ \t]+)?(?:unsafe[ \t]+)?fn[ \t]+([A-Za-z_]\w*)\b"
        ),
    ),
)

_MD_FENCE_OPEN_RE = re.compile(r"^[ \t]{0,3}(`{3,}|~{3,})(.*)$")
_MD_HEADING_RE = re.compile(r"^[ \t]{0,3}(#{1,4})[ \t]+(.+?)[ \t]*#*[ \t]*$")


def _split_lines(text: str) -> list[str]:
    if not text:
        return []
    return [ln.rstrip("\r\n") for ln in _LINE_SPLIT_RE.findall(text)]


def _make_sig(line: str) -> str:
    return line.strip()[:_MAX_SIG_CHARS]


def _iter_compound_defs(stmts: list[ast.stmt]):
    """Yield ClassDef/FunctionDef/AsyncFunctionDef nodes inside statements without crossing into nested scopes."""
    for stmt in stmts:
        if isinstance(stmt, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            yield stmt
        elif isinstance(stmt, (ast.If, ast.For, ast.AsyncFor, ast.While, ast.With, ast.AsyncWith, ast.Try)):
            for attr in ("body", "orelse", "finalbody"):
                sub = getattr(stmt, attr, None)
                if sub:
                    yield from _iter_compound_defs(sub)
            for handler in getattr(stmt, "handlers", ()):
                yield from _iter_compound_defs(handler.body)
        elif hasattr(ast, "Match") and isinstance(stmt, ast.Match):
            for case in stmt.cases:
                yield from _iter_compound_defs(case.body)


def _extract_python_ast(text: str, lines: list[str]) -> tuple[str, list[dict[str, object]]]:
    symbols: list[dict[str, object]] = []
    try:
        tree = ast.parse(text)
    except (SyntaxError, ValueError):
        for idx, line in enumerate(lines, 1):
            m = _PY_FALLBACK_RE.match(line)
            if not m:
                continue
            kw, name = m.group(1), m.group(2)
            kind = "class" if kw == "class" else ("async_function" if kw.startswith("async") else "function")
            symbols.append(
                {
                    "kind": kind,
                    "name": name,
                    "start_line": idx,
                    "end_line": None,
                    "signature": _make_sig(line),
                }
            )
        return "regex_python", symbols

    def _visit(stmts: list[ast.stmt], *, prefix: str = "", in_class: bool = False, func_depth: int = 0) -> None:
        for node in _iter_compound_defs(stmts):
            if isinstance(node, ast.ClassDef):
                full_name = f"{prefix}.{node.name}" if prefix else node.name
                start_line = min([node.lineno, *(d.lineno for d in node.decorator_list)])
                end_line = getattr(node, "end_lineno", None)
                sig_line = lines[node.lineno - 1] if 1 <= node.lineno <= len(lines) else f"class {node.name}"
                symbols.append(
                    {
                        "kind": "class",
                        "name": full_name,
                        "start_line": start_line,
                        "end_line": end_line,
                        "signature": _make_sig(sig_line),
                    }
                )
                if func_depth == 0:
                    _visit(node.body, prefix=full_name, in_class=True, func_depth=0)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                full_name = f"{prefix}.{node.name}" if prefix else node.name
                if in_class and func_depth == 0:
                    kind = "method"
                elif isinstance(node, ast.AsyncFunctionDef):
                    kind = "async_function"
                else:
                    kind = "function"
                start_line = min([node.lineno, *(d.lineno for d in node.decorator_list)])
                end_line = getattr(node, "end_lineno", None)
                sig_line = lines[node.lineno - 1] if 1 <= node.lineno <= len(lines) else f"def {node.name}"
                symbols.append(
                    {
                        "kind": kind,
                        "name": full_name,
                        "start_line": start_line,
                        "end_line": end_line,
                        "signature": _make_sig(sig_line),
                    }
                )
                if func_depth < 1:
                    _visit(node.body, prefix=full_name, in_class=False, func_depth=func_depth + 1)

    _visit(tree.body)
    return "python_ast", symbols


def _scan_c_like_end_line(lines: list[str], start_idx: int) -> int | None:
    """Scan up to _MAX_SCAN_LINES using C-like lexical rules (quotes, backticks, //, /* */)."""
    limit = min(len(lines), start_idx + _MAX_SCAN_LINES)
    mode_stack: list[str] = ["normal"]
    expr_depths: list[int] = []
    found_open = False
    brace_depth = 0
    paren_depth = 0

    for line_idx in range(start_idx, limit):
        line = lines[line_idx]
        i = 0
        n = len(line)
        while i < n:
            mode = mode_stack[-1]
            ch = line[i]
            nxt = line[i + 1] if i + 1 < n else ""

            if mode == "block_comment":
                if ch == "*" and nxt == "/":
                    mode_stack.pop()
                    i += 2
                else:
                    i += 1
                continue

            if mode in ("single", "double"):
                if ch == "\\":
                    i += 2
                elif (mode == "single" and ch == "'") or (mode == "double" and ch == '"'):
                    mode_stack.pop()
                    i += 1
                else:
                    i += 1
                continue

            if mode == "template":
                if ch == "\\":
                    i += 2
                elif ch == "$" and nxt == "{":
                    mode_stack.append("template_expr")
                    expr_depths.append(1)
                    i += 2
                elif ch == "`":
                    mode_stack.pop()
                    i += 1
                else:
                    i += 1
                continue

            # mode is "normal" or "template_expr"
            if ch == "/" and nxt == "/":
                break
            if ch == "/" and nxt == "*":
                mode_stack.append("block_comment")
                i += 2
                continue
            if ch == "'":
                mode_stack.append("single")
                i += 1
                continue
            if ch == '"':
                mode_stack.append("double")
                i += 1
                continue
            if ch == "`":
                mode_stack.append("template")
                i += 1
                continue

            if mode == "template_expr":
                if ch == "{":
                    expr_depths[-1] += 1
                elif ch == "}":
                    expr_depths[-1] -= 1
                    if expr_depths[-1] == 0:
                        expr_depths.pop()
                        mode_stack.pop()
                i += 1
                continue

            # Top-level normal code for this declaration
            if not found_open:
                if ch == "(":
                    paren_depth += 1
                elif ch == ")" and paren_depth > 0:
                    paren_depth -= 1
                elif paren_depth == 0:
                    if ch == ";":
                        return line_idx + 1
                    if ch == "{":
                        found_open = True
                        brace_depth = 1
                i += 1
                continue

            if ch == "{":
                brace_depth += 1
            elif ch == "}":
                brace_depth -= 1
                if brace_depth == 0:
                    return line_idx + 1
            i += 1

        if not found_open and (line_idx - start_idx) >= 4:
            return None

    return None


def _scan_ps1_end_line(lines: list[str], start_idx: int) -> int | None:
    """Scan up to _MAX_SCAN_LINES using PowerShell lexical rules (#, <# #>, `, @'/@\")."""
    limit = min(len(lines), start_idx + _MAX_SCAN_LINES)
    mode = "normal"
    found_open = False
    brace_depth = 0
    paren_depth = 0

    for line_idx in range(start_idx, limit):
        line = lines[line_idx]
        if mode == "here_single":
            if line.startswith("'@"):
                mode = "normal"
            continue
        if mode == "here_double":
            if line.startswith('"@'):
                mode = "normal"
            continue

        i = 0
        n = len(line)
        next_line_mode: str | None = None
        while i < n:
            ch = line[i]
            nxt = line[i + 1] if i + 1 < n else ""

            if mode == "block_comment":
                if ch == "#" and nxt == ">":
                    mode = "normal"
                    i += 2
                else:
                    i += 1
                continue

            if mode == "single":
                if ch == "'":
                    if nxt == "'":
                        i += 2
                    else:
                        mode = "normal"
                        i += 1
                else:
                    i += 1
                continue

            if mode == "double":
                if ch == "`":
                    i += 2
                elif ch == '"':
                    if nxt == '"':
                        i += 2
                    else:
                        mode = "normal"
                        i += 1
                else:
                    i += 1
                continue

            # mode == "normal"
            if ch == "`":
                i += 2
                continue
            if ch == "<" and nxt == "#":
                mode = "block_comment"
                i += 2
                continue
            if ch == "#":
                break
            if ch == "@" and nxt in ("'", '"') and not line[i + 2 :].strip():
                next_line_mode = "here_single" if nxt == "'" else "here_double"
                break
            if ch == "'":
                mode = "single"
                i += 1
                continue
            if ch == '"':
                mode = "double"
                i += 1
                continue

            if not found_open:
                if ch == "(":
                    paren_depth += 1
                elif ch == ")" and paren_depth > 0:
                    paren_depth -= 1
                elif ch == "{" and paren_depth == 0:
                    found_open = True
                    brace_depth = 1
                i += 1
                continue

            if ch == "{":
                brace_depth += 1
            elif ch == "}":
                brace_depth -= 1
                if brace_depth == 0:
                    return line_idx + 1
            i += 1

        if next_line_mode is not None:
            mode = next_line_mode
        if not found_open and (line_idx - start_idx) >= 4:
            return None

    return None


def _extract_js_ts(lines: list[str]) -> list[dict[str, object]]:
    symbols: list[dict[str, object]] = []
    mode_stack: list[str] = ["normal"]
    expr_depths: list[int] = []

    for idx, line in enumerate(lines):
        at_top_level = mode_stack[-1] == "normal"
        if at_top_level:
            for kind, pat in _JS_DECL_PATTERNS:
                m = pat.match(line)
                if m:
                    symbols.append(
                        {
                            "kind": kind,
                            "name": m.group(1),
                            "start_line": idx + 1,
                            "end_line": _scan_c_like_end_line(lines, idx),
                            "signature": _make_sig(line),
                        }
                    )
                    break

        # Advance multi-line lexical state so comments/template blocks do not emit fake symbols.
        i = 0
        n = len(line)
        while i < n:
            mode = mode_stack[-1]
            ch = line[i]
            nxt = line[i + 1] if i + 1 < n else ""
            if mode == "block_comment":
                if ch == "*" and nxt == "/":
                    mode_stack.pop()
                    i += 2
                else:
                    i += 1
            elif mode in ("single", "double"):
                if ch == "\\":
                    i += 2
                elif (mode == "single" and ch == "'") or (mode == "double" and ch == '"'):
                    mode_stack.pop()
                    i += 1
                else:
                    i += 1
            elif mode == "template":
                if ch == "\\":
                    i += 2
                elif ch == "$" and nxt == "{":
                    mode_stack.append("template_expr")
                    expr_depths.append(1)
                    i += 2
                elif ch == "`":
                    mode_stack.pop()
                    i += 1
                else:
                    i += 1
            else:
                if ch == "/" and nxt == "/":
                    break
                if ch == "/" and nxt == "*":
                    mode_stack.append("block_comment")
                    i += 2
                elif ch == "'":
                    mode_stack.append("single")
                    i += 1
                elif ch == '"':
                    mode_stack.append("double")
                    i += 1
                elif ch == "`":
                    mode_stack.append("template")
                    i += 1
                elif mode == "template_expr":
                    if ch == "{":
                        expr_depths[-1] += 1
                    elif ch == "}":
                        expr_depths[-1] -= 1
                        if expr_depths[-1] == 0:
                            expr_depths.pop()
                            mode_stack.pop()
                    i += 1
                else:
                    i += 1
    return symbols


def _extract_ps1(lines: list[str]) -> list[dict[str, object]]:
    symbols: list[dict[str, object]] = []
    mode = "normal"

    for idx, line in enumerate(lines):
        if mode == "here_single":
            if line.startswith("'@"):
                mode = "normal"
            continue
        if mode == "here_double":
            if line.startswith('"@'):
                mode = "normal"
            continue

        if mode == "normal":
            for kind, pat in _PS1_DECL_PATTERNS:
                m = pat.match(line)
                if m:
                    symbols.append(
                        {
                            "kind": kind,
                            "name": m.group(1),
                            "start_line": idx + 1,
                            "end_line": _scan_ps1_end_line(lines, idx),
                            "signature": _make_sig(line),
                        }
                    )
                    break

        i = 0
        n = len(line)
        next_line_mode: str | None = None
        while i < n:
            ch = line[i]
            nxt = line[i + 1] if i + 1 < n else ""
            if mode == "block_comment":
                if ch == "#" and nxt == ">":
                    mode = "normal"
                    i += 2
                else:
                    i += 1
            elif mode == "single":
                if ch == "'":
                    if nxt == "'":
                        i += 2
                    else:
                        mode = "normal"
                        i += 1
                else:
                    i += 1
            elif mode == "double":
                if ch == "`":
                    i += 2
                elif ch == '"':
                    if nxt == '"':
                        i += 2
                    else:
                        mode = "normal"
                        i += 1
                else:
                    i += 1
            else:
                if ch == "`":
                    i += 2
                elif ch == "<" and nxt == "#":
                    mode = "block_comment"
                    i += 2
                elif ch == "#":
                    break
                elif ch == "@" and nxt in ("'", '"') and not line[i + 2 :].strip():
                    next_line_mode = "here_single" if nxt == "'" else "here_double"
                    break
                elif ch == "'":
                    mode = "single"
                    i += 1
                elif ch == '"':
                    mode = "double"
                    i += 1
                else:
                    i += 1
        if next_line_mode is not None:
            mode = next_line_mode
    return symbols


def _extract_markdown(lines: list[str]) -> list[dict[str, object]]:
    headings: list[tuple[int, str, int, str]] = []
    fence_char: str | None = None
    fence_len = 0

    for idx, line in enumerate(lines, 1):
        if fence_char is not None:
            stripped = line.lstrip(" \t")
            indent = len(line) - len(stripped)
            if indent <= 3:
                run_len = 0
                while run_len < len(stripped) and stripped[run_len] == fence_char:
                    run_len += 1
                if run_len >= fence_len and not stripped[run_len:].strip():
                    fence_char = None
                    fence_len = 0
            continue

        fm = _MD_FENCE_OPEN_RE.match(line)
        if fm:
            marker, info = fm.group(1), fm.group(2)
            if not (marker[0] == "`" and "`" in info):
                fence_char = marker[0]
                fence_len = len(marker)
                continue

        hm = _MD_HEADING_RE.match(line)
        if hm:
            lvl = len(hm.group(1))
            title = hm.group(2).strip()
            if title:
                headings.append((lvl, title, idx, _make_sig(line)))

    total_lines = len(lines)
    symbols: list[dict[str, object]] = []
    for i, (lvl, title, start_line, sig) in enumerate(headings):
        end_line = total_lines
        for j in range(i + 1, len(headings)):
            if headings[j][0] <= lvl:
                end_line = headings[j][2] - 1
                break
        symbols.append(
            {
                "kind": f"h{lvl}",
                "name": title,
                "start_line": start_line,
                "end_line": max(start_line, end_line),
                "signature": sig,
            }
        )
    return symbols


def _extract_go(lines: list[str]) -> list[dict[str, object]]:
    symbols: list[dict[str, object]] = []
    for idx, line in enumerate(lines):
        for kind, pat in _GO_DECL_PATTERNS:
            m = pat.match(line)
            if not m:
                continue
            if kind == "function":
                recv, fn_name = m.group(1), m.group(2)
                name = f"{recv}.{fn_name}" if recv else fn_name
                eff_kind = "method" if recv else "function"
            else:
                name = m.group(1)
                eff_kind = kind
            symbols.append(
                {
                    "kind": eff_kind,
                    "name": name,
                    "start_line": idx + 1,
                    "end_line": _scan_c_like_end_line(lines, idx),
                    "signature": _make_sig(line),
                }
            )
            break
    return symbols


def _extract_rust(lines: list[str]) -> list[dict[str, object]]:
    symbols: list[dict[str, object]] = []
    for idx, line in enumerate(lines):
        for kind, pat in _RUST_DECL_PATTERNS:
            m = pat.match(line)
            if not m:
                continue
            symbols.append(
                {
                    "kind": kind,
                    "name": m.group(1).strip(),
                    "start_line": idx + 1,
                    "end_line": _scan_c_like_end_line(lines, idx),
                    "signature": _make_sig(line),
                }
            )
            break
    return symbols


def _extract_all_symbols(path: Path | str, text: str) -> tuple[str, list[dict[str, object]]]:
    ext = Path(path).suffix.lower()
    lines = _split_lines(text)
    if ext in _PY_EXTS:
        return _extract_python_ast(text, lines)
    if ext in _JS_EXTS:
        return "regex_js", _extract_js_ts(lines)
    if ext in _PS1_EXTS:
        return "regex_ps1", _extract_ps1(lines)
    if ext in _MD_EXTS:
        return "markdown", _extract_markdown(lines)
    if ext == ".go":
        return "regex_go", _extract_go(lines)
    if ext == ".rs":
        return "regex_rust", _extract_rust(lines)
    return "unsupported", []


def extract_outline(
    path: Path | str,
    text: str,
    *,
    max_symbols: int = DEFAULT_MAX_SYMBOLS,
) -> dict[str, object]:
    """Extract code/document symbol outline without external dependencies.
    Returns: {
        "parser": "python_ast" | "regex_python" | "regex_js" | "regex_ps1" | "markdown" | "regex_go" | "regex_rust" | "unsupported",
        "symbols": [{"kind": str, "name": str, "start_line": int, "end_line": int | None, "signature": str}],
        "truncated": bool,
    }
    """
    cap = max(1, min(MAX_OUTLINE_SYMBOLS, int(max_symbols or DEFAULT_MAX_SYMBOLS)))
    parser, symbols = _extract_all_symbols(path, text)
    truncated = len(symbols) > cap
    return {
        "parser": parser,
        "symbols": symbols[:cap],
        "truncated": truncated,
    }


def _format_symbol_loc(sym: dict[str, object]) -> str:
    start = sym["start_line"]
    end = sym.get("end_line")
    if end is not None:
        return f"{sym['name']} (L{start}-L{end})"
    return f"{sym['name']} (L{start})"


def resolve_symbol_range(
    path: Path | str,
    text: str,
    symbol: str,
) -> dict[str, object]:
    """Locate a unique symbol's line range (start_line, end_line) or raise ValueError with disambiguation/close-match hints."""
    query = (symbol or "").strip()
    if not query:
        raise ValueError("Symbol name must not be empty.")

    parser, symbols = _extract_all_symbols(path, text)
    if parser == "unsupported":
        raise ValueError(
            f"Symbol outline is not supported for '{Path(path).name}'; read by start_line/max_lines instead."
        )
    if not symbols:
        raise ValueError(f"No symbols found in '{Path(path).name}'.")

    q_fold = query.casefold()
    tiers = (
        [s for s in symbols if s["name"] == query],
        [s for s in symbols if str(s["name"]).rsplit(".", 1)[-1] == query],
        [s for s in symbols if str(s["name"]).casefold() == q_fold],
        [s for s in symbols if str(s["name"]).rsplit(".", 1)[-1].casefold() == q_fold],
    )
    for matches in tiers:
        if len(matches) == 1:
            hit = matches[0]
            return {
                "name": hit["name"],
                "kind": hit["kind"],
                "start_line": hit["start_line"],
                "end_line": hit["end_line"],
            }
        if len(matches) > 1:
            preview = ", ".join(_format_symbol_loc(s) for s in matches[:10])
            suffix = f" ... (+{len(matches) - 10} more)" if len(matches) > 10 else ""
            raise ValueError(
                f"Symbol {query!r} is ambiguous; pass the qualified name or line range. Candidates: {preview}{suffix}"
            )

    # No match: provide up to 5 close matches (case-insensitive).
    fold_to_names: dict[str, list[str]] = {}
    for s in symbols:
        full_name = str(s["name"])
        short_name = full_name.rsplit(".", 1)[-1]
        for candidate in (full_name, short_name):
            fold_to_names.setdefault(candidate.casefold(), []).append(full_name)
    close_folds = difflib.get_close_matches(q_fold, list(fold_to_names.keys()), n=5, cutoff=0.45)
    suggestions: list[str] = []
    seen_sugg: set[str] = set()
    for cf in close_folds:
        for orig_name in fold_to_names[cf]:
            if orig_name not in seen_sugg:
                seen_sugg.add(orig_name)
                suggestions.append(orig_name)
                if len(suggestions) >= 5:
                    break
        if len(suggestions) >= 5:
            break
    hint = f" Closest symbols: {', '.join(suggestions)}." if suggestions else ""
    raise ValueError(
        f"Symbol {query!r} not found in '{Path(path).name}'.{hint} Pass symbol='__outline__' to list available symbols."
    )


_DIFF_MAX_FILE_BYTES = 512 * 1024
_SUPPORTED_DIFF_EXTS = _PY_EXTS | _JS_EXTS | _PS1_EXTS | _MD_EXTS | {".go", ".rs"}
_HUNK_HEADER_RE = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@(.*)$")
_C_ESCAPE_BYTES = {
    "a": b"\a",
    "b": b"\b",
    "f": b"\f",
    "n": b"\n",
    "r": b"\r",
    "t": b"\t",
    "v": b"\v",
    "\\": b"\\",
    '"': b'"',
}


def _unquote_git_path(raw: str) -> str:
    """Decode Git C-style quoted paths (octal UTF-8 escapes) into a Unicode string."""
    s = raw.strip()
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        inner = s[1:-1]
        buf = bytearray()
        i = 0
        n = len(inner)
        while i < n:
            ch = inner[i]
            if ch == "\\" and i + 1 < n:
                nxt = inner[i + 1]
                if nxt in _C_ESCAPE_BYTES:
                    buf.extend(_C_ESCAPE_BYTES[nxt])
                    i += 2
                    continue
                if i + 3 < n and all("0" <= inner[i + k] <= "7" for k in (1, 2, 3)):
                    buf.append(int(inner[i + 1 : i + 4], 8))
                    i += 4
                    continue
            buf.extend(ch.encode("utf-8"))
            i += 1
        return buf.decode("utf-8", errors="replace")
    return s


def _parse_diff_hunks(diff_text: str) -> list[tuple[str, list[tuple[int, int, str]]]]:
    """Parse unified git diff into ordered (rel_path, [(hunk_start, hunk_end, ctx), ...])."""
    file_order: list[str] = []
    file_hunks: dict[str, list[tuple[int, int, str]]] = {}
    current_file: str | None = None
    is_binary = False

    for line in diff_text.splitlines():
        if line.startswith("diff --git "):
            current_file = None
            is_binary = False
            continue
        if line.startswith("Binary files ") or line == "GIT binary patch":
            is_binary = True
            current_file = None
            continue
        if line.startswith("+++ "):
            if is_binary:
                current_file = None
                continue
            unquoted = _unquote_git_path(line[4:])
            if unquoted == "/dev/null":
                current_file = None
                continue
            rel = unquoted[2:] if unquoted.startswith("b/") else unquoted
            rel = rel.replace("\\", "/").strip()
            if not rel:
                current_file = None
                continue
            current_file = rel
            if rel not in file_hunks:
                file_order.append(rel)
                file_hunks[rel] = []
            continue
        if current_file is not None and line.startswith("@@ "):
            m = _HUNK_HEADER_RE.match(line)
            if not m:
                continue
            start = int(m.group(1))
            count = int(m.group(2)) if m.group(2) is not None else 1
            ctx = m.group(3).strip()
            if start <= 0:
                continue
            end = start if count == 0 else (start + count - 1)
            file_hunks[current_file].append((start, end, ctx))

    return [(rel, file_hunks[rel]) for rel in file_order if file_hunks[rel]]


def _innermost_hunk_symbols(
    symbols: list[dict[str, object]],
    hunk_start: int,
    hunk_end: int,
    ctx: str,
) -> list[str]:
    """Return innermost overlapping symbol names for a hunk, or fallback hunk context."""
    overlapping: list[tuple[int, int, str]] = []
    for sym in symbols:
        s_start = int(sym["start_line"])
        raw_end = sym.get("end_line")
        s_end = int(raw_end) if raw_end is not None else s_start
        if s_start <= hunk_end and s_end >= hunk_start:
            overlapping.append((s_start, s_end, str(sym["name"])))

    if overlapping:
        innermost: list[str] = []
        for idx, (a_start, a_end, name) in enumerate(overlapping):
            is_outer = any(
                j != idx
                and a_start <= b_start
                and a_end >= b_end
                and (a_start < b_start or a_end > b_end)
                for j, (b_start, b_end, _) in enumerate(overlapping)
            )
            if not is_outer:
                innermost.append(name)
        if innermost:
            return innermost

    clean_ctx = ctx.strip()
    if clean_ctx:
        return [clean_ctx[:60]]
    return []


def summarize_diff_symbols(
    repo_dir: Path,
    diff_text: str,
    *,
    max_files: int = 15,
    max_entries: int = 40,
    max_chars: int = 1500,
) -> list[str]:
    """Map unified diff hunks to affected symbol/heading names using current checkout files.
    Zero subprocesses; skips deleted/binary/oversized (>512 KiB) files safely.
    Returns concise lines like 'backend/gemini_bridge/project_edit.py: make_edit, patch_at'.
    """
    if not diff_text or max_files <= 0 or max_entries <= 0 or max_chars <= 0:
        return []
    try:
        repo_root = Path(repo_dir).resolve()
        parsed_files = _parse_diff_hunks(diff_text)
        if not parsed_files:
            return []

        summary_lines: list[str] = []
        inspected_files = 0
        total_entries = 0
        used_chars = 0

        for rel_path, hunks in parsed_files:
            if inspected_files >= max_files or total_entries >= max_entries or used_chars >= max_chars:
                break
            rel_obj = Path(rel_path)
            if rel_obj.is_absolute() or ".." in rel_obj.parts:
                continue
            if rel_obj.suffix.lower() not in _SUPPORTED_DIFF_EXTS:
                continue

            inspected_files += 1
            candidate = Path(repo_dir) / rel_obj
            try:
                if candidate.is_symlink():
                    continue
                resolved = candidate.resolve()
                if not resolved.is_relative_to(repo_root):
                    continue
                if not candidate.is_file():
                    continue
                if candidate.stat().st_size > _DIFF_MAX_FILE_BYTES:
                    continue
                raw_bytes = candidate.read_bytes()
                if b"\x00" in raw_bytes[:8192]:
                    continue
                text = raw_bytes.decode("utf-8", errors="replace")
            except OSError:
                continue

            _, symbols = _extract_all_symbols(candidate, text)
            file_syms: list[str] = []
            seen_file_syms: set[str] = set()
            for h_start, h_end, ctx in hunks:
                for name in _innermost_hunk_symbols(symbols, h_start, h_end, ctx):
                    if name not in seen_file_syms:
                        seen_file_syms.add(name)
                        file_syms.append(name)

            if not file_syms:
                continue

            allowed_entries = max_entries - total_entries
            clipped_syms = file_syms[:allowed_entries]
            prefix = f"{rel_path}: "
            remaining = max_chars - used_chars
            if len(prefix) + len(clipped_syms[0]) > remaining:
                break

            kept: list[str] = []
            cur_len = len(prefix)
            for sym_name in clipped_syms:
                add_len = len(sym_name) if not kept else (2 + len(sym_name))
                if cur_len + add_len > remaining:
                    break
                kept.append(sym_name)
                cur_len += add_len

            if not kept:
                break

            line_out = prefix + ", ".join(kept)
            summary_lines.append(line_out)
            used_chars += len(line_out)
            total_entries += len(kept)

        return summary_lines
    except Exception:
        return []
