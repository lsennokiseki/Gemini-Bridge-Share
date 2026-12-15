"""Launch PowerShell 7 with its own Windows job and inherited desktop-app policy."""
from contextlib import ExitStack
import ctypes
from ctypes import wintypes
import msvcrt
import os
import shutil
import subprocess
import sys

import win32api
import win32con
import win32event
import win32job
import win32process


class StartupInfoEx(ctypes.Structure):
    _fields_ = [
        ("cb", wintypes.DWORD), ("lpReserved", wintypes.LPWSTR),
        ("lpDesktop", wintypes.LPWSTR), ("lpTitle", wintypes.LPWSTR),
        ("dwX", wintypes.DWORD), ("dwY", wintypes.DWORD),
        ("dwXSize", wintypes.DWORD), ("dwYSize", wintypes.DWORD),
        ("dwXCountChars", wintypes.DWORD), ("dwYCountChars", wintypes.DWORD),
        ("dwFillAttribute", wintypes.DWORD), ("dwFlags", wintypes.DWORD),
        ("wShowWindow", wintypes.WORD), ("cbReserved2", wintypes.WORD),
        ("lpReserved2", ctypes.c_void_p), ("hStdInput", wintypes.HANDLE),
        ("hStdOutput", wintypes.HANDLE), ("hStdError", wintypes.HANDLE),
        ("lpAttributeList", ctypes.c_void_p),
    ]


class ProcessInfo(ctypes.Structure):
    _fields_ = [
        ("hProcess", wintypes.HANDLE), ("hThread", wintypes.HANDLE),
        ("dwProcessId", wintypes.DWORD), ("dwThreadId", wintypes.DWORD),
    ]


HANDLE_LIST = 0x20002
JOB_LIST = 0x2000D
DESKTOP_APP_POLICY = 0x20012
DISABLE_PROCESS_TREE_BREAKAWAY = 2
EXTENDED_STARTUPINFO_PRESENT = 0x80000
CREATE_SUSPENDED = 0x00000004


def check(success):
    if not success:
        raise ctypes.WinError(ctypes.get_last_error())


def _spawn_process(kernel, job, streams, argv, *, use_job_list=True, use_desktop_app_policy=True):
    """Spawn argv with inherited stdio handles and job containment."""
    attributes = [
        (HANDLE_LIST, (wintypes.HANDLE * 3)(*streams)),
    ]
    if use_job_list:
        attributes.append((JOB_LIST, wintypes.HANDLE(int(job))))
    if use_desktop_app_policy:
        attributes.append((DESKTOP_APP_POLICY, wintypes.DWORD(DISABLE_PROCESS_TREE_BREAKAWAY)))

    size = ctypes.c_size_t()
    kernel.InitializeProcThreadAttributeList(None, len(attributes), 0, ctypes.byref(size))
    if not size.value:
        raise ctypes.WinError(ctypes.get_last_error())
    buf = ctypes.create_string_buffer(size.value)
    check(kernel.InitializeProcThreadAttributeList(buf, len(attributes), 0, ctypes.byref(size)))
    try:
        for key, value in attributes:
            check(kernel.UpdateProcThreadAttribute(
                buf, 0, key, ctypes.byref(value), ctypes.c_size_t(ctypes.sizeof(value)), None, None,
            ))
        startup = StartupInfoEx()
        startup.cb = ctypes.sizeof(startup)
        startup.dwFlags = subprocess.STARTF_USESTDHANDLES
        startup.hStdInput, startup.hStdOutput, startup.hStdError = streams
        startup.lpAttributeList = ctypes.addressof(buf)
        process = ProcessInfo()
        flags = EXTENDED_STARTUPINFO_PRESENT | subprocess.CREATE_NO_WINDOW
        if not use_job_list:
            flags |= CREATE_SUSPENDED
        command = ctypes.create_unicode_buffer(subprocess.list2cmdline(argv))
        check(kernel.CreateProcessW(
            wintypes.LPCWSTR(argv[0]), command, None, None, True,
            flags, None, None, ctypes.byref(startup), ctypes.byref(process),
        ))
    finally:
        kernel.DeleteProcThreadAttributeList(buf)

    if not use_job_list:
        try:
            win32job.AssignProcessToJobObject(job, process.hProcess)
            win32process.ResumeThread(process.hThread)
        except BaseException:
            try:
                win32process.TerminateProcess(process.hProcess, 1)
            except OSError:
                pass
            win32api.CloseHandle(process.hThread)
            win32api.CloseHandle(process.hProcess)
            raise
    return process


def _is_store_app_alias(executable):
    """Return True when executable points to a Windows Store AppExecLink alias."""
    if not executable:
        return False
    parent = os.path.dirname(os.path.abspath(executable)).casefold()
    return parent.endswith("\\microsoft\\windowsapps") or "\\microsoft\\windowsapps\\" in parent


def _build_attempts(argv):
    """Build spawn attempts, bypassing Store pwsh.exe AppExecLink before it taints the job."""
    fallback_ps = None
    if argv and os.path.basename(argv[0]).casefold() == "pwsh.exe":
        candidate = shutil.which("powershell.exe")
        if candidate and os.path.abspath(candidate).casefold() != os.path.abspath(argv[0]).casefold():
            fallback_ps = candidate

    if fallback_ps and _is_store_app_alias(argv[0]):
        # Store AppExecLink pwsh.EXE fails intermittently under concurrent JOB_LIST spawns
        # and leaves the passed JobObject unusable for subsequent fallback attempts.
        ps_argv = [fallback_ps, *argv[1:]]
        return [
            (ps_argv, True, False),
            (ps_argv, False, False),
        ]

    attempts = [
        (list(argv), True, True),
        (list(argv), True, False),
        (list(argv), False, False),
    ]
    if fallback_ps:
        ps_argv = [fallback_ps, *argv[1:]]
        attempts.extend([
            (ps_argv, True, False),
            (ps_argv, False, False),
        ])
    return attempts


def _format_os_error(exc, argv):
    cmdline = subprocess.list2cmdline(argv)
    if len(cmdline) > 400:
        cmdline = cmdline[:400] + "..."
    winerror = getattr(exc, "winerror", None)
    errno = getattr(exc, "errno", None)
    detail = f"{exc} (winerror={winerror}, executable={argv[0]!r}, cwd={os.getcwd()!r}, command_line={cmdline!r})"
    err_cls = PermissionError if winerror == 5 else OSError
    err = err_cls(errno, detail, None, winerror)
    return err


def run(name, argv):
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    with ExitStack() as cleanup:
        job = win32job.OpenJobObject(win32job.JOB_OBJECT_ASSIGN_PROCESS, False, name)
        cleanup.callback(job.Close)
        owner = win32api.GetCurrentProcess()
        streams = []
        for stream in (sys.stdin, sys.stdout, sys.stderr):
            handle = win32api.DuplicateHandle(
                owner, msvcrt.get_osfhandle(stream.fileno()), owner, 0, True, win32con.DUPLICATE_SAME_ACCESS,
            )
            cleanup.callback(handle.Close)
            streams.append(int(handle))

        attempts = _build_attempts(argv)

        process = None
        last_exc = None
        last_argv = list(argv)
        for attempt_argv, use_job_list, use_desktop_app_policy in attempts:
            last_argv = attempt_argv
            try:
                process = _spawn_process(
                    kernel, job, streams, attempt_argv,
                    use_job_list=use_job_list,
                    use_desktop_app_policy=use_desktop_app_policy,
                )
                break
            except (OSError, win32job.error) as exc:
                last_exc = exc
                if getattr(exc, "winerror", None) != 5:
                    raise _format_os_error(exc, attempt_argv) from exc
        if process is None:
            raise _format_os_error(last_exc, last_argv) from last_exc

        win32api.CloseHandle(process.hThread)
        cleanup.callback(win32api.CloseHandle, process.hProcess)
        win32event.WaitForSingleObject(process.hProcess, win32event.INFINITE)
        return win32process.GetExitCodeProcess(process.hProcess)


if __name__ == "__main__":
    sys.exit(run(sys.argv[1], sys.argv[2:]))
