<#
.SYNOPSIS
    静默启动或平滑重启 Gemini Bridge 服务与隧道（固定隧道模式支持 -RestartMcpOnly 不断隧道仅重启 MCP 后端）。
#>

param(
    [string]$AppDataRoot = (Join-Path $env:LOCALAPPDATA "GeminiBridge"),
    [switch]$RestartMcpOnly,
    [switch]$RestartCloudflaredOnly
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
        [int]$WaitSeconds = 4
    )
    $targetIds = New-Object 'System.Collections.Generic.HashSet[int]'
    $fromPidFile = Get-LiveProcessByPidFile -PidFile $PidFile -ExpectedName "gemini-bridge"
    if ($fromPidFile) {
        [void]$targetIds.Add([int]$fromPidFile.Id)
    }

    try {
        $cimProcs = Get-CimInstance Win32_Process -Filter "Name='gemini-bridge.exe'" -ErrorAction SilentlyContinue
        foreach ($cp in $cimProcs) {
            $cmdLine = [string]$cp.CommandLine
            if (($cmdLine -match '\bserve\b') -or (-not $fromPidFile)) {
                [void]$targetIds.Add([int]$cp.ProcessId)
            }
        }
    } catch {
        if (-not $fromPidFile) {
            Get-Process -Name "gemini-bridge" -ErrorAction SilentlyContinue | ForEach-Object {
                [void]$targetIds.Add([int]$_.Id)
            }
        }
    }

    if ($targetIds.Count -gt 0) {
        # 先发送非强制停止信号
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

        # 超时仍存活则强制结束
        foreach ($id in $targetIds) {
            $p = Get-Process -Id $id -ErrorAction SilentlyContinue
            if ($p -and -not $p.HasExited) {
                Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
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
    param([string]$Title, [string]$Message)
    try {
        Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
        Add-Type -AssemblyName System.Drawing -ErrorAction Stop
        $icon = New-Object System.Windows.Forms.NotifyIcon
        $icon.Icon = [System.Drawing.SystemIcons]::Information
        $icon.Visible = $true
        $icon.ShowBalloonTip(5000, $Title, $Message, [System.Windows.Forms.ToolTipIcon]::Info)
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

$useNamedTunnel = $NamedTunnelEnabled -and $CfExePath -and (Test-Path $CfExePath) -and (Test-Path $CfConfigPath)
$tsStart = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")

if ($useNamedTunnel) {
    if ($RestartCloudflaredOnly -and -not $RestartMcpOnly) {
        Stop-CloudflaredProcess -PidFile $CfPidFile -WaitSeconds 3
        Rotate-LogIfLarge -Path $CfLogFile -PrevPath $CfPrevLogFile
        Write-SafeLog -Path $AutostartLogFile -Message "[$tsStart] [autostart] Restarting cloudflared only ($NamedTunnelName)..."
        $cfProc = Start-Process -FilePath $CfExePath `
            -ArgumentList @("tunnel", "run", $NamedTunnelName) `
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
            -ArgumentList @("tunnel", "run", $NamedTunnelName) `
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
        Stop-GeminiBridgeServe -PidFile $BridgePidFile -Port $NamedTunnelPort -WaitSeconds 4
    }

    # 3. 启动新的 gemini-bridge serve 并记录 PID
    Rotate-LogIfLarge -Path $LogFile -PrevPath $PrevLogFile
    $tsServe = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
    Write-SafeLog -Path $LogFile -Message $cfStatusMsg
    Write-SafeLog -Path $LogFile -Message "[$tsServe] [autostart] Starting gemini-bridge serve (port=$NamedTunnelPort, restartMcpOnly=$RestartMcpOnly)..."
    $proc = Start-Process -FilePath $ExePath `
        -ArgumentList @("serve", "--port", "$NamedTunnelPort", "--origin", $NamedTunnelOrigin) `
        -WindowStyle Hidden `
        -RedirectStandardOutput $LogFile `
        -RedirectStandardError $ErrLogFile `
        -PassThru
    Set-Content -Path $BridgePidFile -Value ([string]$proc.Id) -Encoding UTF8 -NoNewline

    # 4. 等待 /healthz 就绪并刷新 runtime.json（最多 15 秒），就绪后直接退出脚本（不驻留 PowerShell）
    $healthOk = Wait-BridgeHealthz -Port $NamedTunnelPort -TimeoutSeconds 10
    $deadline = (Get-Date).AddSeconds(15)
    $newMcpUrl = $null
    while ((Get-Date) -lt $deadline) {
        if ($proc.HasExited) {
            break
        }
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
    if (-not $healthOk) {
        $healthOk = Wait-BridgeHealthz -Port $NamedTunnelPort -TimeoutSeconds 5
    }

    $tsReady = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
    if ($healthOk) {
        $displayUrl = if ($newMcpUrl) { $newMcpUrl } else { "$NamedTunnelOrigin/mcp" }
        Write-SafeLog -Path $AutostartLogFile -Message "[$tsReady] [autostart] Named tunnel ready (bridge PID=$($proc.Id), cloudflared PID=$($cfProc.Id)): $displayUrl"
        if (-not $RestartMcpOnly) {
            Show-BalloonNotification -Title "Gemini Bridge 已就绪" -Message "固定隧道已连接：`n$displayUrl"
        }
    } else {
        Write-SafeLog -Path $AutostartLogFile -Message "[$tsReady] [autostart] WARNING: gemini-bridge serve (PID=$($proc.Id)) healthz did not return ready within timeout."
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
