<#
.SYNOPSIS
    校验本项目中的前端扩展与后端定制代码语法，并同步到本机 GeminiBridge 运行目录。
#>

param(
    [string]$AppDataRoot = (Join-Path $env:LOCALAPPDATA "GeminiBridge"),
    [switch]$RestartMcp,
    [switch]$NoRestartMcp,
    [switch]$SkipArchCheck
)

$ErrorActionPreference = "Stop"

$ProjectRoot = $PSScriptRoot

$SrcExtension = Join-Path $ProjectRoot "extension-chromium"
$DstExtension = Join-Path $AppDataRoot "extension-chromium"

$SrcBackend = Join-Path $ProjectRoot "backend\gemini_bridge"
$DstBackend = Join-Path $AppDataRoot "install\venv\Lib\site-packages\gemini_bridge"
$VenvPython = Join-Path $AppDataRoot "install\venv\Scripts\python.exe"

Write-Host "=== 1. 检查源文件与目标目录 ===" -ForegroundColor Cyan
if (-not (Test-Path $SrcExtension)) {
    throw "未找到源扩展目录: $SrcExtension"
}
if (-not (Test-Path $SrcBackend)) {
    throw "未找到源后端目录: $SrcBackend"
}
if (-not (Test-Path $AppDataRoot)) {
    throw "未找到本机 GeminiBridge 运行目录: $AppDataRoot（请先安装上游 v0.1.2 底座后再运行同步脚本）"
}
if (-not (Test-Path $VenvPython)) {
    throw "未找到本机 venv Python: $VenvPython（请先安装上游 v0.1.2 底座后再运行同步脚本）"
}

Write-Host "=== 1.5 校验上游底座版本 (要求 0.1.2) ===" -ForegroundColor Cyan
$installedVer = (& $VenvPython -c "import gemini_bridge; print(gemini_bridge.__version__)" 2>$null | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $installedVer -ne "0.1.2") {
    throw "检测到本机已安装的上游版本为 '$installedVer'，与本补丁包要求的 0.1.2 不一致，已中止覆写以防破坏环境。"
}
Write-Host "上游底座版本校验通过: gemini_bridge $installedVer" -ForegroundColor Green

Write-Host "=== 2. 校验前端 JS 语法 ===" -ForegroundColor Cyan
if (Get-Command node -ErrorAction SilentlyContinue) {
    $JsFiles = Get-ChildItem -Path $SrcExtension -Filter "*.js" -File -Recurse | Sort-Object FullName
    foreach ($jsFile in $JsFiles) {
        $relPath = $jsFile.FullName.Substring($SrcExtension.Length).TrimStart('\', '/')
        & node --check $jsFile.FullName
        if ($LASTEXITCODE -ne 0) {
            throw "$relPath 语法检查未通过，已中止同步。"
        }
    }
    Write-Host "全部 $($JsFiles.Count) 个前端 JS 文件语法检查通过。" -ForegroundColor Green
} else {
    Write-Warning "未检测到 node 命令，跳过 JS 语法检查。"
}

Write-Host "=== 3. 校验后端 Python 语法 ===" -ForegroundColor Cyan
$BackendFiles = Get-ChildItem -Path $SrcBackend -Filter "*.py" -File -Recurse |
    Where-Object { $_.FullName -notmatch '[\\/]__pycache__[\\/]' } |
    Sort-Object FullName
if ($BackendFiles.Count -eq 0) {
    throw "未在 $SrcBackend 下发现任何 .py 文件。"
}
& $VenvPython -m py_compile ($BackendFiles | ForEach-Object { $_.FullName })
if ($LASTEXITCODE -ne 0) {
    throw "后端 Python 语法检查未通过，已中止同步。"
}
Write-Host "全部 $($BackendFiles.Count) 个后端 Python 文件语法检查通过。" -ForegroundColor Green

Write-Host "=== 3.5 代码地图与架构门禁 ===" -ForegroundColor Cyan
$GenCodeMapScript = Join-Path $ProjectRoot "scripts\gen_code_map.py"
if (Test-Path $GenCodeMapScript) {
    & $VenvPython $GenCodeMapScript --check-or-update
    if ($LASTEXITCODE -ne 0) {
        throw "代码地图刷新失败，已中止同步。"
    }
}
$CheckArchScript = Join-Path $ProjectRoot "scripts\check_arch.py"
if (-not $SkipArchCheck -and (Test-Path $CheckArchScript)) {
    & $VenvPython $CheckArchScript
    if ($LASTEXITCODE -ne 0) {
        throw "架构门禁校验未通过，已中止同步（紧急排障可传 -SkipArchCheck 跳过）。"
    }
} elseif ($SkipArchCheck) {
    Write-Warning "已传入 -SkipArchCheck，跳过架构门禁检查。"
}

function Remove-OrphanSubtreeFiles {
    param(
        [string]$SrcSubdir,
        [string]$DstSubdir,
        [string]$Filter
    )
    if (-not (Test-Path $DstSubdir)) {
        return
    }
    $dstFiles = Get-ChildItem -Path $DstSubdir -Filter $Filter -File -Recurse |
        Where-Object { $_.FullName -notmatch '[\\/]__pycache__[\\/]' }
    foreach ($df in $dstFiles) {
        $rel = $df.FullName.Substring($DstSubdir.Length).TrimStart('\', '/')
        $expectedSrc = Join-Path $SrcSubdir $rel
        if (-not (Test-Path $expectedSrc)) {
            Remove-Item -Path $df.FullName -Force
            Write-Host "  已清理孤立文件: $rel" -ForegroundColor DarkYellow
        }
    }
}

Write-Host "=== 4. 同步前端扩展到运行目录 ===" -ForegroundColor Cyan
if (-not (Test-Path $DstExtension)) {
    New-Item -ItemType Directory -Path $DstExtension -Force | Out-Null
}
Copy-Item -Path (Join-Path $SrcExtension "*") -Destination $DstExtension -Recurse -Force
Remove-OrphanSubtreeFiles -SrcSubdir (Join-Path $SrcExtension "overlay") -DstSubdir (Join-Path $DstExtension "overlay") -Filter "*.js"
Write-Host "已同步扩展目录 -> $DstExtension" -ForegroundColor Green

Write-Host "=== 5. 同步后端定制文件到运行目录 ===" -ForegroundColor Cyan
if (Test-Path $DstBackend) {
    foreach ($file in $BackendFiles) {
        $rel = $file.FullName.Substring($SrcBackend.Length).TrimStart('\', '/')
        $target = Join-Path $DstBackend $rel
        $targetDir = Split-Path $target -Parent
        if (-not (Test-Path $targetDir)) {
            New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
        }
        Copy-Item -Path $file.FullName -Destination $target -Force
    }
    Remove-OrphanSubtreeFiles -SrcSubdir (Join-Path $SrcBackend "store") -DstSubdir (Join-Path $DstBackend "store") -Filter "*.py"
    Write-Host "已同步 $($BackendFiles.Count) 个后端文件 -> $DstBackend" -ForegroundColor Green
} else {
    Write-Warning "未找到目标后端目录 ($DstBackend)，已跳过后端同步。"
}

Write-Host ""
$TunnelConfigPath = Join-Path $ProjectRoot "scripts\tunnel.config.json"
$namedTunnelEnabled = $false
if (Test-Path $TunnelConfigPath) {
    try {
        $tCfg = Get-Content -Path $TunnelConfigPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $enabledFlag = if ($null -ne $tCfg.enabled) { [bool]$tCfg.enabled } else { $true }
        if ($enabledFlag -and $tCfg.tunnelName -and $tCfg.origin) {
            $namedTunnelEnabled = $true
        }
    } catch {}
}
$gbCurrentlyAlive = [bool](Get-Process -Name "gemini-bridge" -ErrorAction SilentlyContinue | Select-Object -First 1)
$shouldEnsureMcp = (-not $NoRestartMcp) -and ($RestartMcp -or $namedTunnelEnabled -or (-not $gbCurrentlyAlive))

if ($shouldEnsureMcp) {
    $RunnerScript = Join-Path $ProjectRoot "scripts\run_tunnel_hidden.ps1"
    if (-not (Test-Path $RunnerScript)) {
        throw "未找到平滑重启脚本: $RunnerScript"
    }
    if ($namedTunnelEnabled -or $RestartMcp) {
        Write-Host "=== 6. 平滑重启 MCP 后端（保持隧道不断连） ===" -ForegroundColor Cyan
        & $RunnerScript -AppDataRoot $AppDataRoot -RestartMcpOnly
    } else {
        Write-Host "=== 6. 检测到 MCP 服务未运行，正在自动拉起 ===" -ForegroundColor Cyan
        & $RunnerScript -AppDataRoot $AppDataRoot
    }

    $RuntimeJson = Join-Path $AppDataRoot "runtime.json"
    if (-not (Test-Path $RuntimeJson)) {
        throw "平滑重启后未找到 runtime.json: $RuntimeJson"
    }
    $runtime = Get-Content -Path $RuntimeJson -Raw -Encoding UTF8 | ConvertFrom-Json
    $healthUrl = "http://127.0.0.1:$($runtime.port)/healthz"
    $healthOk = $false
    $lastErr = ""
    for ($attempt = 1; $attempt -le 5; $attempt++) {
        try {
            $resp = Invoke-WebRequest -Uri $healthUrl -Headers @{ "X-Gemini-Bridge-Check" = "$($runtime.nonce)" } -TimeoutSec 2 -UseBasicParsing
            $bodyText = "$($resp.Content)".Trim()
            if ($resp.StatusCode -eq 200 -and $bodyText -eq "ready") {
                $healthOk = $true
                break
            }
            $lastErr = "HTTP $($resp.StatusCode) body='$bodyText'"
        } catch {
            $lastErr = $_.Exception.Message
        }
        if ($attempt -lt 5) {
            Start-Sleep -Milliseconds 500
        }
    }
    if (-not $healthOk) {
        throw "MCP 平滑重启后 /healthz 探活失败 ($healthUrl): $lastErr"
    }

    $cfProc = Get-Process -Name "cloudflared" -ErrorAction SilentlyContinue | Select-Object -First 1
    $gbProc = Get-Process -Name "gemini-bridge" -ErrorAction SilentlyContinue | Select-Object -First 1
    Write-Host "平滑重启完成 (/healthz 200 ready): cloudflared PID=$(if ($cfProc) { $cfProc.Id } else { '无' }), gemini-bridge PID=$(if ($gbProc) { $gbProc.Id } else { '无' })" -ForegroundColor Green
    Write-Host "  提示：若本轮修改了前端扩展，请提醒用户在 chrome://extensions 点击刷新，并在 gemini.google.com 按 F5 刷新。" -ForegroundColor Yellow
} else {
    Write-Host "同步完成（已跳过 MCP 重启）！后续生效步骤：" -ForegroundColor Yellow
    Write-Host "  1. 若修改了前端扩展：在 chrome://extensions 点击刷新，并在 gemini.google.com 按 F5 刷新。"
    Write-Host "  2. 若修改了后端文件：运行 .\sync_to_appdata.ps1 -RestartMcp 或 .\scripts\manage_autostart.ps1 -Action RestartMcp 不断隧道平滑重启。"
}
