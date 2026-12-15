"""PowerShell backtick-corruption pre-flight guard (standard library only).

In PowerShell, backtick (`` ` ``) is the escape character inside ``"..."`` and ``@"..."@``.
Passing raw Markdown inline code (e.g. `` `auth.mode` ``, `` `README.md` ``) or triple-backtick
code fences inside double-quoted strings silently strips backticks and converts `` `a ``/`` `b ``/
`` `f ``/`` `n ``/`` `r ``/`` `t `` into control characters.
"""

from __future__ import annotations

import re

_PS_INLINE_CODE_RE = re.compile(
    r"(?<![A-Za-z0-9_`])`([^`\r\n\s](?:[^`\r\n]{0,118}[^`\r\n\s])?|[^`\r\n\s])`(?![A-Za-z0-9_`$])"
)
_PS_OPEN_INLINE_CODE_TAIL_RE = re.compile(
    r"(?<![A-Za-z0-9_`])`(?:[^`\r\n\s][^`\r\n]{0,118}[^`\r\n\s]|[^`\r\n\s])$"
)
_PS_POST_CLOSE_QUOTE_CHARS = set(" \t\r\n;|&),]}")


def _buf_has_open_inline_code_tail(buf: list[str]) -> bool:
    """Return True if the current line in `buf` ends with an open inline-code backtick span."""
    if not buf:
        return False
    tail = "".join(buf)
    nl = tail.rfind("\n")
    line = tail[nl + 1 :] if nl >= 0 else tail
    return bool(_PS_OPEN_INLINE_CODE_TAIL_RE.search(line))


def _scan_ps_double_quoted(text: str, start: int, segments: list[tuple[str, str]]) -> int:
    """Scan a PowerShell double-quoted string starting after its opening `\"`."""
    n = len(text)
    i = start
    buf: list[str] = []
    while i < n:
        ch = text[i]
        if ch == "`":
            run_end = i
            while run_end < n and text[run_end] == "`":
                run_end += 1
            run_len = run_end - i
            if run_len >= 3:
                buf.append("`" * run_len)
                i = run_end
                continue
            if run_len == 2:
                # Legitimate PowerShell escaped literal backtick (``)
                buf.append("\x01\x01")
                i = run_end
                continue
            # Single backtick followed by double quote:
            # If an inline-code backtick span is already open on this line and `"` ends
            # the argument/token (not followed by another `"` or inner text), treat `` `" ``
            # as a closing Markdown backtick + closing string quote rather than an escaped quote.
            if i + 1 < n and text[i + 1] == '"':
                after_quote = text[i + 2] if i + 2 < n else ""
                if (not after_quote or after_quote in _PS_POST_CLOSE_QUOTE_CHARS) and _buf_has_open_inline_code_tail(buf):
                    buf.append("`")
                    i += 2
                    break
                buf.append("\x01\x01")
                i += 2
                continue
            buf.append("`")
            i += 1
            continue
        if ch == '"':
            if i + 1 < n and text[i + 1] == '"':
                # PowerShell doubled double-quote escape ("")
                buf.append("\x01\x01")
                i += 2
                continue
            i += 1
            break
        if ch == "$" and i + 1 < n and text[i + 1] == "(":
            # Recurse into $(...) subexpression so nested quotes do not desync outer string
            i = _scan_ps_code(text, i + 2, segments, stop_at_rparen=True)
            buf.append("\x01")
            continue
        buf.append(ch)
        i += 1
    segments.append(("double-quoted string", "".join(buf)))
    return i


def _scan_ps_expandable_herestring(text: str, start: int, segments: list[tuple[str, str]]) -> int:
    """Scan a PowerShell expandable here-string (@\"...\\n\"@) starting after the opening newline."""
    n = len(text)
    i = start
    buf: list[str] = []
    at_line_start = True
    while i < n:
        if at_line_start and text.startswith('"@', i):
            i += 2
            break
        ch = text[i]
        if ch == "`":
            run_end = i
            while run_end < n and text[run_end] == "`":
                run_end += 1
            run_len = run_end - i
            if run_len >= 3:
                buf.append("`" * run_len)
                i = run_end
                at_line_start = False
                continue
            if run_len == 2:
                buf.append("\x01\x01")
                i = run_end
                at_line_start = False
                continue
            if i + 1 < n and text[i + 1] == '"':
                buf.append("\x01\x01")
                i += 2
                at_line_start = False
                continue
            buf.append("`")
            i += 1
            at_line_start = False
            continue
        buf.append(ch)
        at_line_start = ch == "\n"
        i += 1
    segments.append(('expandable here-string (@"..."@)', "".join(buf)))
    return i


def _scan_ps_code(
    text: str,
    start: int,
    segments: list[tuple[str, str]],
    *,
    stop_at_rparen: bool = False,
) -> int:
    """Lex PowerShell code to extract only double-quoted and expandable here-string segments."""
    n = len(text)
    i = start
    paren_depth = 0
    while i < n:
        ch = text[i]
        # Block comment <# ... #>
        if ch == "<" and i + 1 < n and text[i + 1] == "#":
            end_idx = text.find("#>", i + 2)
            i = n if end_idx < 0 else end_idx + 2
            continue
        # Single-line comment # ...
        if ch == "#":
            nl = text.find("\n", i + 1)
            i = n if nl < 0 else nl + 1
            continue
        # Here-strings: @'...\n'@ (literal) or @"...\n"@ (expandable)
        if ch == "@" and i + 1 < n and text[i + 1] in ("'", '"'):
            q = text[i + 1]
            j = i + 2
            while j < n and text[j] in (" ", "\t"):
                j += 1
            if j < n and text[j] == "\r":
                j += 1
            if j < n and text[j] == "\n":
                body_start = j + 1
                if q == "'":
                    # Single-quoted literal here-string: skip completely until line-start '@
                    k = body_start
                    at_ls = True
                    while k < n:
                        if at_ls and text.startswith("'@", k):
                            k += 2
                            break
                        at_ls = text[k] == "\n"
                        k += 1
                    i = k
                    continue
                i = _scan_ps_expandable_herestring(text, body_start, segments)
                continue
        # Single-quoted literal string '...'
        if ch == "'":
            i += 1
            while i < n:
                if text[i] == "'":
                    if i + 1 < n and text[i + 1] == "'":
                        i += 2
                        continue
                    i += 1
                    break
                i += 1
            continue
        # Double-quoted expandable string "..."
        if ch == '"':
            i = _scan_ps_double_quoted(text, i + 1, segments)
            continue
        if stop_at_rparen:
            if ch == "(":
                paren_depth += 1
            elif ch == ")":
                if paren_depth == 0:
                    return i + 1
                paren_depth -= 1
        i += 1
    return i


def detect_powershell_backtick_risk(command: str) -> tuple[bool, str]:
    """Detect unescaped Markdown backtick spans/code fences inside PowerShell double-quoted strings."""
    if not command or "`" not in command:
        return False, ""

    segments: list[tuple[str, str]] = []
    _scan_ps_code(command, 0, segments)

    for kind, seg in segments:
        if "```" in seg:
            return (
                True,
                f"Blocked PowerShell command containing an unescaped fenced code block (```) inside a {kind}. "
                "PowerShell treats backtick (`) as an escape character inside double-quoted strings and will "
                "silently corrupt Markdown/text. Use single-quoted literals ('...' or @'...'@), double backticks "
                "(``), or write the content to a file with write_file first and execute it via run_command.",
            )
        m = _PS_INLINE_CODE_RE.search(seg)
        if m:
            sample = m.group(0)
            if len(sample) > 48:
                sample = sample[:45] + "..."
            return (
                True,
                f"Blocked PowerShell command containing unescaped backticks ({sample}) inside a {kind}. "
                "PowerShell treats backtick (`) as an escape character inside \"...\" and @\"...\"@, which "
                "silently strips backticks or turns `a/`b/`f/`n/`r/`t into control characters. Use single-quoted "
                "literals ('...' or @'...'@), double backticks (``), or write the content to a file with "
                "write_file first and execute it via run_command.",
            )
    return False, ""
