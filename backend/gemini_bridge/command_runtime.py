"""Run owner-approved local development commands and track their process sessions."""
import asyncio
from collections import OrderedDict
from dataclasses import dataclass, field
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import time
from typing import Annotated
import uuid

import anyio
from mcp.types import ToolAnnotations
from pydantic import BaseModel, Field

from .command_cancellation import CommandCancellation
from .command_policy import command_prefix
from .output_compact import (
    MAX_COMPACT_OUTPUT_CHARS,
    clean_terminal_output,
    compact_command_output,
    infer_exec_failure_hint,
)
from .permission_scope import Scope
from .powershell_guard import detect_powershell_backtick_risk
from .secret_redactor import redact_text, safe_trim_tail

ACTIONS = {"run_command", "command_status", "stop_command"}
MAX_ACTIVE = 48
MAX_HISTORY = 512
MAX_HISTORY_PER_CID = 96
LOG_LIMIT = 64_000


async def signal_tree(pid, sig):
    try:
        os.killpg(pid, sig)
    except ProcessLookupError:
        pass
    if sys.platform.startswith("linux") and (pkill := shutil.which("pkill")):
        command = await asyncio.create_subprocess_exec(
            pkill, "-" + sig.name[3:], "-s", str(pid),
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
        )
        await command.wait()


class CommandResult(BaseModel):
    job_id: str
    project: str
    cwd: str
    state: str
    exit_code: int | None
    stdout_tail: str
    stderr_tail: str
    elapsed_seconds: float
    compacted: bool = False
    hint: str | None = None


def _slice_stream(
    buf: bytearray,
    total: int,
    sent: int,
    tail_bytes: int,
    *,
    incremental: bool,
) -> tuple[bytes, int, int]:
    """Return (chunk_bytes, omitted_bytes, new_sent) for stdout/stderr delivery."""
    eff_total = max(total, len(buf))
    if not incremental:
        chunk = bytes(buf[-tail_bytes:])
        return chunk, 0, eff_total
    unread = max(0, eff_total - sent)
    if unread == 0:
        return b"", 0, eff_total
    take = min(unread, len(buf), tail_bytes)
    omitted = max(0, unread - take)
    return bytes(buf[-take:]) if take > 0 else b"", omitted, eff_total


def _prepend_omitted_notice(text: str, omitted: int) -> str:
    if omitted <= 0:
        return text
    notice = f"...[omitted {omitted} bytes of earlier new output; pass incremental=false for full tail]..."
    return f"{notice}\n{text}" if text else notice


@dataclass
class Job:
    id: str
    cid: str
    project: str
    cwd: Path
    proc: asyncio.subprocess.Process
    started: float = field(default_factory=time.monotonic)
    stdout: bytearray = field(default_factory=bytearray)
    stderr: bytearray = field(default_factory=bytearray)
    done: asyncio.Event = field(default_factory=asyncio.Event)
    finished: float | None = None
    stop_reason: str | None = None
    windows_job: object | None = None
    command_preview: str = ""
    state_dir: Path | None = None
    stdout_total: int = 0
    stderr_total: int = 0
    stdout_sent: int = 0
    stderr_sent: int = 0
    compact_reported_state: tuple[int, int, str] | None = None

    def status_fields(self):
        state = "running"
        if self.done.is_set():
            state = self.stop_reason or ("succeeded" if self.proc.returncode == 0 else "failed")
        exit_code = self.proc.returncode if self.done.is_set() else None
        elapsed = round((self.finished or time.monotonic()) - self.started, 3)
        return state, exit_code, elapsed

    def result(
        self,
        tail_bytes: int = 8000,
        *,
        compact: bool = False,
        incremental: bool = False,
    ) -> CommandResult:
        state, exit_code, elapsed = self.status_fields()
        eff_out_total = max(self.stdout_total, len(self.stdout))
        eff_err_total = max(self.stderr_total, len(self.stderr))
        if compact:
            cur_sig = (eff_out_total, eff_err_total, state)
            if incremental and self.compact_reported_state == cur_sig:
                return CommandResult(
                    job_id=self.id, project=self.project, cwd=str(self.cwd), state=state,
                    exit_code=exit_code, stdout_tail="", stderr_tail="",
                    elapsed_seconds=elapsed, compacted=False, hint=None,
                )
            if not incremental or self.done.is_set():
                raw_out = self.stdout.decode("utf-8", "replace")
                raw_err = self.stderr.decode("utf-8", "replace")
                out_omit = err_omit = 0
                new_out_sent, new_err_sent = eff_out_total, eff_err_total
                hint = (infer_exec_failure_hint(exit_code, raw_out, raw_err) or None) if exit_code not in (None, 0) else None
            else:
                out_bytes, out_omit, new_out_sent = _slice_stream(
                    self.stdout, self.stdout_total, self.stdout_sent, tail_bytes, incremental=True,
                )
                err_bytes, err_omit, new_err_sent = _slice_stream(
                    self.stderr, self.stderr_total, self.stderr_sent, tail_bytes, incremental=True,
                )
                raw_out = out_bytes.decode("utf-8", "replace")
                raw_err = err_bytes.decode("utf-8", "replace")
                hint = None
            self.stdout_sent = new_out_sent
            self.stderr_sent = new_err_sent
            self.compact_reported_state = cur_sig
            red_out = redact_text(raw_out, state_dir=self.state_dir, mode="runtime")
            red_err = redact_text(raw_err, state_dir=self.state_dir, mode="runtime")
            eff_code = exit_code if exit_code is not None else 0
            comp = compact_command_output(
                red_out, red_err, exit_code=eff_code, max_chars=MAX_COMPACT_OUTPUT_CHARS
            )
            if comp["compacted"]:
                return CommandResult(
                    job_id=self.id, project=self.project, cwd=str(self.cwd), state=state,
                    exit_code=exit_code,
                    stdout_tail=_prepend_omitted_notice(str(comp["summary"]), out_omit + err_omit),
                    stderr_tail="",
                    elapsed_seconds=elapsed, compacted=True, hint=hint,
                )
            out = _prepend_omitted_notice(safe_trim_tail(clean_terminal_output(red_out), tail_bytes), out_omit)
            err = _prepend_omitted_notice(safe_trim_tail(clean_terminal_output(red_err), tail_bytes), err_omit)
            return CommandResult(
                job_id=self.id, project=self.project, cwd=str(self.cwd), state=state,
                exit_code=exit_code,
                stdout_tail=out, stderr_tail=err,
                elapsed_seconds=elapsed, compacted=False, hint=hint,
            )
        out_bytes, out_omit, new_out_sent = _slice_stream(
            self.stdout, self.stdout_total, self.stdout_sent, tail_bytes, incremental=incremental,
        )
        err_bytes, err_omit, new_err_sent = _slice_stream(
            self.stderr, self.stderr_total, self.stderr_sent, tail_bytes, incremental=incremental,
        )
        self.stdout_sent = new_out_sent
        self.stderr_sent = new_err_sent
        if incremental and out_bytes == b"" and err_bytes == b"":
            return CommandResult(
                job_id=self.id, project=self.project, cwd=str(self.cwd), state=state,
                exit_code=exit_code, stdout_tail="", stderr_tail="",
                elapsed_seconds=elapsed, compacted=False, hint=None,
            )
        raw_out = out_bytes.decode("utf-8", "replace")
        raw_err = err_bytes.decode("utf-8", "replace")
        hint = (infer_exec_failure_hint(exit_code, raw_out, raw_err) or None) if exit_code not in (None, 0) else None
        out = _prepend_omitted_notice(
            clean_terminal_output(redact_text(raw_out, state_dir=self.state_dir, mode="runtime")), out_omit,
        )
        err = _prepend_omitted_notice(
            clean_terminal_output(redact_text(raw_err, state_dir=self.state_dir, mode="runtime")), err_omit,
        )
        return CommandResult(
            job_id=self.id, project=self.project, cwd=str(self.cwd), state=state,
            exit_code=exit_code,
            stdout_tail=out, stderr_tail=err,
            elapsed_seconds=elapsed, compacted=False, hint=hint,
        )


class CommandJobs:
    def __init__(self, state_dir: Path | None = None):
        self.jobs = OrderedDict()
        self.starting = 0
        self.state_dir = state_dir

    def lookup(self, job_id, cid):
        job = self.jobs.get(job_id)
        if job is None or job.cid != cid:
            raise PermissionError("Unknown command job for this connection.")
        return job

    async def run(self, command, cwd, cid, project, timeout, background, bind_job=None, *, compact: bool = False):
        active = self.starting + sum(not job.done.is_set() for job in self.jobs.values())
        if active >= MAX_ACTIVE:
            raise ValueError("Too many commands are running. Stop a job and retry.")
        await anyio.lowlevel.checkpoint_if_cancelled()
        self.starting += 1
        job = None
        try:
            try:
                env = {key: os.environ[key] for key in (
                    "HOME", "PATH", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR",
                    "GITHUB_TOKEN", "GH_TOKEN",
                ) if key in os.environ}
                argv = ["/bin/sh", "-c", command]
                options = {"start_new_session": True}
                handle = None
                if os.name == "nt":
                    from . import windows_jobs
                    handle, argv = windows_jobs.powershell_job(command)
                    options = {
                        "creationflags": subprocess.CREATE_NEW_PROCESS_GROUP | getattr(subprocess, "CREATE_NO_WINDOW", 0)
                    }
                    env = windows_jobs.environment()
                # Register the spawned process even if cancellation arrives during startup.
                with anyio.CancelScope(shield=True):
                    try:
                        proc = await asyncio.create_subprocess_exec(
                            *argv, cwd=cwd, env=env, **options,
                            stdin=asyncio.subprocess.DEVNULL,
                            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
                        )
                    except BaseException:
                        if handle is not None:
                            handle.close()
                        raise
                    preview_text = command.strip().replace("\r", " ").replace("\n", " ")[:120]
                    job = Job(
                        uuid.uuid4().hex, cid, project, cwd, proc,
                        windows_job=handle, command_preview=preview_text,
                        state_dir=self.state_dir,
                    )
                    self.jobs[job.id] = job
                    asyncio.create_task(self.watch(job))
                    if bind_job:
                        try:
                            bind_job(lambda: self.stop(job, "interrupted"), lambda: job.status_fields()[0])
                        except Exception:
                            await self.stop(job)
                            raise
            finally:
                self.starting -= 1
            if not background:
                with anyio.move_on_after(timeout):
                    await job.done.wait()
            await anyio.lowlevel.checkpoint_if_cancelled()
            return job.result(compact=compact)
        except asyncio.CancelledError:
            if job is not None:
                with anyio.CancelScope(shield=True):
                    await self.stop(job)
            raise

    async def watch(self, job):
        async def capture(stream, buffer, total_attr: str):
            while chunk := await stream.read(8192):
                buffer.extend(chunk)
                setattr(job, total_attr, getattr(job, total_attr) + len(chunk))
                del buffer[:-LOG_LIMIT]

        drains = asyncio.gather(
            capture(job.proc.stdout, job.stdout, "stdout_total"),
            capture(job.proc.stderr, job.stderr, "stderr_total"),
        )
        try:
            while job.proc.returncode is None:
                await asyncio.sleep(.05)
            if job.windows_job is not None:
                job.windows_job.terminate()
                while job.windows_job.active_processes():
                    await asyncio.sleep(.03)
                await drains
                return
            await signal_tree(job.proc.pid, signal.SIGTERM)
            try:
                await asyncio.wait_for(asyncio.shield(drains), .5)
            except TimeoutError:
                await signal_tree(job.proc.pid, signal.SIGKILL)
                try:
                    await asyncio.wait_for(drains, .5)
                except TimeoutError:
                    pass
            else:
                await signal_tree(job.proc.pid, signal.SIGKILL)
        except asyncio.CancelledError:
            if job.windows_job is not None:
                job.stop_reason = "failed"
            raise
        except Exception as exc:
            if job.windows_job is None:
                raise
            job.stop_reason = "failed"
            err_bytes = str(exc).encode("utf-8", "replace")
            job.stderr.extend(err_bytes)
            job.stderr_total += len(err_bytes)
        finally:
            if job.windows_job is not None:
                job.windows_job.close()
            job.finished = time.monotonic()
            job.done.set()
            self._prune_finished()

    def _prune_finished(self):
        per_cid = {}
        for key, value in reversed(list(self.jobs.items())):
            if not value.done.is_set():
                continue
            count = per_cid.get(value.cid, 0)
            if count < MAX_HISTORY_PER_CID:
                per_cid[value.cid] = count + 1
            else:
                self.jobs.pop(key, None)
        finished = [key for key, value in self.jobs.items() if value.done.is_set()]
        for key in finished[:-MAX_HISTORY]:
            self.jobs.pop(key, None)

    async def stop(self, job, reason="cancelled"):
        if not job.done.is_set():
            if job.proc.returncode is None and job.stop_reason is None:
                job.stop_reason = reason
            if job.windows_job is not None:
                if job.proc.returncode is None:
                    job.windows_job.terminate()
                    # The launched process may still be starting the shell.
                    if job.proc.returncode is None:
                        try:
                            job.proc.kill()
                        except ProcessLookupError:
                            pass
                await asyncio.wait_for(job.done.wait(), 5)
                return job.result()
            await signal_tree(job.proc.pid, signal.SIGTERM)
            try:
                await asyncio.wait_for(job.done.wait(), 1)
            except TimeoutError:
                await signal_tree(job.proc.pid, signal.SIGKILL)
                await asyncio.wait_for(job.done.wait(), 3)
        return job.result()

    def list_for_project(
        self,
        project: str,
        cid: str,
        *,
        limit: int = 5,
        recent_seconds: float | None = None,
    ) -> list[dict]:
        now = time.monotonic()
        matched = []
        for job in sorted(self.jobs.values(), key=lambda j: j.started, reverse=True):
            if job.project != project or job.cid != cid:
                continue
            if recent_seconds is not None and job.done.is_set():
                if job.finished is None or (now - job.finished) > recent_seconds:
                    continue
            state, exit_code, elapsed = job.status_fields()
            matched.append({
                "job_id": job.id,
                "state": state,
                "exit_code": exit_code,
                "elapsed_seconds": elapsed,
                "command_preview": job.command_preview,
            })
            if len(matched) >= limit:
                break
        return matched

    async def shutdown(self):
        await asyncio.gather(*(self.stop(job) for job in list(self.jobs.values())
                               if not job.done.is_set()), return_exceptions=True)


def register_commands(ctx):
    jobs = CommandJobs(state_dir=getattr(ctx, "state", None))
    mcp = ctx.mcp
    mcp.command_cancellation = CommandCancellation()
    mcp.command_jobs = jobs

    def resolve(resolver, cid, action, arguments):
        if action != "run_command":
            job = jobs.lookup(arguments["job_id"], cid)
            return Scope(job.project, (), [], f"{action} {job.id}")
        command = arguments["command"]
        if not command.strip() or "\0" in command:
            raise ValueError("Provide a non-empty shell command without NUL characters.")
        if os.name == "nt":
            risky, reason = detect_powershell_backtick_risk(command)
            if risky:
                raise ValueError(reason)
        project, _, checkout = resolver.projects.select(arguments["project"], arguments["worktree"])
        cwd = resolver.projects.path(checkout, arguments["cwd"])
        if not cwd.is_dir() or resolver.owner(cwd) != project:
            raise PermissionError("Command working directory must belong to the registered project.")
        return Scope(project, ("command",), [str(cwd)], f"{action} · {cwd}"[:1800],
                     command_prefix=command_prefix(command))

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True, openWorldHint=True))
    async def run_command(command: Annotated[str, Field(min_length=1, max_length=12000)],
                          cwd: str = ".", timeout_seconds: Annotated[float, Field(gt=0, le=300)] = 60,
                          background: bool = False, project: str | None = None,
                          worktree: str | None = None, compact: bool = False) -> CommandResult:
        """Run an owner-approved local shell command in a local project directory (在本机项目目录运行终端命令、测试或构建脚本，需本机确认). The working directory is project-scoped; commands use the local OS account. On Windows, commands run in PowerShell (`pwsh` 7 when available, else Windows PowerShell 5.1)—avoid bash-only flags/heredocs (`head -n`, `rm -rf`, `grep`, `<<'EOF'`), and prefer `;` over `&&`/`||` unless sure PowerShell 7 is active. Keep `command` concise (hard limit 12,000 chars); for long or multi-line scripts, write a `.py`/`.ps1` file with `write_file` first and execute it instead of embedding large code inline. Use regular file and Git tools for those operations. For commands likely to run longer than ~20-30s (or dev servers), prefer background=true and wait in slices via command_status(job_id, wait_seconds=20). If a foreground call outlives the wait, use command_status or stop_command with job_id. Set compact=true for noisy test/build runs to return framework-aware high-signal output."""
        cid, scope, _ = ctx.current_call()
        return await jobs.run(command, Path(scope.targets[0]), cid, scope.project, timeout_seconds, background,
                              bind_job=getattr(ctx.mcp.permissions, "bind_job", None), compact=compact)

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=True, destructiveHint=False, openWorldHint=False))
    async def command_status(
        job_id: str,
        tail_bytes: Annotated[int, Field(ge=1, le=LOG_LIMIT)] = 8000,
        wait_seconds: Annotated[float, Field(ge=0, le=20)] = 0,
        compact: bool = False,
        incremental: bool = True,
    ) -> CommandResult:
        """Read new stdout and stderr since the previous status read (incremental by default), plus status and exit code. Pass incremental=false to re-read the full tail buffer, or wait_seconds (0..20) to wait up to that long for a running job to finish."""
        cid, _, _ = ctx.current_call()
        job = jobs.lookup(job_id, cid)
        if wait_seconds > 0 and not job.done.is_set():
            with anyio.move_on_after(wait_seconds):
                await job.done.wait()
        return job.result(tail_bytes, compact=compact, incremental=incremental)

    @mcp.tool(annotations=ToolAnnotations(readOnlyHint=False, destructiveHint=True, openWorldHint=False))
    async def stop_command(job_id: str) -> CommandResult:
        """Stop your command's local process session and retain its last output."""
        cid, _, _ = ctx.current_call()
        return await jobs.stop(jobs.lookup(job_id, cid))

    ctx.register_tools(ACTIONS, resolve)
    ctx.shutdown.append(jobs.shutdown)
