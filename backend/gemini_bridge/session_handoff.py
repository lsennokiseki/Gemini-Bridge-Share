"""Cross-conversation project handoff checkpoint tools backed by local SQLite."""

import json
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Annotated, Literal

from mcp.types import ToolAnnotations
from pydantic import Field

from .control_store import HANDOFF_MAX_BYTES
from .secret_redactor import redact_structure, redact_text, safe_trim_head


def _clean_list(items: list[str] | None) -> list[str]:
    if not items:
        return []
    return [item.strip() for item in items if isinstance(item, str) and item.strip()]


def _validate_report_path(report_path: str | None) -> str | None:
    if report_path is None:
        return None
    if not isinstance(report_path, str):
        raise ValueError("`report_path` must be a relative path string.")
    cleaned = report_path.strip()
    if not cleaned:
        return None
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in cleaned):
        raise ValueError("`report_path` must not contain control characters.")
    if ":" in cleaned or cleaned.startswith(("/", "\\")):
        raise ValueError("`report_path` must be a relative path inside the project (no drive letter or leading slash).")
    if PureWindowsPath(cleaned).is_absolute() or PurePosixPath(cleaned).is_absolute():
        raise ValueError("`report_path` must be a relative path inside the project.")
    parts = [part for part in cleaned.replace("\\", "/").split("/") if part]
    if not parts or all(part == "." for part in parts):
        raise ValueError("`report_path` must point to a file inside the project.")
    if ".." in parts:
        raise ValueError("`report_path` must not contain '..' path traversal segments.")
    if any(part.lower() == ".git" for part in parts):
        raise ValueError("`report_path` must not reference '.git' directories.")
    return cleaned


def add_handoff_tools(mcp, projects, *, state_dir: Path | str | None = None) -> None:
    """Register the project_handoff MCP tool for saving and resuming project checkpoints."""

    @mcp.tool(
        annotations=ToolAnnotations(
            readOnlyHint=False,
            destructiveHint=False,
            openWorldHint=False,
        )
    )
    def project_handoff(
        action: Literal["save", "read", "list", "close"],
        project: str | None = None,
        handoff_id: str | None = None,
        title: Annotated[str | None, Field(max_length=160)] = None,
        goal: Annotated[str | None, Field(max_length=1200)] = None,
        decisions: Annotated[list[str] | None, Field(max_length=20)] = None,
        completed: Annotated[list[str] | None, Field(max_length=30)] = None,
        next_steps: Annotated[list[str] | None, Field(max_length=20)] = None,
        blockers: Annotated[list[str] | None, Field(max_length=15)] = None,
        related_job_ids: Annotated[list[str] | None, Field(max_length=10)] = None,
        notes: Annotated[str | None, Field(max_length=2000)] = None,
        kind: Literal["handoff", "blocked", "done"] = "handoff",
        tests_run: Annotated[list[str] | None, Field(max_length=10)] = None,
        risks: Annotated[list[str] | None, Field(max_length=10)] = None,
        report_path: Annotated[str | None, Field(max_length=240)] = None,
    ) -> dict:
        """Save, read, list, or close a cross-chat project handoff checkpoint. NEVER call action='list' or 'read' when file_access_scope reports active_handoffs: 0. Only use when the user explicitly asks to save/resume/list a cross-chat handoff. Always pass explicit `project`."""
        cid, scope, _ = mcp.permissions.current_call()
        target_project = scope.project
        store = mcp.permissions.store
        jobs = getattr(mcp, "command_jobs", None)
        effective_state_dir = state_dir
        if effective_state_dir is None:
            store_path = getattr(store, "path", None)
            if store_path and str(store_path) != ":memory:":
                effective_state_dir = Path(store_path).parent

        if action == "save":
            clean_title = title.strip() if isinstance(title, str) else ""
            if not clean_title:
                raise ValueError("`save` requires a non-empty `title`.")
            if kind not in ("handoff", "blocked", "done"):
                raise ValueError(f"Unsupported handoff kind: {kind!r}")
            clean_goal = goal.strip() if isinstance(goal, str) and goal.strip() else None
            clean_decisions = _clean_list(decisions)
            clean_completed = _clean_list(completed)
            clean_next_steps = _clean_list(next_steps)
            clean_blockers = _clean_list(blockers)
            clean_job_ids = _clean_list(related_job_ids)
            clean_notes = notes.strip() if isinstance(notes, str) and notes.strip() else None
            clean_tests_run = _clean_list(tests_run)
            clean_risks = _clean_list(risks)
            clean_report_path = _validate_report_path(report_path)

            if not any([clean_goal, clean_completed, clean_next_steps, clean_blockers, clean_notes]):
                raise ValueError(
                    "`save` requires at least one of `goal`, `completed`, `next_steps`, `blockers`, or `notes`."
                )
            if kind == "blocked" and not clean_blockers:
                raise ValueError("`kind='blocked'` requires at least one item in `blockers`.")
            if kind == "done" and not clean_completed:
                raise ValueError("`kind='done'` requires at least one item in `completed`.")

            payload: dict = {"kind": kind}
            if clean_goal:
                payload["goal"] = clean_goal
            if clean_decisions:
                payload["decisions"] = clean_decisions
            if clean_completed:
                payload["completed"] = clean_completed
            if clean_next_steps:
                payload["next_steps"] = clean_next_steps
            if clean_blockers:
                payload["blockers"] = clean_blockers
            if clean_job_ids:
                payload["related_job_ids"] = clean_job_ids
            if clean_tests_run:
                payload["tests_run"] = clean_tests_run
            if clean_risks:
                payload["risks"] = clean_risks
            if clean_notes:
                payload["notes"] = clean_notes

            redacted_title = safe_trim_head(
                redact_text(clean_title, state_dir=effective_state_dir, mode="runtime"),
                160,
            )
            redacted_payload = redact_structure(payload, state_dir=effective_state_dir, mode="runtime")
            was_redacted = (redacted_title != clean_title[:160]) or (redacted_payload != payload)
            if clean_report_path:
                redacted_payload["report_path"] = clean_report_path

            encoded = json.dumps(redacted_payload, ensure_ascii=False).encode("utf-8")
            if len(encoded) > HANDOFF_MAX_BYTES:
                raise ValueError(f"Handoff payload exceeds {HANDOFF_MAX_BYTES} bytes; keep it concise.")
            result = store.save_handoff(
                target_project,
                cid,
                redacted_title,
                redacted_payload,
                handoff_id=handoff_id,
            )
            result["kind"] = kind
            if clean_report_path:
                result["report_path"] = clean_report_path
            if was_redacted:
                result["redacted"] = True
            return result

        if action == "read":
            recent_jobs = jobs.list_for_project(target_project, cid, limit=5) if jobs is not None else []
            return {
                "project": target_project,
                "handoff": store.read_handoff(target_project, handoff_id=handoff_id),
                "recent_changes": store.recent_project_changes(target_project, limit=20),
                "recent_jobs": recent_jobs,
            }

        if action == "list":
            recent_jobs = jobs.list_for_project(target_project, cid, limit=5) if jobs is not None else []
            return {
                "project": target_project,
                "handoffs": store.list_handoffs(target_project, limit=10),
                "recent_jobs": recent_jobs,
            }

        if action == "close":
            closed = store.close_handoff(target_project, handoff_id=handoff_id)
            return {
                "project": target_project,
                "closed_count": closed["closed_count"],
                "closed_ids": closed["closed_ids"],
            }

        raise ValueError(f"Unsupported handoff action: {action!r}")
