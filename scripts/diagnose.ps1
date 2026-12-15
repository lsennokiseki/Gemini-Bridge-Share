<#
.SYNOPSIS
    Gemini Bridge 只读一键故障诊断脚本（不修改任何配置或数据库）。
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File "<项目目录>\scripts\diagnose.ps1"
    powershell -ExecutionPolicy Bypass -File "<项目目录>\scripts\diagnose.ps1" -Hours 24 -OnlyErrors -IncludeSnapshot
#>

param(
    [int]$TraceLimit = 5,
    [int]$ActivityLimit = 10,
    [string]$AppDataRoot = (Join-Path $env:LOCALAPPDATA "GeminiBridge"),
    [double]$Hours = 0,
    [string]$Cid = "",
    [string]$Project = "",
    [switch]$OnlyErrors,
    [switch]$IncludeSnapshot
)

$ErrorActionPreference = "Stop"
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = $Utf8NoBom
[Console]::OutputEncoding = $Utf8NoBom
$env:PYTHONUTF8 = "1"
$env:PYTHONIOENCODING = "utf-8"

$RuntimeJson = Join-Path $AppDataRoot "runtime.json"
$DbPath = Join-Path $AppDataRoot "control.sqlite3"
$TracePath = Join-Path $AppDataRoot "logs\mcp_trace.jsonl"
$TracePrevPath = Join-Path $AppDataRoot "logs\mcp_trace.prev.jsonl"
$SnapshotPath = Join-Path $AppDataRoot "logs\dom_snapshot.json"
$TunnelLog = Join-Path $AppDataRoot "logs\tunnel.log"
$TunnelErrLog = Join-Path $AppDataRoot "logs\tunnel.err.log"
$CloudflaredErrLog = Join-Path $AppDataRoot "logs\cloudflared.err.log"
$VenvPython = Join-Path $AppDataRoot "install\venv\Scripts\python.exe"
$AutostartScript = Join-Path $PSScriptRoot "manage_autostart.ps1"

function Invoke-DiagPython {
    param(
        [string]$PythonExe,
        [string]$ScriptText,
        [hashtable]$EnvVars
    )
    $prevEnv = @{}
    foreach ($k in $EnvVars.Keys) {
        $prevEnv[$k] = [Environment]::GetEnvironmentVariable($k, "Process")
        [Environment]::SetEnvironmentVariable($k, [string]$EnvVars[$k], "Process")
    }
    try {
        $ScriptText | & $PythonExe -
    } finally {
        foreach ($k in $EnvVars.Keys) {
            [Environment]::SetEnvironmentVariable($k, $prevEnv[$k], "Process")
        }
    }
}

$PythonExe = if (Test-Path $VenvPython) {
    $VenvPython
} elseif (Get-Command python -ErrorAction SilentlyContinue) {
    (Get-Command python).Source
} else {
    $null
}

Write-Host "================ 1. 服务、自启与隧道状态 ================" -ForegroundColor Cyan
if (Test-Path $AutostartScript) {
    & $AutostartScript -Action Status
} else {
    Write-Warning "未找到 $AutostartScript"
}

Write-Host ""
Write-Host "================ 2. 本地端口连通性检查 ================" -ForegroundColor Cyan
if (Test-Path $RuntimeJson) {
    try {
        $rt = Get-Content $RuntimeJson -Raw -Encoding UTF8 | ConvertFrom-Json
        $port = [int]$rt.port
        $client = New-Object System.Net.Sockets.TcpClient
        $iar = $client.BeginConnect("127.0.0.1", $port, $null, $null)
        $ok = $iar.AsyncWaitHandle.WaitOne(1000, $false)
        if ($ok -and $client.Connected) {
            $client.EndConnect($iar)
            Write-Host "127.0.0.1:$port 监听正常 (authMode=$($rt.authMode), mcpPath=$($rt.mcpPath))" -ForegroundColor Green
        } else {
            Write-Host "127.0.0.1:$port 未响应（服务可能未启动或端口已变更）" -ForegroundColor Red
        }
        $client.Close()

        $origin = [string]$rt.origin
        if ($origin -match '^https?://') {
            $pubUrl = "$($origin.TrimEnd('/'))/healthz"
            try {
                $pubResp = Invoke-WebRequest -Uri $pubUrl -UseBasicParsing -TimeoutSec 4 -ErrorAction Stop
                $pubBody = ([string]$pubResp.Content).Trim()
                Write-Host "公网隧道 $pubUrl 正常 ($($pubResp.StatusCode) $pubBody)" -ForegroundColor Green
            } catch {
                $code = if ($_.Exception.Response) { [int]$_.Exception.Response.StatusCode } else { "NO_RESP" }
                Write-Host "公网隧道 $pubUrl 异常 ($code): $($_.Exception.Message)" -ForegroundColor Yellow
            }
        }
    } catch {
        Write-Warning "读取 runtime.json 或检测端口失败: $_"
    }
} else {
    Write-Host "未找到 runtime.json（隧道服务尚未就绪）" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "================ 3. 控制面数据库摘要（只读） ================" -ForegroundColor Cyan
if ((Test-Path $DbPath) -and $PythonExe) {
    $dbPy = @'
import datetime, os, pathlib, sqlite3, time

db_path = os.environ.get('GB_DIAG_DB_PATH', '')
act_limit = int(os.environ.get('GB_DIAG_ACTIVITY_LIMIT', '10') or '10')
cid_filter = (os.environ.get('GB_DIAG_CID', '') or '').strip().lower()
proj_filter = (os.environ.get('GB_DIAG_PROJECT', '') or '').strip().lower()
only_errors = os.environ.get('GB_DIAG_ONLY_ERRORS', '0') == '1'

db_uri = pathlib.Path(db_path).as_uri() + '?mode=ro'
con = sqlite3.connect(db_uri, uri=True)
con.row_factory = sqlite3.Row
try:
    tables = {
        r['name']
        for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
    }

    conns = con.execute('SELECT id, label FROM connections ORDER BY id').fetchall() if 'connections' in tables else []
    counts = (
        {r['cid']: r['cnt'] for r in con.execute('SELECT cid, COUNT(*) AS cnt FROM policies GROUP BY cid')}
        if 'policies' in tables else {}
    )
    print(f'[Connections] 共 {len(conns)} 个已配对连接:')
    for c in conns:
        print(f"  - {c['id']} | {c['label']} | 已授权项目数={counts.get(c['id'], 0)}")

    if 'activity' in tables:
        where_clauses = []
        params = []
        if cid_filter:
            where_clauses.append("LOWER(COALESCE(cid, '')) LIKE ?")
            params.append(f'%{cid_filter}%')
        if proj_filter:
            where_clauses.append("LOWER(COALESCE(project, '')) = ?")
            params.append(proj_filter)
        if only_errors:
            where_clauses.append("LOWER(COALESCE(status, '')) NOT IN ('succeeded', 'approved', 'ok')")
        where_sql = ('WHERE ' + ' AND '.join(where_clauses)) if where_clauses else ''
        sql = f'SELECT seq, cid, project, action, status, summary, log FROM activity {where_sql} ORDER BY seq DESC LIMIT ?'
        acts = con.execute(sql, params + [act_limit]).fetchall()
        print(f'\n[Recent Activity] 最近 {len(acts)} 条 (上限 {act_limit}):')
        for a in acts:
            cid_short = (a['cid'] or '')[-8:]
            extra = f" | log={str(a['log'])[:120]}" if a['log'] else ''
            print(f"  #{a['seq']} [{a['status']}] {a['action']} ({a['project']}, ..{cid_short}): {a['summary']}{extra}")

    if 'approvals' in tables:
        ap_where = []
        ap_params = []
        if only_errors:
            ap_where.append("LOWER(COALESCE(status, '')) NOT IN ('succeeded', 'approved', 'ok')")
        else:
            ap_where.append("status IN ('pending','failed','stale')")
        if cid_filter:
            ap_where.append("LOWER(COALESCE(cid, '')) LIKE ?")
            ap_params.append(f'%{cid_filter}%')
        if proj_filter:
            ap_where.append("LOWER(COALESCE(project, '')) = ?")
            ap_params.append(proj_filter)
        ap_sql = (
            'SELECT id, cid, project, action, status, impact FROM approvals '
            'WHERE ' + ' AND '.join(ap_where) + ' ORDER BY created DESC LIMIT 5'
        )
        pending_or_err = con.execute(ap_sql, ap_params).fetchall()
        if pending_or_err:
            print('\n[Approvals] 待处理或异常审批:')
            for ap in pending_or_err:
                cid_short = (ap['cid'] or '')[-8:]
                print(f"  - {ap['id']} [{ap['status']}] {ap['action']} ({ap['project']}, ..{cid_short}): {ap['impact']}")

    print('\n[并发与积压]')
    now_ts = time.time()
    if 'active_tool_calls' in tables:
        active_rows = con.execute(
            'SELECT instance, id, project, action, started FROM active_tool_calls ORDER BY started ASC'
        ).fetchall()
        print(f'  active_tool_calls: {len(active_rows)} 条活跃调用')
        for r in active_rows[:10]:
            age_s = max(0.0, now_ts - float(r['started'] or now_ts))
            print(f"    - {r['id']} | {r['action']} ({r['project']}) | age_s={age_s:.1f}s")
    if 'local_job_controls' in tables:
        job_rows = con.execute(
            'SELECT instance, id, approval_id, cid, requested, finished, outcome '
            'FROM local_job_controls '
            'ORDER BY CASE WHEN finished IS NULL THEN 0 ELSE 1 END, COALESCE(finished, 0) DESC LIMIT 5'
        ).fetchall()
        unfinished_cnt = sum(1 for r in job_rows if r['finished'] is None)
        print(f'  local_job_controls: 最近 {len(job_rows)} 条 (未完成={unfinished_cnt})')
        for r in job_rows:
            cid_short = (r['cid'] or '')[-8:]
            state_txt = 'running' if r['finished'] is None else f"finished({r['outcome'] or '-'})"
            print(f"    - {r['id']} | approval={r['approval_id'] or '-'} | ..{cid_short} | requested={r['requested']} | {state_txt}")
    if 'session_handoffs' in tables:
        grp_rows = con.execute(
            'SELECT status, COUNT(*) AS cnt FROM session_handoffs GROUP BY status ORDER BY cnt DESC'
        ).fetchall()
        summary_txt = ', '.join(f"{r['status']}={r['cnt']}" for r in grp_rows) if grp_rows else '0'
        print(f'  session_handoffs: {summary_txt}')
        active_handoffs = con.execute(
            "SELECT id, project, title, updated FROM session_handoffs WHERE status = 'active' ORDER BY updated DESC LIMIT 3"
        ).fetchall()
        for h in active_handoffs:
            upd_txt = datetime.datetime.fromtimestamp(float(h['updated'])).strftime('%Y-%m-%d %H:%M:%S') if h['updated'] else '-'
            print(f"    - {h['id']} ({h['project']}) | {str(h['title'])[:60]} | updated={upd_txt}")
finally:
    con.close()
'@
    Invoke-DiagPython -PythonExe $PythonExe -ScriptText $dbPy -EnvVars @{
        GB_DIAG_DB_PATH = $DbPath
        GB_DIAG_ACTIVITY_LIMIT = $ActivityLimit
        GB_DIAG_CID = $Cid
        GB_DIAG_PROJECT = $Project
        GB_DIAG_ONLY_ERRORS = $(if ($OnlyErrors) { "1" } else { "0" })
    }
} else {
    Write-Host "跳过数据库检查（未找到 control.sqlite3 或 Python）" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "================ 4. 工具调用追踪日志 (mcp_trace.jsonl) ================" -ForegroundColor Cyan
if (((Test-Path $TracePath) -or (Test-Path $TracePrevPath)) -and $PythonExe) {
    $tracePy = @'
import datetime, json, os, pathlib

trace_path = pathlib.Path(os.environ.get('GB_DIAG_TRACE_PATH', ''))
prev_path = pathlib.Path(os.environ.get('GB_DIAG_TRACE_PREV_PATH', ''))
trace_limit = int(os.environ.get('GB_DIAG_TRACE_LIMIT', '5') or '5')
hours = float(os.environ.get('GB_DIAG_HOURS', '0') or '0')
cid_filter = (os.environ.get('GB_DIAG_CID', '') or '').strip().lower()
proj_filter = (os.environ.get('GB_DIAG_PROJECT', '') or '').strip().lower()
only_errors = os.environ.get('GB_DIAG_ONLY_ERRORS', '0') == '1'

now_dt = datetime.datetime.now().astimezone()
local_tz = now_dt.tzinfo

def parse_ts(raw):
    if not raw:
        return None
    s = str(raw).strip()
    if s.endswith('Z'):
        s = s[:-1] + '+00:00'
    try:
        dt = datetime.datetime.fromisoformat(s)
    except Exception:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=local_tz)
    return dt

def format_args_brief(args_val):
    if not isinstance(args_val, dict):
        return ''
    parts = []
    for k in ('path', 'command'):
        v = args_val.get(k)
        if v:
            sv = str(v).replace('\r', ' ').replace('\n', ' ')
            if len(sv) > 80:
                sv = sv[:80] + '...'
            parts.append(f'{k}={sv}')
    return ' | '.join(parts)

def extract_error_reason(entry):
    err = entry.get('error')
    if err:
        if isinstance(err, dict):
            msg = err.get('message') or err.get('error') or err.get('stderr_tail') or json.dumps(err, ensure_ascii=False)
        else:
            msg = str(err)
        msg = msg.replace('\r', ' ').replace('\n', ' ')
        return msg[:160] + ('...' if len(msg) > 160 else '')
    rs = entry.get('result_summary')
    if isinstance(rs, str) and rs.strip():
        try:
            parsed = json.loads(rs)
            if isinstance(parsed, dict):
                rs = parsed
        except Exception:
            s = rs.replace('\r', ' ').replace('\n', ' ')
            return s[:160] + ('...' if len(s) > 160 else '')
    if isinstance(rs, dict):
        tail = rs.get('stderr_tail') or rs.get('stdout_tail')
        if tail:
            s = str(tail).replace('\r', ' ').replace('\n', ' ')
            if rs.get('exit_code') is not None:
                s = f"exit={rs.get('exit_code')} {s}"
            return s[:160] + ('...' if len(s) > 160 else '')
        if rs.get('exit_code') is not None:
            return f"exit_code={rs.get('exit_code')}"
        s = json.dumps(rs, ensure_ascii=False).replace('\r', ' ').replace('\n', ' ')
        return s[:160] + ('...' if len(s) > 160 else '')
    return '-'

items = []
seen_raw = set()
loaded_files = []
for p in (prev_path, trace_path):
    if p and p.is_file():
        loaded_files.append(p.name)
        for raw in p.read_text(encoding='utf-8', errors='replace').splitlines():
            if not raw.strip() or raw in seen_raw:
                continue
            seen_raw.add(raw)
            try:
                items.append(json.loads(raw))
            except Exception:
                pass

filtered = []
for x in items:
    if hours > 0:
        dt = parse_ts(x.get('ts'))
        if dt is None or (now_dt - dt).total_seconds() > hours * 3600.0:
            continue
    if cid_filter and cid_filter not in str(x.get('cid') or '').lower():
        continue
    if proj_filter and str(x.get('project') or '').lower() != proj_filter:
        continue
    filtered.append(x)

status_counts = {}
for x in filtered:
    st = str(x.get('status') or 'unknown')
    status_counts[st] = status_counts.get(st, 0) + 1

errs = [x for x in filtered if x.get('status') != 'succeeded']
dist_txt = ', '.join(f'{k}={v}' for k, v in sorted(status_counts.items())) or '无'
src_txt = '+'.join(loaded_files)
print(f'来源 [{src_txt}] | 原始 {len(items)} 条 | 匹配 {len(filtered)} 条 | 异常/非成功 {len(errs)} 条 | 分布: {dist_txt}')

agg = {}
for x in filtered:
    cid_tail = (str(x.get('cid') or '')[-8:]) or '-'
    tool = str(x.get('tool') or '-')
    key = (cid_tail, tool)
    rec = agg.get(key)
    if rec is None:
        rec = {'cnt': 0, 'err': 0, 'dur_sum': 0.0, 'dur_cnt': 0, 'dur_max': 0.0}
        agg[key] = rec
    rec['cnt'] += 1
    if x.get('status') not in ('succeeded', 'running'):
        rec['err'] += 1
    dur = x.get('duration_ms')
    if isinstance(dur, (int, float)):
        rec['dur_sum'] += float(dur)
        rec['dur_cnt'] += 1
        if float(dur) > rec['dur_max']:
            rec['dur_max'] = float(dur)

agg_rows = list(agg.items())
if only_errors:
    agg_rows = [item for item in agg_rows if item[1]['err'] > 0]
agg_rows.sort(key=lambda kv: (-kv[1]['err'], -kv[1]['cnt'], kv[0][1]))
if agg_rows:
    print('\n按 (cid尾缀, tool) 聚合统计 (Top 12):')
    for (cid_tail, tool), r in agg_rows[:12]:
        avg_ms = (r['dur_sum'] / r['dur_cnt']) if r['dur_cnt'] else 0.0
        print(f"  ..{cid_tail:<8} | {tool:<24} | 总={r['cnt']:<4} 异常={r['err']:<3} avg={avg_ms:.0f}ms max={r['dur_max']:.0f}ms")

if errs:
    print(f'\n最近异常/非成功明细 (最多 {trace_limit} 条):')
    for x in errs[-trace_limit:]:
        cid_tail = (str(x.get('cid') or '')[-8:]) or '-'
        args_brief = format_args_brief(x.get('args'))
        args_part = f' | {args_brief}' if args_brief else ''
        reason = extract_error_reason(x)
        print(f"  [{x.get('ts')}] ..{cid_tail} {x.get('tool')} ({x.get('project')}, {x.get('status')}){args_part} -> {reason}")
elif only_errors:
    print('无匹配的异常/非成功记录。')

if not only_errors and filtered:
    last = filtered[-1]
    cid_tail = (str(last.get('cid') or '')[-8:]) or '-'
    print(f"\n最新一条记录: [{last.get('ts')}] ..{cid_tail} {last.get('tool')} -> {last.get('status')} ({last.get('duration_ms')}ms)")
'@
    Invoke-DiagPython -PythonExe $PythonExe -ScriptText $tracePy -EnvVars @{
        GB_DIAG_TRACE_PATH = $TracePath
        GB_DIAG_TRACE_PREV_PATH = $TracePrevPath
        GB_DIAG_TRACE_LIMIT = $TraceLimit
        GB_DIAG_HOURS = $Hours
        GB_DIAG_CID = $Cid
        GB_DIAG_PROJECT = $Project
        GB_DIAG_ONLY_ERRORS = $(if ($OnlyErrors) { "1" } else { "0" })
    }
} else {
    Write-Host "未找到 mcp_trace.jsonl" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "================ 5. 后台隧道日志尾部 ================" -ForegroundColor Cyan
$hasTunnelLog = $false
if (Test-Path $TunnelErrLog) {
    $hasTunnelLog = $true
    Write-Host "--- tunnel.err.log (最后 8 行) ---" -ForegroundColor Gray
    Get-Content $TunnelErrLog -Tail 8 -Encoding UTF8
}
if (Test-Path $TunnelLog) {
    $hasTunnelLog = $true
    Write-Host "--- tunnel.log (最后 8 行) ---" -ForegroundColor Gray
    Get-Content $TunnelLog -Tail 8 -Encoding UTF8
}
if (Test-Path $CloudflaredErrLog) {
    $hasTunnelLog = $true
    Write-Host "--- cloudflared.err.log (最后 8 行) ---" -ForegroundColor Gray
    Get-Content $CloudflaredErrLog -Tail 8 -Encoding UTF8
}
if (-not $hasTunnelLog) {
    Write-Host "暂无后台自启隧道日志（手工命令行启动时日志直接输出在终端）" -ForegroundColor Gray
}

if ($IncludeSnapshot) {
    Write-Host ""
    Write-Host "================ 6. 网页 DOM 快照摘要 (dom_snapshot.json) ================" -ForegroundColor Cyan
    if ((Test-Path $SnapshotPath) -and $PythonExe) {
        $snapPy = @'
import json, os, pathlib

p = pathlib.Path(os.environ.get('GB_DIAG_SNAPSHOT_PATH', ''))
try:
    snap = json.loads(p.read_text(encoding='utf-8', errors='replace'))
except Exception as exc:
    print(f'解析 dom_snapshot.json 失败: {exc}')
    raise SystemExit(0)

meta = snap.get('meta') or {}
print(
    f"capturedAt={meta.get('capturedAt', '-')} | extVer={meta.get('extensionVersion', '-')} | "
    f"pathKind={meta.get('pathKind', '-')} | tabSessionId={meta.get('tabSessionId', '-')}"
)

consent_diag = meta.get('consentDiag') or snap.get('consentDiag')
if isinstance(consent_diag, dict):
    print(
        f"consentDiag: skip={consent_diag.get('skipWebConsent')} paused={consent_diag.get('paused')} "
        f"turnAge={consent_diag.get('turnSendAgeMs')} homeAge={consent_diag.get('pendingHomeSendAgeMs')} "
        f"homeMatched={consent_diag.get('recentHomeRedirectMatched')} "
        f"detected={consent_diag.get('detectedConsentCount')} hijacked={consent_diag.get('hijackedDomCount')}"
    )

cards = snap.get('consentCards') or []
print(f'consentCards: {len(cards)} 张')
for idx, c in enumerate(cards[:5]):
    if not isinstance(c, dict):
        continue
    btns = c.get('buttons') or []
    btn_summary = ', '.join(
        f"{b.get('text') or b.get('ariaLabel') or b.get('label') or '?'}(disabled={bool(b.get('disabled'))})"
        for b in btns[:4] if isinstance(b, dict)
    )
    print(f"  [{idx + 1}] tag={c.get('tag', '-')} hijacked={c.get('hijackedAttr', '-')} btns={len(btns)} [{btn_summary}]")

trace_tail = snap.get('webTraceTail') or []
print(f'webTraceTail (最近 {min(10, len(trace_tail))}/{len(trace_tail)} 条):')
for item in trace_tail[-10:]:
    if not isinstance(item, dict):
        continue
    extras = []
    for k, v in item.items():
        if k in ('ts', 'tab', 'ev', 'path', 'project'):
            continue
        extras.append(f'{k}={v}')
    extra_txt = (' ' + ' '.join(extras[:5])) if extras else ''
    print(f"  [{item.get('ts', '-')}] {item.get('tab', '-')} {item.get('ev', '-')} {item.get('path', '-')}{extra_txt}")
'@
        Invoke-DiagPython -PythonExe $PythonExe -ScriptText $snapPy -EnvVars @{
            GB_DIAG_SNAPSHOT_PATH = $SnapshotPath
        }
    } else {
        Write-Host "未找到 dom_snapshot.json（$SnapshotPath）" -ForegroundColor Yellow
    }
}
