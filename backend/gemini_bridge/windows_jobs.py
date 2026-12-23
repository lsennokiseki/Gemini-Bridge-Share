"""Contain a Windows command and all descendants in a kill-on-close job."""
import base64
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import uuid

import win32api
import win32con
import win32event
import win32job

_MSIX_PS_VERSION_RE = re.compile(r"^Microsoft\.PowerShell_(\d+)\.(\d+)\.(\d+)\.(\d+)_", re.IGNORECASE)


def _is_store_alias_path(executable):
    if not executable:
        return False
    parent = os.path.dirname(os.path.abspath(executable)).casefold()
    return parent.endswith("\\microsoft\\windowsapps") or "\\microsoft\\windowsapps\\" in parent


def _resolve_windowsapps_pwsh():
    """Return the real MSIX pwsh.exe inside Program Files\\WindowsApps, bypassing AppExecLink."""
    roots = []
    for env_key in ("ProgramFiles", "ProgramW6432"):
        val = os.environ.get(env_key)
        if val:
            roots.append(Path(val) / "WindowsApps")
    seen = set()
    candidates = []
    for root in roots:
        key = str(root).casefold()
        if key in seen:
            continue
        seen.add(key)
        try:
            if not root.is_dir():
                continue
            for exe in root.glob("Microsoft.PowerShell_*/pwsh.exe"):
                pkg_name = exe.parent.name
                if "_neutral_" in pkg_name.casefold():
                    continue
                if not exe.is_file() or exe.stat().st_size <= 0:
                    continue
                m = _MSIX_PS_VERSION_RE.match(pkg_name)
                ver = tuple(int(g) for g in m.groups()) if m else (0, 0, 0, 0)
                arch_rank = 1 if "_x64__" in pkg_name.casefold() else 0
                candidates.append((ver, arch_rank, str(exe)))
        except OSError:
            continue
    if not candidates:
        return None
    candidates.sort(key=lambda item: (item[0], item[1]), reverse=True)
    return candidates[0][2]


def resolve_powershell_binary():
    """Prefer standalone pwsh 7, then unwrapped Store pwsh 7, then Windows PowerShell 5.1."""
    standalone_candidates = []
    for env_key in ("ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"):
        base = os.environ.get(env_key)
        if base:
            standalone_candidates.append(Path(base) / "PowerShell" / "7" / "pwsh.exe")
    for candidate in standalone_candidates:
        try:
            if candidate.is_file() and candidate.stat().st_size > 0:
                return str(candidate)
        except OSError:
            continue

    which_pwsh = shutil.which("pwsh")
    if which_pwsh:
        if not _is_store_alias_path(which_pwsh):
            return which_pwsh
        real_store_pwsh = _resolve_windowsapps_pwsh()
        if real_store_pwsh:
            return real_store_pwsh

    return shutil.which("powershell.exe") or which_pwsh


def environment():
    keys = ("SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "PATH", "TEMP", "TMP",
            "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES",
            "PROGRAMFILES(X86)", "PSMODULEPATH", "HOMEDRIVE", "HOMEPATH",
            "GITHUB_TOKEN", "GH_TOKEN")
    env = {key: os.environ[key] for key in keys if key in os.environ}
    return env | {"PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"}


def powershell_job(command):
    binary = resolve_powershell_binary()
    if not binary:
        raise FileNotFoundError("PowerShell is required to run commands.")
    name = "GeminiBridge-" + uuid.uuid4().hex
    stopping = win32event.CreateEvent(None, True, False, name + "-stopping")
    python = sys.executable.replace("'", "''")
    # Store execution aliases can start pwsh through a broker outside the
    # launcher's job. Enrol the interpreter identified by its own $PID first.
    payload = base64.b64encode(command.encode("utf-8")).decode("ascii")
    script = (
        f"& '{python}' -I -m gemini_bridge.windows_jobs --join-shell {name} $PID\n"
        "if (!$? -or $LASTEXITCODE -ne 0) { [Console]::Error.WriteLine('Cannot supervise PowerShell.'); exit 125 }\n"
        "[Console]::OutputEncoding = $OutputEncoding = [Text.UTF8Encoding]::new($false)\n"
        f"$source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('{payload}'))\n"
        "$global:LASTEXITCODE = 0\n"
        ". ([ScriptBlock]::Create($source))\n"
        "$__gb_ok = $?\n"
        "$__gb_code = $LASTEXITCODE\n"
        "if (!$__gb_ok) { if ($__gb_code -and $__gb_code -ne 0) { exit $__gb_code }; exit 1 }\n"
        "if ($__gb_code -and $__gb_code -ne 0) { exit $__gb_code }"
    )
    argv = [binary, "-NoProfile", "-NonInteractive", "-InputFormat", "None", "-Command", script]
    if os.path.basename(binary).casefold() == "pwsh.exe":
        # A Store shell can start in a different job hierarchy from its launcher.
        # Assign the shell at creation and keep its descendants in that tree.
        job = create_kill_on_close_job(name)
        return PowerShellJob(job, stopping), [
            sys.executable, "-I", "-m", "gemini_bridge.windows_shell", name, *argv,
        ]
    job, wrapped = contained(argv, name)
    return PowerShellJob(job, stopping), wrapped


class PowerShellJob:
    def __init__(self, job, stopping):
        self.job = job
        self.stopping = stopping

    def terminate(self):
        # Close admission before termination, including during broker startup.
        win32event.SetEvent(self.stopping)
        win32job.TerminateJobObject(self.job, 1)

    def active_processes(self):
        info = win32job.QueryInformationJobObject(self.job, win32job.JobObjectBasicAccountingInformation)
        return info["ActiveProcesses"]

    def close(self):
        self.job.Close()
        self.stopping.Close()


def join_shell(name, pid):
    job = win32job.OpenJobObject(win32job.JOB_OBJECT_ASSIGN_PROCESS | win32job.JOB_OBJECT_QUERY, False, name)
    gate = win32event.OpenEvent(win32con.SYNCHRONIZE, False, name + "-stopping")
    process = win32api.OpenProcess(
        win32con.PROCESS_SET_QUOTA | win32con.PROCESS_TERMINATE | win32con.PROCESS_QUERY_INFORMATION, False, pid
    )
    try:
        if not win32job.IsProcessInJob(process, job):
            win32job.AssignProcessToJobObject(job, process)
        if not win32job.IsProcessInJob(process, job) or win32event.WaitForSingleObject(gate, 0) != win32event.WAIT_TIMEOUT:
            raise RuntimeError("PowerShell job is stopping or membership could not be verified.")
    finally:
        process.Close()
        gate.Close()
        job.Close()


def create_kill_on_close_job(name):
    job = win32job.CreateJobObject(None, name)
    info_class = win32job.JobObjectExtendedLimitInformation
    limits = win32job.QueryInformationJobObject(job, info_class)
    limits["BasicLimitInformation"]["LimitFlags"] |= win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    win32job.SetInformationJobObject(job, info_class, limits)
    return job


def contained(argv, name=None):
    name = name or "GeminiBridge-" + uuid.uuid4().hex
    job = create_kill_on_close_job(name)
    # This trusted child joins the job before it starts any user code. If the
    # parent closes its handle during startup, opening the job fails closed.
    return job, [sys.executable, "-I", "-m", "gemini_bridge.windows_jobs", name, *argv]


if __name__ == "__main__":
    if sys.argv[1] == "--join-shell":
        join_shell(sys.argv[2], int(sys.argv[3]))
        sys.exit(0)
    handle = win32job.OpenJobObject(win32job.JOB_OBJECT_ASSIGN_PROCESS, False, sys.argv[1])
    win32job.AssignProcessToJobObject(handle, win32api.GetCurrentProcess())
    handle.Close()
    extra = {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)} if os.name == "nt" else {}
    sys.exit(subprocess.call(sys.argv[2:], stdin=subprocess.DEVNULL, **extra))
