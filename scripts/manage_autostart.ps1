<#
.SYNOPSIS
    管理 Gemini Bridge 隧道服务的 Windows 登录静默自启计划任务、独立平滑重启与按需健康检查。
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File "<项目目录>\scripts\manage_autostart.ps1" -Action Install
    powershell -ExecutionPolicy Bypass -File "<项目目录>\scripts\manage_autostart.ps1" -Action Status
    powershell -ExecutionPolicy Bypass -File "<项目目录>\scripts\manage_autostart.ps1" -Action RestartMcp
    powershell -ExecutionPolicy Bypass -File "<项目目录>\scripts\manage_autostart.ps1" -Action HealthCheck
    powershell -ExecutionPolicy Bypass -File "<项目目录>\scripts\manage_autostart.ps1" -Action WakeCheck
    powershell -ExecutionPolicy Bypass -File "<项目目录>\scripts\manage_autostart.ps1" -Action Restart
    powershell -ExecutionPolicy Bypass -File "<项目目录>\scripts\manage_autostart.ps1" -Action Uninstall
#>

param(
    [Parameter(Mandatory = $true)]
    [ValidateSet("Install", "Uninstall", "Status", "Restart", "RestartMcp", "HealthCheck", "WakeCheck")]
    [string]$Action,
    [string]$AppDataRoot = (Join-Path $env:LOCALAPPDATA "GeminiBridge")
)

$ErrorActionPreference = "Stop"

$TaskName = "GeminiBridgeTunnel"
$WakeTaskName = "GeminiBridgeWakeCheck"
$RuntimeJson = Join-Path $AppDataRoot "runtime.json"
$LogFile = Join-Path $AppDataRoot "logs\tunnel.log"
$AutostartLogFile = Join-Path $AppDataRoot "logs\autostart.log"
$RunnerScript = Join-Path $PSScriptRoot "run_tunnel_hidden.ps1"
$TunnelConfigPath = Join-Path $PSScriptRoot "tunnel.config.json"

if (-not (Test-Path $RunnerScript)) {
    throw "未找到静默启动脚本: $RunnerScript"
}

function Get-CurrentMcpUrl {
    if (-not (Test-Path $RuntimeJson)) { return $null }
    try {
        $rt = Get-Content $RuntimeJson -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($rt.origin -and $rt.mcpPath) {
            return "$($rt.origin.TrimEnd('/'))$($rt.mcpPath)"
        }
    } catch {}
    return $null
}

function Get-TunnelConfigInfo {
    $info = [PSCustomObject]@{
        IsNamed = $false
        Port    = 8765
        Origin  = ""
    }
    if (Test-Path $TunnelConfigPath) {
        try {
            $cfg = Get-Content $TunnelConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
            $enabledFlag = if ($null -ne $cfg.enabled) { [bool]$cfg.enabled } else { $true }
            if ($enabledFlag -and $cfg.tunnelName -and $cfg.origin) {
                $info.IsNamed = $true
                $info.Origin = ([string]$cfg.origin).TrimEnd('/')
                if ($cfg.port) { $info.Port = [int]$cfg.port }
            }
        } catch {}
    }
    if (-not $info.IsNamed -and (Test-Path $RuntimeJson)) {
        try {
            $rt = Get-Content $RuntimeJson -Raw -Encoding UTF8 | ConvertFrom-Json
            if ($rt.port) { $info.Port = [int]$rt.port }
        } catch {}
    }
    return $info
}

function Test-LocalHealthz {
    param([int]$Port = 8765)
    try {
        $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$Port/healthz" -UseBasicParsing -TimeoutSec 3 -ErrorAction Stop
        return ($resp.StatusCode -eq 200 -and ([string]$resp.Content -match "ready"))
    } catch {
        return $false
    }
}

function Test-PublicHealthz {
    param(
        [string]$Origin,
        [int]$TimeoutSec = 5
    )
    if (-not $Origin) { return $false }
    try {
        $resp = Invoke-WebRequest -Uri "$($Origin.TrimEnd('/'))/healthz" -UseBasicParsing -TimeoutSec $TimeoutSec -ErrorAction Stop
        return ($resp.StatusCode -eq 200 -and ([string]$resp.Content -match "ready"))
    } catch {
        return $false
    }
}

function Write-AutostartLog {
    param([string]$Message)
    $logDir = Split-Path -Parent $AutostartLogFile
    if (-not (Test-Path $logDir)) {
        New-Item -ItemType Directory -Path $logDir -Force | Out-Null
    }
    $ts = (Get-Date).ToString("yyyy-MM-dd HH:mm:ss")
    try {
        Add-Content -Path $AutostartLogFile -Value "[$ts] $Message" -Encoding UTF8 -ErrorAction SilentlyContinue
    } catch {}
}

function Wait-OriginDnsReady {
    param(
        [string]$Origin,
        [int]$TimeoutSeconds = 12
    )
    if (-not $Origin) { return $false }
    try {
        $uri = [Uri]$Origin
        $hostName = $uri.Host
    } catch {
        return $false
    }
    if (-not $hostName) { return $false }
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        try {
            $addrs = [System.Net.Dns]::GetHostAddresses($hostName)
            if ($addrs -and $addrs.Count -gt 0) {
                return $true
            }
        } catch {}
        Start-Sleep -Seconds 2
    }
    return $false
}

switch ($Action) {
    "Install" {
        $psExe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
        $arg = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$RunnerScript`""
        $actionObj = New-ScheduledTaskAction -Execute $psExe -Argument $arg
        $triggerObj = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
        $settingsObj = New-ScheduledTaskSettingsSet `
            -AllowStartIfOnBatteries `
            -DontStopIfGoingOnBatteries `
            -ExecutionTimeLimit ([TimeSpan]::Zero) `
            -MultipleInstances IgnoreNew
        $principalObj = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

        Register-ScheduledTask `
            -TaskName $TaskName `
            -Action $actionObj `
            -Trigger $triggerObj `
            -Settings $settingsObj `
            -Principal $principalObj `
            -Description "Gemini Bridge 静默开机自启隧道并在就绪后复制 /mcp 地址" `
            -Force | Out-Null

        Write-Host "已注册登录静默自启任务: $TaskName" -ForegroundColor Green

        $selfScript = $PSCommandPath
        $wakeArg = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$selfScript`" -Action WakeCheck"
        $escapedCmd = [System.Security.SecurityElement]::Escape($psExe)
        $escapedArg = [System.Security.SecurityElement]::Escape($wakeArg)
        $wakeXml = @"
<?xml version="1.0"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Gemini Bridge 睡眠唤醒后自动探活并在隧道断连时秒级重启 cloudflared</Description>
  </RegistrationInfo>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT2M</ExecutionTimeLimit>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
  </Settings>
  <Triggers>
    <EventTrigger>
      <Enabled>true</Enabled>
      <Subscription>&lt;QueryList&gt;&lt;Query Id="0" Path="System"&gt;&lt;Select Path="System"&gt;*[System[(Provider[@Name='Microsoft-Windows-Power-Troubleshooter'] and EventID=1) or (Provider[@Name='Microsoft-Windows-Kernel-Power'] and (EventID=107 or EventID=507))]]&lt;/Select&gt;&lt;/Query&gt;&lt;/QueryList&gt;</Subscription>
    </EventTrigger>
  </Triggers>
  <Actions Context="Author">
    <Exec>
      <Command>$escapedCmd</Command>
      <Arguments>$escapedArg</Arguments>
    </Exec>
  </Actions>
</Task>
"@
        Register-ScheduledTask -TaskName $WakeTaskName -Xml $wakeXml -Force | Out-Null
        Write-Host "已注册睡眠唤醒自动自愈任务: $WakeTaskName" -ForegroundColor Green
    }

    "Uninstall" {
        $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        if ($existing) {
            Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
            Write-Host "已卸载自启任务: $TaskName" -ForegroundColor Yellow
        } else {
            Write-Host "自启任务未注册: $TaskName" -ForegroundColor Gray
        }
        $existingWake = Get-ScheduledTask -TaskName $WakeTaskName -ErrorAction SilentlyContinue
        if ($existingWake) {
            Unregister-ScheduledTask -TaskName $WakeTaskName -Confirm:$false
            Write-Host "已卸载唤醒自愈任务: $WakeTaskName" -ForegroundColor Yellow
        } else {
            Write-Host "唤醒自愈任务未注册: $WakeTaskName" -ForegroundColor Gray
        }
    }

    "Status" {
        $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        $taskState = if ($task) { $task.State.ToString() } else { "NotRegistered" }
        $wakeTask = Get-ScheduledTask -TaskName $WakeTaskName -ErrorAction SilentlyContinue
        $wakeTaskState = if ($wakeTask) { $wakeTask.State.ToString() } else { "NotRegistered" }
        $procs = Get-Process -Name "gemini-bridge", "cloudflared" -ErrorAction SilentlyContinue |
            Select-Object Name, Id
        $mcpUrl = Get-CurrentMcpUrl

        Write-Host "=== Gemini Bridge 自启与运行状态 ===" -ForegroundColor Cyan
        Write-Host "计划任务 ($TaskName): $taskState"
        Write-Host "唤醒自愈 ($WakeTaskName): $wakeTaskState"
        if ($procs) {
            foreach ($p in $procs) {
                Write-Host "运行进程: $($p.Name) (PID=$($p.Id))" -ForegroundColor Green
            }
        } else {
            Write-Host "运行进程: 未运行" -ForegroundColor Yellow
        }
        Write-Host "当前 /mcp 地址: $(if ($mcpUrl) { $mcpUrl } else { '无（runtime.json 未就绪）' })"
        Write-Host "日志文件: $LogFile"
    }

    "RestartMcp" {
        $cfgInfo = Get-TunnelConfigInfo
        Write-Host "正在平滑重启 MCP 后端（保持 cloudflared 隧道不断连）..." -ForegroundColor Cyan
        & $RunnerScript -AppDataRoot $AppDataRoot -RestartMcpOnly

        $cfProc = Get-Process -Name "cloudflared" -ErrorAction SilentlyContinue | Select-Object -First 1
        $gbProc = Get-Process -Name "gemini-bridge" -ErrorAction SilentlyContinue | Select-Object -First 1
        $mcpUrl = Get-CurrentMcpUrl
        $healthOk = Test-LocalHealthz -Port $cfgInfo.Port

        Write-Host "cloudflared PID: $(if ($cfProc) { $cfProc.Id } else { '未运行' })" -ForegroundColor $(if ($cfProc) { "Green" } else { "Yellow" })
        Write-Host "gemini-bridge PID: $(if ($gbProc) { $gbProc.Id } else { '未运行' })" -ForegroundColor $(if ($gbProc) { "Green" } else { "Red" })
        Write-Host "当前 /mcp 地址: $(if ($mcpUrl) { $mcpUrl } else { '无' })"
        if ($healthOk) {
            Write-Host "[OK] 本机 http://127.0.0.1:$($cfgInfo.Port)/healthz 返回 ready" -ForegroundColor Green
        } else {
            Write-Warning "本机 http://127.0.0.1:$($cfgInfo.Port)/healthz 未就绪，请检查日志: $LogFile"
            exit 1
        }
    }

    "HealthCheck" {
        $cfgInfo = Get-TunnelConfigInfo
        if ($cfgInfo.IsNamed) {
            $cfProc = Get-Process -Name "cloudflared" -ErrorAction SilentlyContinue | Select-Object -First 1
            $localOk = Test-LocalHealthz -Port $cfgInfo.Port
            $publicOk = if ($cfProc -and $localOk) { Test-PublicHealthz -Origin $cfgInfo.Origin -TimeoutSec 5 } else { $false }

            if ($cfProc -and $localOk -and $publicOk) {
                $gbProc = Get-Process -Name "gemini-bridge" -ErrorAction SilentlyContinue | Select-Object -First 1
                Write-Host "[OK] cloudflared、本机 MCP 与公网 /healthz 均正常 (cloudflared PID=$($cfProc.Id), gemini-bridge PID=$(if ($gbProc) { $gbProc.Id } else { '?' }), port=$($cfgInfo.Port))" -ForegroundColor Green
                exit 0
            }

            if (-not $cfProc) {
                Write-Warning "检测到 cloudflared 未运行，正在补拉固定隧道与 MCP 服务..."
                & $RunnerScript -AppDataRoot $AppDataRoot
            } elseif (-not $localOk) {
                Write-Warning "检测到本机 MCP /healthz 异常（cloudflared PID=$($cfProc.Id) 仍存活），正在独立重启 MCP 后端..."
                & $RunnerScript -AppDataRoot $AppDataRoot -RestartMcpOnly
            } elseif (-not $publicOk) {
                Write-Warning "检测到公网 $($cfgInfo.Origin)/healthz 异常（本机 MCP 正常，可能处于休眠后假在线），正在独立重启 cloudflared..."
                & $RunnerScript -AppDataRoot $AppDataRoot -RestartCloudflaredOnly
            }

            $cfAfter = Get-Process -Name "cloudflared" -ErrorAction SilentlyContinue | Select-Object -First 1
            $localAfter = Test-LocalHealthz -Port $cfgInfo.Port
            $publicAfter = Test-PublicHealthz -Origin $cfgInfo.Origin -TimeoutSec 5
            if ($cfAfter -and $localAfter -and $publicAfter) {
                Write-Host "[OK] 自愈完成：cloudflared (PID=$($cfAfter.Id))、本机与公网 /healthz 均正常" -ForegroundColor Green
                exit 0
            } else {
                Write-Warning "自愈后仍未完全就绪 (cf=$([bool]$cfAfter), local=$localAfter, public=$publicAfter)，请检查日志: $LogFile"
                exit 1
            }
        } else {
            $gbProc = Get-Process -Name "gemini-bridge" -ErrorAction SilentlyContinue | Select-Object -First 1
            $healthOk = Test-LocalHealthz -Port $cfgInfo.Port
            if ($gbProc -and $healthOk) {
                Write-Host "[OK] 临时隧道模式运行正常 (gemini-bridge PID=$($gbProc.Id), port=$($cfgInfo.Port))" -ForegroundColor Green
                exit 0
            } else {
                Write-Warning "临时隧道模式下进程或本机端口异常，请执行: manage_autostart.ps1 -Action Restart"
                exit 1
            }
        }
    }

    "WakeCheck" {
        $cfgInfo = Get-TunnelConfigInfo
        if (-not $cfgInfo.IsNamed) {
            Write-AutostartLog "[wake] Temporary tunnel mode; skipping automatic wake check."
            exit 0
        }

        # 给网卡/Wi-Fi 留出 2 秒恢复时间，再等待 DNS 就绪（最多 12 秒）
        Start-Sleep -Seconds 2
        if (-not (Wait-OriginDnsReady -Origin $cfgInfo.Origin -TimeoutSeconds 12)) {
            Write-AutostartLog "[wake] Network/DNS not ready after wakeup; skipping."
            exit 0
        }

        $cfProc = Get-Process -Name "cloudflared" -ErrorAction SilentlyContinue | Select-Object -First 1
        $localOk = Test-LocalHealthz -Port $cfgInfo.Port

        if (-not $cfProc) {
            Write-AutostartLog "[wake] cloudflared not running after wakeup; starting named tunnel..."
            & $RunnerScript -AppDataRoot $AppDataRoot
            exit 0
        }
        if (-not $localOk) {
            Write-AutostartLog "[wake] Local MCP not ready after wakeup; restarting MCP..."
            & $RunnerScript -AppDataRoot $AppDataRoot -RestartMcpOnly
        }

        if (Test-PublicHealthz -Origin $cfgInfo.Origin -TimeoutSec 4) {
            Write-AutostartLog "[wake] Public /healthz OK; no restart needed."
            exit 0
        }

        Write-AutostartLog "[wake] Public /healthz failed (likely stale pre-sleep sockets); restarting cloudflared only..."
        & $RunnerScript -AppDataRoot $AppDataRoot -RestartCloudflaredOnly
        if (Test-PublicHealthz -Origin $cfgInfo.Origin -TimeoutSec 5) {
            Write-AutostartLog "[wake] Tunnel recovered cleanly."
            exit 0
        }
        Write-AutostartLog "[wake] WARNING: Tunnel still not ready after cloudflared restart."
        exit 1
    }

    "Restart" {
        Write-Host "正在停止现有 gemini-bridge / cloudflared 进程..." -ForegroundColor Cyan
        Get-Process -Name "gemini-bridge", "cloudflared" -ErrorAction SilentlyContinue |
            Stop-Process -Force -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 1

        $prevMtime = if (Test-Path $RuntimeJson) { (Get-Item $RuntimeJson).LastWriteTimeUtc } else { [datetime]::MinValue }
        $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        if ($task) {
            Start-ScheduledTask -TaskName $TaskName
        } else {
            $psExe = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
            Start-Process -FilePath $psExe `
                -ArgumentList @("-NoProfile", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", $RunnerScript) `
                -WindowStyle Hidden
        }

        Write-Host "等待新隧道地址就绪（最多 35 秒）..." -ForegroundColor Cyan
        $deadline = (Get-Date).AddSeconds(35)
        $newUrl = $null
        while ((Get-Date) -lt $deadline) {
            if (Test-Path $RuntimeJson) {
                $item = Get-Item $RuntimeJson
                if ($item.LastWriteTimeUtc -gt $prevMtime) {
                    $newUrl = Get-CurrentMcpUrl
                    if ($newUrl) { break }
                }
            }
            Start-Sleep -Milliseconds 500
        }
        if ($newUrl) {
            Write-Host "新隧道已就绪: $newUrl" -ForegroundColor Green
        } else {
            Write-Warning "等待新 /mcp 地址超时，请检查日志: $LogFile"
        }
    }
}
