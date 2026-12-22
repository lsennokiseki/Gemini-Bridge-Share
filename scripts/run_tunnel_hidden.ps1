<#
.SYNOPSIS
    静默启动或平滑重启 Gemini Bridge 服务与隧道（固定隧道模式支持 -RestartMcpOnly 不断隧道仅重启 MCP 后端）。
#>

param(
    [string]$AppDataRoot = (Join-Path $env:LOCALAPPDATA "GeminiBridge"),
    [switch]$RestartMcpOnly,
    [switch]$RestartCloudflaredOnly,
    [switch]$InTaskWorker
)

$ErrorActionPreference = "Stop"

$ExePath = Join-Path $AppDataRoot "install\bin\gemini-bridge.exe"
$RuntimeJson = Join-Path $AppDataRoot "runtime.json"
$LogDir = Join-Path $AppDataRoot "logs"
$LogFile = Join-Path $LogDir "tunnel.log"
$PrevLogFile = Join-Path $LogDir "tunnel.prev.log"
$ErrLogFile = Join-Path $LogDir "tunnel.err.log"
$CfLogFile = Join-Path $LogDir "cloudflared.log"
$CfPrevLogFile = Join-Path $LogDir "cloudflared.prev.log"
$CfErrLogFile = Join-Path $LogDir "cloudflared.err.log"
$BridgePidFile = Join-Path $LogDir "bridge_serve.pid"
$CfPidFile = Join-Path $LogDir "cloudflared.pid"

function Resolve-CloudflaredPath {
    param([string]$ConfiguredPath = "")
    if ($ConfiguredPath -and (Test-Path $ConfiguredPath)) {
        return $ConfiguredPath
    }
    $cmd = Get-Command cloudflared -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path $cmd.Source)) {
        return $cmd.Source
    }
    $candidates = @(
        (Join-Path $env:ProgramFiles "cloudflared\cloudflared.exe"),
        (Join-Path ${env:ProgramFiles(x86)} "cloudflared\cloudflared.exe"),
        (Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\cloudflared.exe")
    )
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path $candidate)) {
            return $candidate
        }
    }
    return $null
}

function Rotate-LogIfLarge {
    param([string]$Path, [string]$PrevPath)
    if (Test-Path $Path) {
        $len = (Get-Item $Path).Length
        if ($len -ge 2MB) {
            try {
                Move-Item -Path $Path -Destination $PrevPath -Force -ErrorAction Stop
            } catch {}
        }
    }
}

function Get-LiveProcessByPidFile {
    param(
        [string]$PidFile,
        [string]$ExpectedName
    )
    if (-not (Test-Path $PidFile)) {
        return $null
    }
    try {
        $raw = (Get-Content -Path $PidFile -Raw -Encoding UTF8 -ErrorAction Stop).Trim()
        $parsedPid = 0
        if (-not [int]::TryParse($raw, [ref]$parsedPid) -or $parsedPid -le 0) {
            return $null
        }
        $proc = Get-Process -Id $parsedPid -ErrorAction SilentlyContinue
        if ($proc -and -not $proc.HasExited -and ($proc.ProcessName -ieq $ExpectedName)) {
            return $proc
        }
    } catch {}
    return $null
}

function Wait-PortReleased {
    param(
        [int]$Port,
        [int]$TimeoutMs = 3000
    )
    $deadline = (Get-Date).AddMilliseconds($TimeoutMs)
    while ((Get-Date) -lt $deadline) {
        $inUse = $false
        try {
            $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
            if ($conns) {
                $inUse = $true
            }
        } catch {
            $inUse = $false
        }
        if (-not $inUse) {
            return
        }
        Start-Sleep -Milliseconds 150
    }
}

function Stop-GeminiBridgeServe {
    param(
        [string]$PidFile,
        [int]$Port = 8765,
        [int]$GracefulWaitSeconds = 7,
        [int]$ForceWaitSeconds = 2,
        [string]$AppDataRoot = (Join-Path $env:LOCALAPPDATA "GeminiBridge")
    )
    $targetIds = New-Object 'System.Collections.Generic.HashSet[int]'
    $workerIds = New-Object 'System.Collections.Generic.HashSet[int]'
    $fromPidFile = Get-LiveProcessByPidFile -PidFile $PidFile -ExpectedName "gemini-bridge"
    if ($fromPidFile) {
        [void]$targetIds.Add([int]$fromPidFile.Id)
    }

    $allCimProcs = @()
    try {
        $allCimProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
        foreach ($cp in $allCimProcs) {
            if ($cp.Name -ieq "gemini-bridge.exe") {
                $cmdLine = [string]$cp.CommandLine
                if (($cmdLine -match '\bserve\b') -or (-not $fromPidFile)) {
                    [void]$targetIds.Add([int]$cp.ProcessId)
                }
            }
        }
    } catch {
        if (-not $fromPidFile) {
            Get-Process -Name "gemini-bridge" -ErrorAction SilentlyContinue | ForEach-Object {
                [void]$targetIds.Add([int]$_.Id)
            }
        }
    }

    # 来源 A: 读取 runtime.json 中的真实 worker pid
    $rtPath = Join-Path $AppDataRoot "runtime.json"
    if (Test-Path $rtPath) {
        try {
            $rtObj = Get-Content -Path $rtPath -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json
            if ($null -ne $rtObj.pid) {
                $rtPid = 0
                if ([int]::TryParse([string]$rtObj.pid, [ref]$rtPid) -and $rtPid -gt 0) {
                    $rtProc = Get-Process -Id $rtPid -ErrorAction SilentlyContinue
                    if ($rtProc -and -not $rtProc.HasExited -and ($rtProc.ProcessName -match '^(python|gemini-bridge)')) {
                        [void]$workerIds.Add($rtPid)
                    }
                }
            }
        } catch {}
    }

    # 来源 B: 从 Win32_Process 按 ParentProcessId 递归查找最多 3 层 python.exe 子孙进程
    if ($targetIds.Count -gt 0 -and $allCimProcs.Count -gt 0) {
        $frontier = New-Object 'System.Collections.Generic.HashSet[int]'
        foreach ($tid in $targetIds) { [void]$frontier.Add($tid) }
        for ($depth = 0; $depth -lt 3; $depth++) {
            if ($frontier.Count -eq 0) { break }
            $nextFrontier = New-Object 'System.Collections.Generic.HashSet[int]'
            foreach ($cp in $allCimProcs) {
                $ppid = [int]$cp.ParentProcessId
                if ($frontier.Contains($ppid)) {
                    $cid = [int]$cp.ProcessId
                    [void]$nextFrontier.Add($cid)
                    if ($cp.Name -ieq "python.exe") {
                        [void]$workerIds.Add($cid)
                    }
                }
            }
            $frontier = $nextFrontier
        }
    }

    # 来源 C: 兜底按监听端口查找孤儿 gemini-bridge / python 进程（防止外层 wrapper 已死、runtime.json 已删但端口仍被占用）
    try {
        $listenConns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
        foreach ($conn in $listenConns) {
            $ownerPid = [int]$conn.OwningProcess
            if ($ownerPid -le 0) { continue }
            $cp = $allCimProcs | Where-Object { [int]$_.ProcessId -eq $ownerPid } | Select-Object -First 1
            if ($cp) {
                $cmdLine = [string]$cp.CommandLine
                if ($cp.Name -ieq "gemini-bridge.exe") {
                    [void]$targetIds.Add($ownerPid)
                } elseif (($cp.Name -ieq "python.exe") -and ($cmdLine -match 'gemini[_-]bridge')) {
                    [void]$workerIds.Add($ownerPid)
                }
            }
        }
    } catch {}

    $allWatchIds = New-Object 'System.Collections.Generic.HashSet[int]'
    foreach ($id in $targetIds) { [void]$allWatchIds.Add($id) }
    foreach ($id in $workerIds) { [void]$allWatchIds.Add($id) }

    if ($allWatchIds.Count -gt 0) {
        $sentinelIds = if ($workerIds.Count -gt 0) { $workerIds } else { $targetIds }
        $logsDir = Join-Path $AppDataRoot "logs"
        if (-not (Test-Path $logsDir)) {
            New-Item -ItemType Directory -Path $logsDir -Force | Out-Null
        }
        $createdSentinels = New-Object 'System.Collections.Generic.List[string]'

        try {
            foreach ($sid in $sentinelIds) {
                $sPath = Join-Path $logsDir ".graceful-stop-$sid"
                try {
                    [System.IO.File]::WriteAllText($sPath, "")
                    $createdSentinels.Add($sPath)
                } catch {}
            }

            $deadline = (Get-Date).AddSeconds($GracefulWaitSeconds)
            while ((Get-Date) -lt $deadline) {
                $stillAlive = $false
                foreach ($id in $allWatchIds) {
                    $p = Get-Process -Id $id -ErrorAction SilentlyContinue
                    if ($p -and -not $p.HasExited) {
                        $stillAlive = $true
                        break
                    }
                }
                if (-not $stillAlive) {
                    break
                }
                Start-Sleep -Milliseconds 150
            }
        } finally {
            foreach ($sPath in $createdSentinels) {
                if (Test-Path $sPath) {
                    Remove-Item -Path $sPath -Force -ErrorAction SilentlyContinue
                }
            }
        }

        # 若超时仍有进程存活，执行原有回退强杀
        $anyRemaining = $false
        foreach ($id in $allWatchIds) {
            $p = Get-Process -Id $id -ErrorAction SilentlyContinue
            if ($p -and -not $p.HasExited) {
                $anyRemaining = $true
                break
            }
        }

        if ($anyRemaining) {
            foreach ($id in $targetIds) {
                try {
                    & taskkill.exe /PID $id /T 2>$null | Out-Null
                } catch {
                    Stop-Process -Id $id -ErrorAction SilentlyContinue
                }
            }

            $forceDeadline = (Get-Date).AddSeconds($ForceWaitSeconds)
            while ((Get-Date) -lt $forceDeadline) {
                $stillAlive = $false
                foreach ($id in $allWatchIds) {
                    $p = Get-Process -Id $id -ErrorAction SilentlyContinue
                    if ($p -and -not $p.HasExited) {
                        $stillAlive = $true
                        break
                    }
                }
                if (-not $stillAlive) {
                    break
                }
                Start-Sleep -Milliseconds 150
            }

            foreach ($id in $allWatchIds) {
                $p = Get-Process -Id $id -ErrorAction SilentlyContinue
                if ($p -and -not $p.HasExited) {
                    Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
                }
            }
        }

        Start-Sleep -Milliseconds 300
        Wait-PortReleased -Port $Port -TimeoutMs 3000
    }

    if (Test-Path $PidFile) {
        Remove-Item -Path $PidFile -Force -ErrorAction SilentlyContinue
    }
}

function Stop-CloudflaredProcess {
    param(
        [string]$PidFile,
        [int]$WaitSeconds = 3
    )
    $targetIds = New-Object 'System.Collections.Generic.HashSet[int]'
    $fromPidFile = Get-LiveProcessByPidFile -PidFile $PidFile -ExpectedName "cloudflared"
    if ($fromPidFile) {
        [void]$targetIds.Add([int]$fromPidFile.Id)
    }

    Get-Process -Name "cloudflared" -ErrorAction SilentlyContinue | ForEach-Object {
        [void]$targetIds.Add([int]$_.Id)
    }

    if ($targetIds.Count -gt 0) {
        foreach ($id in $targetIds) {
            try {
                & taskkill.exe /PID $id /T 2>$null | Out-Null
            } catch {
                Stop-Process -Id $id -ErrorAction SilentlyContinue
            }
        }

        $deadline = (Get-Date).AddSeconds($WaitSeconds)
        while ((Get-Date) -lt $deadline) {
            $stillAlive = $false
            foreach ($id in $targetIds) {
                $p = Get-Process -Id $id -ErrorAction SilentlyContinue
                if ($p -and -not $p.HasExited) {
                    $stillAlive = $true
                    break
                }
            }
            if (-not $stillAlive) {
                break
            }
            Start-Sleep -Milliseconds 150
        }

        foreach ($id in $targetIds) {
            $p = Get-Process -Id $id -ErrorAction SilentlyContinue
            if ($p -and -not $p.HasExited) {
                Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
            }
        }

        Start-Sleep -Milliseconds 300
    }

    if (Test-Path $PidFile) {
        Remove-Item -Path $PidFile -Force -ErrorAction SilentlyContinue
    }
}

function Wait-BridgeHealthz {
    param(
        [int]$Port,
        [int]$TimeoutSeconds = 10
    )
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $url = "http://127.0.0.1:$Port/healthz"
    while ((Get-Date) -lt $deadline) {
        try {
            $resp = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 2 -ErrorAction Stop
            if ($resp.StatusCode -eq 200 -and ([string]$resp.Content -match "ready")) {
                return $true
            }
        } catch {}
        Start-Sleep -Milliseconds 300
    }
    return $false
}

function Wait-PublicHealthz {
    param(
        [string]$Origin,
        [int]$TimeoutSeconds = 15
    )
    if (-not $Origin) { return $false }
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $url = "$($Origin.TrimEnd('/'))/healthz"
    while ((Get-Date) -lt $deadline) {
        try {
            $resp = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
            if ($resp.StatusCode -eq 200 -and ([string]$resp.Content -match "ready")) {
                return $true
            }
        } catch {}
        Start-Sleep -Milliseconds 500
    }
    return $false
}

function Show-BalloonNotification {
    param(
        [string]$Title,
        [string]$Message,
        [ValidateSet("Info", "Warning", "Error")]
        [string]$Level = "Info"
    )
    try {
        Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
        Add-Type -AssemblyName System.Drawing -ErrorAction Stop
        $icon = New-Object System.Windows.Forms.NotifyIcon
        $icon.Icon = switch ($Level) {
            "Error"   { [System.Drawing.SystemIcons]::Error }
            "Warning" { [System.Drawing.SystemIcons]::Warning }
            default   { [System.Drawing.SystemIcons]::Information }
        }
        $tipIcon = switch ($Level) {
            "Error"   { [System.Windows.Forms.ToolTipIcon]::Error }
            "Warning" { [System.Windows.Forms.ToolTipIcon]::Warning }
            default   { [System.Windows.Forms.ToolTipIcon]::Information }
        }
        $icon.Visible = $true
        $icon.ShowBalloonTip(5000, $Title, $Message, $tipIcon)
        Start-Sleep -Milliseconds 3500
        $icon.Dispose()
    } catch {}
}

$TunnelConfigPath = Join-Path $PSScriptRoot "tunnel.config.json"
$NamedTunnelEnabled = $false
$NamedTunnelName = ""
$NamedTunnelOrigin = ""
$NamedTunnelPort = 8765
$CfConfigPath = Join-Path $env:USERPROFILE ".cloudflared\config.yml"
$CfExeConfigured = ""

if (Test-Path $TunnelConfigPath) {
    try {
        $cfg = Get-Content $TunnelConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $enabledFlag = if ($null -ne $cfg.enabled) { [bool]$cfg.enabled } else { $true }
        if ($enabledFlag -and $cfg.tunnelName -and $cfg.origin) {
            $NamedTunnelEnabled = $true
            $NamedTunnelName = [string]$cfg.tunnelName
            $NamedTunnelOrigin = ([string]$cfg.origin).TrimEnd('/')
            if ($cfg.port) { $NamedTunnelPort = [int]$cfg.port }
            if ($cfg.cloudflaredConfig) {
                $CfConfigPath = [Environment]::ExpandEnvironmentVariables([string]$cfg.cloudflaredConfig)
            }
            if ($cfg.cloudflaredExe) {
                $CfExeConfigured = [Environment]::ExpandEnvironmentVariables([string]$cfg.cloudflaredExe)
            }
        }
    } catch {
        Write-Warning "读取 tunnel.config.json 失败，将回退到默认临时隧道: $_"
    }
}

$CfExePath = Resolve-CloudflaredPath -ConfiguredPath $CfExeConfigured

if (-not (Test-Path $ExePath)) {
    throw "未找到可执行文件: $ExePath"
}

if (-not (Test-Path $LogDir)) {
    New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
}

$prevMtime = if (Test-Path $RuntimeJson) { (Get-Item $RuntimeJson).LastWriteTimeUtc } else { [datetime]::MinValue }
$prevOrigin = ""
if (Test-Path $RuntimeJson) {
    try {
        $prevObj = Get-Content $RuntimeJson -Raw -Encoding UTF8 | ConvertFrom-Json
        $prevOrigin = [string]$prevObj.origin
    } catch {}
}

$AutostartLogFile = Join-Path $LogDir "autostart.log"
$RestartReqFile = Join-Path $LogDir ".restart-mcp-only.req"
$RestartResultFile = Join-Path $LogDir ".restart-result.json"

function Write-SafeLog {
    param([string]$Path, [string]$Message)
    try {
        Add-Content -Path $Path -Value $Message -Encoding UTF8 -ErrorAction Stop
    } catch {
        try {
            Add-Content -Path $AutostartLogFile -Value $Message -Encoding UTF8 -ErrorAction SilentlyContinue
        } catch {}
    }
}

function Test-RunningUnderTaskScheduler {
    try {
        $selfProc = Get-CimInstance Win32_Process -Filter "ProcessId = $PID" -ErrorAction Stop
        if ($selfProc -and $selfProc.ParentProcessId) {
            $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$selfProc.ParentProcessId)" -ErrorAction SilentlyContinue
            if ($parent -and ($parent.Name -ieq "svchost.exe" -or $parent.Name -ieq "taskeng.exe")) {
                return $true
            }
        }
    } catch {}
    return $false
}

function Test-InsideGeminiBridgeTree {
    try {
        $allProcs = @(Get-CimInstance Win32_Process -ErrorAction Stop)
        $byPid = @{}
        foreach ($p in $allProcs) { $byPid[[int]$p.ProcessId] = $p }
        $curPid = [int]$PID
        for ($i = 0; $i -lt 12; $i++) {
            if (-not $byPid.ContainsKey($curPid)) { break }
            $p = $byPid[$curPid]
            $ppid = [int]$p.ParentProcessId
            if ($ppid -le 0 -or $ppid -eq $curPid -or -not $byPid.ContainsKey($ppid)) { break }
            $parent = $byPid[$ppid]
            $pName = [string]$parent.Name
            $pCmd = [string]$parent.CommandLine
            if ($pName -ieq "gemini-bridge.exe" -or ($pName -ieq "python.exe" -and $pCmd -match 'gemini[_-]bridge')) {
                return $true
            }
            $curPid = $ppid
        }
    } catch {}
    return $false
}

function Invoke-DetachedMcpRestartViaTask {
    param(
        [string]$TaskName = "GeminiBridgeTunnel",
        [int]$Port = 8765,
        [int]$WaitSeconds = 25
    )
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if (-not $task) {
        return $null
    }

    # 若计划任务恰好正在运行（例如开机或刚被触发），先短暂等待其进入 Ready
    $waitTaskDeadline = (Get-Date).AddSeconds(8)
    while ((Get-Date) -lt $waitTaskDeadline) {
        $curTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        if (-not $curTask -or $curTask.State.ToString() -ne "Running") {
            break
        }
        Start-Sleep -Milliseconds 250
    }

    $reqId = [Guid]::NewGuid().ToString("N")
    $insideBridge = Test-InsideGeminiBridgeTree
    if ($insideBridge) {
        Write-Host "检测到当前位于 gemini-bridge 进程树内，已交由 Windows 计划任务 ($TaskName) 脱钩执行平滑重启..." -ForegroundColor Cyan
    }

    if (Test-Path $RestartResultFile) {
        Remove-Item -Path $RestartResultFile -Force -ErrorAction SilentlyContinue
    }
    $reqPayload = (@{
        requestId      = $reqId
        requestedAtUtc = (Get-Date).ToUniversalTime().ToString("o")
        callerPid      = $PID
    } | ConvertTo-Json -Compress)
    [System.IO.File]::WriteAllText($RestartReqFile, $reqPayload, [System.Text.UTF8Encoding]::new($false))

    try {
        Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
    } catch {
        Remove-Item -Path $RestartReqFile -Force -ErrorAction SilentlyContinue
        return $null
    }

    $deadline = (Get-Date).AddSeconds($WaitSeconds)
    while ((Get-Date) -lt $deadline) {
        if (Test-Path $RestartResultFile) {
            try {
                $res = Get-Content -Path $RestartResultFile -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json
                if ($res -and ([string]$res.requestId -eq $reqId)) {
                    if ([bool]$res.ok) {
                        return $res
                    }
                    throw "计划任务平滑重启完成但 /healthz 未就绪（bridgePid=$($res.bridgePid)），请检查日志: $LogFile"
                }
            } catch [System.IO.IOException] {
                # 文件可能正在写入，稍后重试
            }
        }
        Start-Sleep -Milliseconds 250
    }
    throw "等待计划任务 ($TaskName) 完成 MCP 重启超时（>${WaitSeconds}s），请检查日志: $AutostartLogFile"
}

$activeRestartRequestId = ""
if (-not $RestartMcpOnly -and (Test-Path $RestartReqFile)) {
    try {
        $reqItem = Get-Item $RestartReqFile -ErrorAction Stop
        $ageSec = ((Get-Date).ToUniversalTime() - $reqItem.LastWriteTimeUtc).TotalSeconds
        $reqObj = Get-Content -Path $RestartReqFile -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json
        Remove-Item -Path $RestartReqFile -Force -ErrorAction SilentlyContinue
        if ($ageSec -le 120 -and $reqObj -and $reqObj.requestId) {
            $RestartMcpOnly = $true
            $InTaskWorker = $true
            $activeRestartRequestId = [string]$reqObj.requestId
        }
    } catch {
        Remove-Item -Path $RestartReqFile -Force -ErrorAction SilentlyContinue
    }
}

$useNamedTunnel = $NamedTunnelEnabled -and $CfExePath -and (Test-Path $CfExePath) -and (Test-Path $CfConfigPath)
$tsStart = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")

if ($useNamedTunnel) {
    if ($RestartCloudflaredOnly -and -not $RestartMcpOnly) {
        Stop-CloudflaredProcess -PidFile $CfPidFile -WaitSeconds 3
        Rotate-LogIfLarge -Path $CfLogFile -PrevPath $CfPrevLogFile
        Write-SafeLog -Path $AutostartLogFile -Message "[$tsStart] [autostart] Restarting cloudflared only ($NamedTunnelName)..."
        $cfProc = Start-Process -FilePath $CfExePath `
            -ArgumentList @("tunnel", "--protocol", "http2", "run", $NamedTunnelName) `
            -WindowStyle Hidden `
            -RedirectStandardOutput $CfLogFile `
            -RedirectStandardError $CfErrLogFile `
            -PassThru
        Set-Content -Path $CfPidFile -Value ([string]$cfProc.Id) -Encoding UTF8 -NoNewline

        $publicOk = Wait-PublicHealthz -Origin $NamedTunnelOrigin -TimeoutSeconds 15
        $tsCfReady = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
        if ($publicOk) {
            Write-SafeLog -Path $AutostartLogFile -Message "[$tsCfReady] [autostart] cloudflared restarted and public healthz ready (cloudflared PID=$($cfProc.Id)): $NamedTunnelOrigin/mcp"
        } else {
            Write-SafeLog -Path $AutostartLogFile -Message "[$tsCfReady] [autostart] WARNING: cloudflared restarted (PID=$($cfProc.Id)), but public healthz did not return ready within timeout."
        }
        return
    }

    # 非任务宿主调用时优先交由计划任务在宿主 Job Object / 进程树之外执行，避免 AI 工具结束或自重启时连带杀掉后端
    if ($RestartMcpOnly -and -not $InTaskWorker -and -not (Test-RunningUnderTaskScheduler)) {
        $delegatedResult = Invoke-DetachedMcpRestartViaTask -TaskName "GeminiBridgeTunnel" -Port $NamedTunnelPort -WaitSeconds 25
        if ($delegatedResult) {
            return
        }
    }

    # 1. 检查 cloudflared 是否已存活；存活则保持不动，避免中断浏览器会话
    $cfProc = Get-LiveProcessByPidFile -PidFile $CfPidFile -ExpectedName "cloudflared"
    if (-not $cfProc) {
        $cfProc = Get-Process -Name "cloudflared" -ErrorAction SilentlyContinue | Select-Object -First 1
    }

    $cfStatusMsg = ""
    if ($cfProc) {
        Set-Content -Path $CfPidFile -Value ([string]$cfProc.Id) -Encoding UTF8 -NoNewline
        $cfStatusMsg = "[$tsStart] [autostart] Keeping existing cloudflared (PID=$($cfProc.Id))"
    } else {
        Rotate-LogIfLarge -Path $CfLogFile -PrevPath $CfPrevLogFile
        $cfStatusMsg = "[$tsStart] [autostart] Starting named tunnel ($NamedTunnelName)..."
        $cfProc = Start-Process -FilePath $CfExePath `
            -ArgumentList @("tunnel", "--protocol", "http2", "run", $NamedTunnelName) `
            -WindowStyle Hidden `
            -RedirectStandardOutput $CfLogFile `
            -RedirectStandardError $CfErrLogFile `
            -PassThru
        Set-Content -Path $CfPidFile -Value ([string]$cfProc.Id) -Encoding UTF8 -NoNewline
    }

    # 2. 若 -RestartMcpOnly 或已有 gemini-bridge serve 存活，则优雅停止旧后端（不动 cloudflared，同时释放 tunnel.log 句柄）
    $existingBridge = Get-LiveProcessByPidFile -PidFile $BridgePidFile -ExpectedName "gemini-bridge"
    if (-not $existingBridge) {
        $existingBridge = Get-Process -Name "gemini-bridge" -ErrorAction SilentlyContinue | Select-Object -First 1
    }
    if ($RestartMcpOnly -or $existingBridge) {
        Stop-GeminiBridgeServe -PidFile $BridgePidFile -Port $NamedTunnelPort -GracefulWaitSeconds 7 -ForceWaitSeconds 2 -AppDataRoot $AppDataRoot
    }

    # 3. 启动新的 gemini-bridge serve 并记录 PID（支持秒退或假死自动清理并重试）
    Rotate-LogIfLarge -Path $LogFile -PrevPath $PrevLogFile
    $tsServe = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
    Write-SafeLog -Path $AutostartLogFile -Message $cfStatusMsg
    Write-SafeLog -Path $AutostartLogFile -Message "[$tsServe] [autostart] Starting gemini-bridge serve (port=$NamedTunnelPort, restartMcpOnly=$RestartMcpOnly)..."

    $maxAttempts = 3
    $proc = $null
    $healthOk = $false
    $newMcpUrl = $null

    for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
        $proc = Start-Process -FilePath $ExePath `
            -ArgumentList @("serve", "--port", "$NamedTunnelPort", "--origin", $NamedTunnelOrigin) `
            -WindowStyle Hidden `
            -RedirectStandardOutput $LogFile `
            -RedirectStandardError $ErrLogFile `
            -PassThru
        Set-Content -Path $BridgePidFile -Value ([string]$proc.Id) -Encoding UTF8 -NoNewline

        # 4. 等待 /healthz 就绪并刷新 runtime.json（避免进程秒退或 WinError 64 假死）
        $healthOk = Wait-BridgeHealthz -Port $NamedTunnelPort -TimeoutSeconds 10
        if (-not $healthOk -and -not $proc.HasExited) {
            # 再多等 5 秒，覆盖冷启动稍慢但未死锁的情况
            $healthOk = Wait-BridgeHealthz -Port $NamedTunnelPort -TimeoutSeconds 5
        }

        if ($healthOk) {
            $deadline = (Get-Date).AddSeconds(5)
            while ((Get-Date) -lt $deadline) {
                if (Test-Path $RuntimeJson) {
                    try {
                        $item = Get-Item $RuntimeJson
                        $rt = Get-Content $RuntimeJson -Raw -Encoding UTF8 | ConvertFrom-Json
                        if ($rt.origin -and $rt.mcpPath -and ($item.LastWriteTimeUtc -gt $prevMtime -or [string]$rt.origin -ne $prevOrigin -or $healthOk)) {
                            $newMcpUrl = "$($rt.origin.TrimEnd('/'))$($rt.mcpPath)"
                            break
                        }
                    } catch {}
                }
                Start-Sleep -Milliseconds 300
            }
            break
        }

        $failState = if ($proc.HasExited) { "exited" } else { "unresponsive/hung" }
        $tsRetry = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
        if ($attempt -lt $maxAttempts) {
            Write-SafeLog -Path $AutostartLogFile -Message "[$tsRetry] [autostart] Attempt $attempt/$maxAttempts failed (bridge PID=$($proc.Id), state=$failState); cleaning up and retrying..."
            Stop-GeminiBridgeServe -PidFile $BridgePidFile -Port $NamedTunnelPort -GracefulWaitSeconds 3 -ForceWaitSeconds 2 -AppDataRoot $AppDataRoot
            Wait-PortReleased -Port $NamedTunnelPort -TimeoutMs 2000
            Start-Sleep -Milliseconds 500
        } else {
            Write-SafeLog -Path $AutostartLogFile -Message "[$tsRetry] [autostart] Attempt $attempt/$maxAttempts failed (bridge PID=$($proc.Id), state=$failState)."
        }
    }

    $tsReady = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
    $cfPidStr = if ($cfProc) { "$($cfProc.Id)" } else { "无" }
    if ($activeRestartRequestId) {
        $resultPayload = (@{
            requestId      = $activeRestartRequestId
            ok             = [bool]$healthOk
            bridgePid      = [int]$proc.Id
            cloudflaredPid = if ($cfProc) { [int]$cfProc.Id } else { $null }
            completedAtUtc = (Get-Date).ToUniversalTime().ToString("o")
        } | ConvertTo-Json -Compress)
        [System.IO.File]::WriteAllText($RestartResultFile, $resultPayload, [System.Text.UTF8Encoding]::new($false))
    }
    if ($healthOk) {
        $displayUrl = if ($newMcpUrl) { $newMcpUrl } else { "$NamedTunnelOrigin/mcp" }
        Write-SafeLog -Path $AutostartLogFile -Message "[$tsReady] [autostart] Named tunnel ready (bridge PID=$($proc.Id), cloudflared PID=$cfPidStr): $displayUrl"
        if (-not $RestartMcpOnly) {
            Show-BalloonNotification -Title "Gemini Bridge 已就绪" -Message "固定隧道已连接：`n$displayUrl"
        }
    } else {
        Write-SafeLog -Path $AutostartLogFile -Message "[$tsReady] [autostart] WARNING: gemini-bridge serve (PID=$($proc.Id)) healthz did not return ready after $maxAttempts attempts."
        Show-BalloonNotification -Title "Gemini Bridge 启动失败" -Message "连续 $maxAttempts 次启动后端口 $NamedTunnelPort 仍未就绪，请检查日志：`n$AutostartLogFile" -Level "Error"
    }
    return
}

# 临时隧道模式（无固定隧道配置时的安全回退）
if ($RestartCloudflaredOnly -and -not $RestartMcpOnly) {
    $warnMsg = "当前为临时隧道模式，不支持独立重启 cloudflared（跳过以免变更 /mcp 地址）"
    Write-Warning $warnMsg
    Write-SafeLog -Path $AutostartLogFile -Message "[$tsStart] [autostart] $warnMsg"
    return
}
if ($RestartMcpOnly) {
    $warnMsg = "当前为临时隧道模式，无法独立重启 MCP，将自动回退为完整隧道重启"
    Write-Warning $warnMsg
    Write-SafeLog -Path $AutostartLogFile -Message "[$tsStart] [autostart] $warnMsg"
    Get-Process -Name "gemini-bridge", "cloudflared" -ErrorAction SilentlyContinue |
        Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 1
}

Rotate-LogIfLarge -Path $LogFile -PrevPath $PrevLogFile
Write-SafeLog -Path $LogFile -Message "[$tsStart] [autostart] Starting gemini-bridge tunnel..."
$proc = Start-Process -FilePath $ExePath `
    -ArgumentList @("tunnel") `
    -WindowStyle Hidden `
    -RedirectStandardOutput $LogFile `
    -RedirectStandardError $ErrLogFile `
    -PassThru
Set-Content -Path $BridgePidFile -Value ([string]$proc.Id) -Encoding UTF8 -NoNewline

# 轮询 runtime.json（最多 30 秒）获取新 /mcp 地址
$deadline = (Get-Date).AddSeconds(30)
$newMcpUrl = $null
while ((Get-Date) -lt $deadline) {
    if ($proc.HasExited) {
        break
    }
    if (Test-Path $RuntimeJson) {
        try {
            $item = Get-Item $RuntimeJson
            $rt = Get-Content $RuntimeJson -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($rt.origin -and $rt.mcpPath -and ($item.LastWriteTimeUtc -gt $prevMtime -or [string]$rt.origin -ne $prevOrigin)) {
                $newMcpUrl = "$($rt.origin.TrimEnd('/'))$($rt.mcpPath)"
                break
            }
        } catch {}
    }
    Start-Sleep -Milliseconds 500
}

if ($newMcpUrl) {
    try {
        Set-Clipboard -Value $newMcpUrl
    } catch {}
    $tsReady = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
    Write-SafeLog -Path $AutostartLogFile -Message "[$tsReady] [autostart] Tunnel ready, copied to clipboard: $newMcpUrl"
    Show-BalloonNotification -Title "Gemini Bridge 已就绪" -Message "新 /mcp 地址已复制到剪贴板：`n$newMcpUrl"
}
