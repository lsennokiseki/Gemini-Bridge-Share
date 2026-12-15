<#
.SYNOPSIS
    查看、对比或还原 Gemini Bridge 自动保存的文件修改前 Undo 快照。
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File ".\scripts\undo_restore.ps1" -Action List
    powershell -ExecutionPolicy Bypass -File ".\scripts\undo_restore.ps1" -Action Diff -SnapshotId <id>
    powershell -ExecutionPolicy Bypass -File ".\scripts\undo_restore.ps1" -Action Restore -SnapshotId <id>
#>

param(
    [ValidateSet("List", "Diff", "Restore")]
    [string]$Action = "List",
    [string]$Project = "",
    [string]$SnapshotId = "",
    [int]$Limit = 20,
    [switch]$Force,
    [string]$AppDataRoot = (Join-Path $env:LOCALAPPDATA "GeminiBridge")
)

$ErrorActionPreference = "Stop"
$OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$IndexPath = Join-Path $AppDataRoot "undo\index.json"
$VenvPython = Join-Path $AppDataRoot "install\venv\Scripts\python.exe"

function Load-UndoIndex {
    if (-not (Test-Path $IndexPath)) {
        return @()
    }
    try {
        $raw = Get-Content -Path $IndexPath -Raw -Encoding UTF8
        if (-not $raw -or -not $raw.Trim()) {
            return @()
        }
        $parsed = $raw | ConvertFrom-Json
        if ($parsed -is [System.Array]) {
            return $parsed
        }
        if ($null -ne $parsed) {
            return @($parsed)
        }
    } catch {
        Write-Warning "读取 Undo 索引失败 ($IndexPath): $_"
    }
    return @()
}

switch ($Action) {
    "List" {
        $items = @(Load-UndoIndex)
        if ($Project) {
            $items = @($items | Where-Object { $_.project -eq $Project })
        }
        if ($items.Count -eq 0) {
            Write-Host "暂无可用的 Undo 快照记录。" -ForegroundColor Yellow
            return
        }
        [array]::Reverse($items)
        if ($Limit -gt 0 -and $items.Count -gt $Limit) {
            $items = $items[0..($Limit - 1)]
        }

        $rows = foreach ($it in $items) {
            [PSCustomObject]@{
                SnapshotId = $it.snapshot_id
                Time       = $it.created_at
                Project    = $it.project
                Action     = $it.action
                Bytes      = $it.bytes_before
                RelPath    = $it.rel_path
                Restored   = if ($it.restored) { "Yes" } else { "No" }
            }
        }
        $rows | Format-Table -AutoSize
    }

    "Diff" {
        if (-not $SnapshotId) {
            throw "执行 Diff 需要指定 -SnapshotId。"
        }
        if (-not (Test-Path $VenvPython)) {
            throw "未找到本机 venv Python: $VenvPython"
        }
        $diffLines = & $VenvPython -m gemini_bridge.cli undo diff $SnapshotId
        if ($LASTEXITCODE -ne 0) {
            throw "获取快照差异失败 (SnapshotId=$SnapshotId)。"
        }
        foreach ($line in $diffLines) {
            $s = [string]$line
            if ($s.StartsWith("+++") -or $s.StartsWith("---")) {
                Write-Host $s -ForegroundColor Yellow
            } elseif ($s.StartsWith("@@")) {
                Write-Host $s -ForegroundColor Cyan
            } elseif ($s.StartsWith("+")) {
                Write-Host $s -ForegroundColor Green
            } elseif ($s.StartsWith("-")) {
                Write-Host $s -ForegroundColor Red
            } else {
                Write-Host $s
            }
        }
    }

    "Restore" {
        if (-not $SnapshotId) {
            throw "执行 Restore 需要指定 -SnapshotId。"
        }
        if (-not (Test-Path $VenvPython)) {
            throw "未找到本机 venv Python: $VenvPython"
        }
        $items = @(Load-UndoIndex)
        $entry = $items | Where-Object { $_.snapshot_id -eq $SnapshotId } | Select-Object -First 1
        if (-not $entry) {
            throw "未找到快照记录: $SnapshotId"
        }

        Write-Host "=== 准备还原 Undo 快照 ===" -ForegroundColor Cyan
        Write-Host "SnapshotId : $($entry.snapshot_id)"
        Write-Host "时间       : $($entry.created_at)"
        Write-Host "项目       : $($entry.project)"
        Write-Host "目标文件   : $($entry.abs_path)"
        Write-Host "快照体积   : $($entry.bytes_before) bytes"

        if (-not $Force) {
            $ans = Read-Host "输入 y 确认还原"
            if ($ans -notin @("y", "Y", "yes", "YES")) {
                Write-Host "已取消还原。" -ForegroundColor Yellow
                return
            }
        }

        $outRaw = & $VenvPython -m gemini_bridge.cli undo restore $SnapshotId
        if ($LASTEXITCODE -ne 0) {
            throw "还原快照失败 (SnapshotId=$SnapshotId)。"
        }
        $res = ($outRaw | Out-String) | ConvertFrom-Json
        Write-Host "还原成功: $($res.path) ($($res.bytes_restored) bytes)" -ForegroundColor Green
        if ($res.reverse_snapshot_id) {
            Write-Host "已自动保存反悔快照: $($res.reverse_snapshot_id)" -ForegroundColor Cyan
        }
    }
}
