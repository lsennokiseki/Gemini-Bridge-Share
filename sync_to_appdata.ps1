<#
.SYNOPSIS
    校验本项目中的前端扩展与后端定制代码语法，并同步到本机 GeminiBridge 运行目录。
#>

param(
    [string]$AppDataRoot = (Join-Path $env:LOCALAPPDATA "GeminiBridge"),
    [switch]$RestartMcp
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
$BackendFiles = @(
    (Join-Path $SrcBackend "project_registry.py"),
    (Join-Path $SrcBackend "service.py"),
    (Join-Path $SrcBackend "permission_engine.py"),
    (Join-Path $SrcBackend "permission_scope.py"),
    (Join-Path $SrcBackend "project_edit.py"),
    (Join-Path $SrcBackend "windows_jobs.py"),
    (Join-Path $SrcBackend "windows_shell.py"),
    (Join-Path $SrcBackend "cli.py"),
    (Join-Path $SrcBackend "files.py"),
    (Join-Path $SrcBackend "control_store.py"),
    (Join-Path $SrcBackend "native_host.py"),
    (Join-Path $SrcBackend "antigravity_sessions.py"),
    (Join-Path $SrcBackend "command_runtime.py"),
    (Join-Path $SrcBackend "powershell_guard.py"),
    (Join-Path $SrcBackend "undo_store.py"),
    (Join-Path $SrcBackend "session_handoff.py")
)
if (Test-Path $VenvPython) {
    & $VenvPython -m py_compile $BackendFiles
    if ($LASTEXITCODE -ne 0) {
        throw "后端 Python 语法检查未通过，已中止同步。"
    }
    Write-Host "后端 Python 语法检查通过。" -ForegroundColor Green
} else {
    Write-Warning "未找到 venv Python ($VenvPython)，跳过 Python 语法检查。"
}

Write-Host "=== 4. 同步前端扩展到运行目录 ===" -ForegroundColor Cyan
if (-not (Test-Path $DstExtension)) {
    New-Item -ItemType Directory -Path $DstExtension -Force | Out-Null
}
Copy-Item -Path (Join-Path $SrcExtension "*") -Destination $DstExtension -Recurse -Force
Write-Host "已同步扩展目录 -> $DstExtension" -ForegroundColor Green

Write-Host "=== 5. 同步后端定制文件到运行目录 ===" -ForegroundColor Cyan
if (Test-Path $DstBackend) {
    foreach ($file in $BackendFiles) {
        $name = Split-Path $file -Leaf
        Copy-Item -Path $file -Destination (Join-Path $DstBackend $name) -Force
    }
    Write-Host "已同步后端文件 -> $DstBackend" -ForegroundColor Green
} else {
    Write-Warning "未找到目标后端目录 ($DstBackend)，已跳过后端同步。"
}

Write-Host ""
if ($RestartMcp) {
    $RunnerScript = Join-Path $ProjectRoot "scripts\run_tunnel_hidden.ps1"
    if (-not (Test-Path $RunnerScript)) {
        throw "未找到平滑重启脚本: $RunnerScript"
    }
    Write-Host "=== 6. 平滑重启 MCP 后端（保持隧道不断连） ===" -ForegroundColor Cyan
    & $RunnerScript -AppDataRoot $AppDataRoot -RestartMcpOnly
    $cfProc = Get-Process -Name "cloudflared" -ErrorAction SilentlyContinue | Select-Object -First 1
    $gbProc = Get-Process -Name "gemini-bridge" -ErrorAction SilentlyContinue | Select-Object -First 1
    Write-Host "平滑重启完成: cloudflared PID=$(if ($cfProc) { $cfProc.Id } else { '无' }), gemini-bridge PID=$(if ($gbProc) { $gbProc.Id } else { '无' })" -ForegroundColor Green
} else {
    Write-Host "同步完成！后续生效步骤：" -ForegroundColor Yellow
    Write-Host "  1. 若修改了前端扩展：在 chrome://extensions 点击刷新，并在 gemini.google.com 按 F5 刷新。"
    Write-Host "  2. 若修改了后端文件：运行 .\sync_to_appdata.ps1 -RestartMcp 或 .\scripts\manage_autostart.ps1 -Action RestartMcp 不断隧道平滑重启。"
}
