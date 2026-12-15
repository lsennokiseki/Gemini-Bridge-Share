"""Cross-conversation project handoff checkpoint tools backed by local SQLite."""

import json
from typing import Annotated, Literal

from mcp.types import ToolAnnotations
from pydantic import Field

from .control_store import HANDOFF_MAX_BYTES


def _clean_list(items: list[str] | None) -> list[str]:
    if not items:
        return []
    return [item.strip() for item in items if isinstance(item, str) and item.strip()]


def add_handoff_tools(mcp, projects) -> None:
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
    ) -> dict:
        """Save, read, list, or close a concise cross-conversation project handoff checkpoint (跨对话项目断点交接单；仅在用户明确需要切换/续接长任务或显式要求保存交接时使用). Always pass explicit `project` in multi-project setups."""
        cid, scope, _ = mcp.permissions.current_call()
        target_project = scope.project
        store = mcp.permissions.store
        jobs = getattr(mcp, "command_jobs", None)

        if action == "save":
            clean_title = title.strip() if isinstance(title, str) else ""
            if not clean_title:
                raise ValueError("`save` requires a non-empty `title`.")
            clean_goal = goal.strip() if isinstance(goal, str) and goal.strip() else None
            clean_decisions = _clean_list(decisions)
            clean_completed = _clean_list(completed)
            clean_next_steps = _clean_list(next_steps)
            clean_blockers = _clean_list(blockers)
            clean_job_ids = _clean_list(related_job_ids)
            clean_notes = notes.strip() if isinstance(notes, str) and notes.strip() else None
            if not any([clean_goal, clean_completed, clean_next_steps, clean_notes]):
                raise ValueError("`save` requires at least one of `goal`, `completed`, `next_steps`, or `notes`.")
            payload: dict = {}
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
            if clean_notes:
                payload["notes"] = clean_notes
            encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            if len(encoded) > HANDOFF_MAX_BYTES:
                raise ValueError(f"Handoff payload exceeds {HANDOFF_MAX_BYTES} bytes; keep it concise.")
            return store.save_handoff(
                target_project,
                cid,
                clean_title,
                payload,
                handoff_id=handoff_id,
            )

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
