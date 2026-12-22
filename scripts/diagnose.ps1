<#
.SYNOPSIS
    Gemini Bridge 只读一键故障诊断脚本（不修改任何配置或数据库）。
.EXAMPLE
    powershell -ExecutionPolicy Bypass -File "<项目目录>\scripts\diagnose.ps1"
    powershell -ExecutionPolicy Bypass -File "<项目目录>\scripts\diagnose.ps1" -Snapshot -TraceTail 15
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
    [switch]$IncludeSnapshot,
    [switch]$Snapshot,
    [int]$TraceTail = 15,
    [switch]$Bundle,
    [switch]$Summary,
    [switch]$CheckTools
)

$TraceTail = [Math]::Max(1, [Math]::Min(50, $TraceTail))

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
$DebugBundlePath = Join-Path $AppDataRoot "logs\debug_bundle.json"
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

function Show-SnapshotSummary {
    param([bool]$IncludeMcpTrace = $false)
    if ($IncludeMcpTrace) {
        Write-Host "=== Gemini Bridge 快照与追踪单屏摘要 (-Snapshot) ===" -ForegroundColor Cyan
    } else {
        Write-Host ""
        Write-Host "================ 6. 网页 DOM 快照摘要 (dom_snapshot.json) ================" -ForegroundColor Cyan
    }
    if (-not $PythonExe) {
        Write-Host "未找到 Python 解释器，无法解析快照。" -ForegroundColor Yellow
        return
    }
    $snapSummaryPy = @'
import datetime, json, os, pathlib

snap_path = pathlib.Path(os.environ.get('GB_DIAG_SNAPSHOT_PATH', ''))
trace_path = pathlib.Path(os.environ.get('GB_DIAG_TRACE_PATH', ''))
prev_path = pathlib.Path(os.environ.get('GB_DIAG_TRACE_PREV_PATH', ''))
trace_tail_n = max(1, min(50, int(os.environ.get('GB_DIAG_TRACE_TAIL', '15') or '15')))
trace_limit = max(1, int(os.environ.get('GB_DIAG_TRACE_LIMIT', '5') or '5'))
hours = float(os.environ.get('GB_DIAG_HOURS', '0') or '0')
proj_filter = (os.environ.get('GB_DIAG_PROJECT', '') or '').strip().lower()
only_errors = os.environ.get('GB_DIAG_ONLY_ERRORS', '0') == '1'
include_mcp = os.environ.get('GB_DIAG_INCLUDE_MCP_TRACE', '0') == '1'


def short_val(v, limit=60):
    if isinstance(v, (dict, list)):
        s = json.dumps(v, ensure_ascii=False, separators=(',', ':'))
    else:
        s = str(v)
    s = s.replace('\r', ' ').replace('\n', ' ')
    return s if len(s) <= limit else s[:limit] + '...'


def fmt_ts_short(raw):
    s = str(raw or '-')
    if 'T' in s:
        s = s.split('T', 1)[1]
    return s[:12]


if not snap_path.is_file():
    print(f'[Snapshot] 未找到 dom_snapshot.json ({snap_path})')
else:
    snap = None
    try:
        snap = json.loads(snap_path.read_text(encoding='utf-8', errors='replace'))
        if not isinstance(snap, dict):
            print('[Snapshot] dom_snapshot.json 顶层非对象')
            snap = None
    except Exception as exc:
        print(f'[Snapshot] 解析 dom_snapshot.json 失败: {exc}')

    if snap is not None:
        meta = snap.get('meta') if isinstance(snap.get('meta'), dict) else {}
        vp = meta.get('viewport') if isinstance(meta.get('viewport'), dict) else {}
        vp_txt = f"{vp.get('w', vp.get('width', '-'))}x{vp.get('h', vp.get('height', '-'))}" if vp else '-'
        print(
            f"[Meta] capturedAt={meta.get('capturedAt', '-')} | extVer={meta.get('extensionVersion', '-')} | "
            f"pathKind={meta.get('pathKind', '-')} | isHome={meta.get('isHome', '-')} | "
            f"tab={meta.get('tabSessionId', '-')} | vp={vp_txt} | conn={meta.get('effectiveConnectorName', '-')}"
        )
        ml = meta.get('modelLock') if isinstance(meta.get('modelLock'), dict) else None
        if ml is not None:
            print(
                f"[ModelLock] enabled={ml.get('enabled')} | target={ml.get('target', '-')} | "
                f"thinking={ml.get('thinkingTarget', '-')} | chatMode={ml.get('chatModeTarget', '-')}"
            )
        else:
            print('[ModelLock] modelLock: null')

        comp = snap.get('composer') if isinstance(snap.get('composer'), dict) else {}
        editors = comp.get('editors') if isinstance(comp.get('editors'), list) else []
        primary_ed = next((e for e in editors if isinstance(e, dict) and e.get('isPrimaryDetected')), None)
        prim_txt = f"{primary_ed.get('tag', '-')}/{primary_ed.get('role', '-')}" if primary_ed else '-'
        eng = comp.get('detectedEngine')
        if isinstance(eng, dict):
            eng_txt = f"{eng.get('engine', '-')}({eng.get('confidence', '-')}, ins={eng.get('workingInsertMethod', '-')})"
        else:
            eng_txt = str(eng if eng is not None else '-')
        print(
            f"[Composer] detectedEngine={eng_txt} | pillFound={comp.get('pillFound')} "
            f"pillExplicit={comp.get('pillExplicit')} pillTag={comp.get('pillTag', '-')} | "
            f"editors={len(editors)} (primary={prim_txt})"
        )
        es = comp.get('editorStructure') if isinstance(comp.get('editorStructure'), dict) else None
        if es:
            inodes = es.get('inlineNodes') if isinstance(es.get('inlineNodes'), list) else []
            hit_conn = sum(1 for n in inodes if isinstance(n, dict) and n.get('matchesConnector'))
            hit_bom = sum(1 for n in inodes if isinstance(n, dict) and n.get('hasBom'))
            print(
                f"  editorStructure: tag={es.get('tag', '-')} children={es.get('childElementCount', '-')} "
                f"textLen={es.get('textLen', '-')} hasBom={es.get('hasBom')} hasZW={es.get('hasZeroWidth')} "
                f"hasConn={es.get('containsConnectorName')} inlineNodes={len(inodes)}(conn={hit_conn},bom={hit_bom})"
            )
        ps = comp.get('pillStructure') if isinstance(comp.get('pillStructure'), list) else []
        if ps:
            hits = [
                f"{p.get('tag', '-')}/{p.get('role', '-')}/{short_val(p.get('safeLabel', ''), 24)}"
                for p in ps
                if isinstance(p, dict) and (p.get('matchesConnector') or p.get('hasBom'))
            ][:3]
            print(f"  pillStructure: total={len(ps)} hits={len(hits)} [{', '.join(hits)}]")

        rs = snap.get('runtimeState') if isinstance(snap.get('runtimeState'), dict) else {}
        print(
            f"[Runtime] path={rs.get('path', '-')} | proj={rs.get('selectedProjectId', '-') or '-'} | "
            f"draft={rs.get('connectorDraftActive')} | lockPend={rs.get('modelLockPending')} | "
            f"autoAtt={rs.get('autoActivateAttempted')} | comp={rs.get('isEditorComposing')} | "
            f"inputAge={rs.get('lastEditorInputAgeMs', '-')}ms | drawer={rs.get('drawerOpen')} | "
            f"approvals={rs.get('activeApprovalsCount', 0)}"
        )
        cl = rs.get('composerLock') if isinstance(rs.get('composerLock'), dict) else (
            snap.get('composerLock') if isinstance(snap.get('composerLock'), dict) else None
        )
        if cl:
            print(
                f"[ComposerLock] locked={cl.get('locked')} | holder={cl.get('holder', '-')} | "
                f"epoch={cl.get('epoch', '-')} | heldMs={cl.get('heldMs', '-')} | "
                f"cooldown={cl.get('cooldownActive')} | lastPreempt={cl.get('lastPreemptReason', '-')}"
            )

        fsm = snap.get('fsmSnapshot') if isinstance(snap.get('fsmSnapshot'), dict) else None
        if fsm:
            print(
                f"[FSM] state={fsm.get('state', '-')} | runAtt={fsm.get('runAttempt', '-')} | "
                f"deferAtt={fsm.get('deferAttempt', '-')} | pendNext={fsm.get('pendingNextTurn')}"
            )
            trans = fsm.get('transitions') if isinstance(fsm.get('transitions'), list) else []
            for tr in trans[-5:]:
                if not isinstance(tr, dict):
                    continue
                print(
                    f"  [{fmt_ts_short(tr.get('ts'))}] {tr.get('from', '-')}->{tr.get('to', '-')} "
                    f"({tr.get('event', '-')}/{tr.get('reason', '-')} {tr.get('path', '-')})"
                )
        lad = snap.get('lastActivateDiag') if isinstance(snap.get('lastActivateDiag'), dict) else None
        if lad:
            print(
                f"[LastActivate] status={lad.get('status', '-')} | matched={lad.get('matchedName', '-')} | "
                f"menuCnt={lad.get('menuCount', '-')} closed={lad.get('menuClosed')} | "
                f"openMs={lad.get('menuOpenMs', '-')} chipMs={lad.get('chipConfirmMs', '-')} "
                f"hasNameAfter={lad.get('hasNameAfter')}"
            )
        wfs = snap.get('activationWaterfalls') if isinstance(snap.get('activationWaterfalls'), list) else []
        if wfs:
            print(f"[Waterfalls] recent {min(3, len(wfs))}/{len(wfs)}:")
            for wf in wfs[-3:]:
                if not isinstance(wf, dict):
                    continue
                gw = wf.get('gateWait') if isinstance(wf.get('gateWait'), dict) else {}
                cn = wf.get('connector') if isinstance(wf.get('connector'), dict) else {}
                print(
                    f"  cycle={wf.get('cycleId', '-')} trig={wf.get('trigger', '-')} out={wf.get('outcome', '-')} "
                    f"total={wf.get('totalMs', '-')}ms gate={gw.get('ms', '-')}ms "
                    f"conn={cn.get('status', '-')}/{cn.get('totalMs', '-')}ms"
                )

        f_snaps = snap.get('featureSnapshots') if isinstance(snap.get('featureSnapshots'), dict) else {}
        cm = f_snaps.get('context_meter') if isinstance(f_snaps.get('context_meter'), dict) else None
        if cm:
            bk = cm.get('breakdown') if isinstance(cm.get('breakdown'), dict) else {}
            u_tok = cm.get('userTokens', bk.get('user', '-'))
            m_tok = cm.get('modelTokens', bk.get('model', '-'))
            mcp_tok = cm.get('mcpTokens', bk.get('mcp', '-'))
            att_tok = cm.get('attachmentTokens', bk.get('attachments', '-'))
            print(
                f"[ContextMeter] level={cm.get('level', '-')} | total={cm.get('totalTokens', '-')} "
                f"(u={u_tok} m={m_tok} mcp={mcp_tok} att={att_tok}) | "
                f"hasMcp={cm.get('hasSessionMcp')} tier={cm.get('selectorTier', '-')} | "
                f"turns={cm.get('turnCountToday', '-')}/{cm.get('turnCount24h', '-')}"
            )

        consent_diag = meta.get('consentDiag') or snap.get('consentDiag')
        if isinstance(consent_diag, dict):
            print(
                f"[ConsentDiag] skip={consent_diag.get('skipWebConsent')} paused={consent_diag.get('paused')} "
                f"turnAge={consent_diag.get('turnSendAgeMs')} homeAge={consent_diag.get('pendingHomeSendAgeMs')} "
                f"homeMatched={consent_diag.get('recentHomeRedirectMatched')} "
                f"detected={consent_diag.get('detectedConsentCount')} hijacked={consent_diag.get('hijackedDomCount')}"
            )
        cards = snap.get('consentCards') if isinstance(snap.get('consentCards'), list) else []
        print(f"[ConsentCards] {len(cards)} 张")
        for idx, c in enumerate(cards[:5]):
            if not isinstance(c, dict):
                continue
            btns = c.get('buttons') if isinstance(c.get('buttons'), list) else []
            btn_summary = ', '.join(
                f"{b.get('text') or b.get('ariaLabel') or b.get('label') or '?'}(disabled={bool(b.get('disabled'))})"
                for b in btns[:4] if isinstance(b, dict)
            )
            print(f"  [{idx + 1}] tag={c.get('tag', '-')} hijacked={c.get('hijackedAttr', '-')} btns={len(btns)} [{btn_summary}]")

        cdom = snap.get('conversationDomDiag') if isinstance(snap.get('conversationDomDiag'), dict) else None
        if cdom:
            sc = cdom.get('selectorCounts') if isinstance(cdom.get('selectorCounts'), dict) else {}
            nz = [f"{k}={v}" for k, v in sc.items() if isinstance(v, (int, float)) and v > 0]
            mc = cdom.get('mainContainer') if isinstance(cdom.get('mainContainer'), dict) else {}
            mc_txt = f"{mc.get('tag', '-')}.{mc.get('className', mc.get('cls', '-'))} children={mc.get('childCount', '-')}" if mc else '-'
            tps = cdom.get('toolAndProgressSkeleton')
            tps_cnt = len(tps) if isinstance(tps, list) else (tps if tps is not None else 0)
            tp = cdom.get('turnParents')
            tp_cnt = len(tp) if isinstance(tp, list) else (tp if tp is not None else 0)
            cet = cdom.get('customElementTags') if isinstance(cdom.get('customElementTags'), list) else []
            cet_top = [
                f"{x.get('value', x.get('tag', '?'))}({x.get('count', '?')})" if isinstance(x, dict) else short_val(x, 28)
                for x in cet[:5]
            ]
            print(f"[ConvDom] nonZeroSelectors: {', '.join(nz) if nz else 'none'}")
            print(f"  main={mc_txt} | toolProgSkel={tps_cnt} | turnParents={tp_cnt} | customTags={', '.join(cet_top) if cet_top else '-'}")

        trace_tail = snap.get('webTraceTail') if isinstance(snap.get('webTraceTail'), list) else []
        print(f"[WebTraceTail] 最近 {min(trace_tail_n, len(trace_tail))}/{len(trace_tail)} 条:")
        for item in trace_tail[-trace_tail_n:]:
            if not isinstance(item, dict):
                continue
            extras = []
            for k, v in item.items():
                if k in ('ts', 'tab', 'ev', 'path', 'project'):
                    continue
                extras.append(f"{k}={short_val(v, 60)}")
            extra_txt = (' ' + ' '.join(extras[:6])) if extras else ''
            print(f"  [{fmt_ts_short(item.get('ts'))}] {item.get('tab', '-')} {item.get('ev', '-')} {item.get('path', '-')}{extra_txt}")

if include_mcp:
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
        return dt if dt.tzinfo is not None else dt.replace(tzinfo=local_tz)

    def brief_reason(entry):
        err = entry.get('error')
        if err:
            if isinstance(err, dict):
                msg = err.get('message') or err.get('error') or err.get('stderr_tail') or json.dumps(err, ensure_ascii=False)
            else:
                msg = str(err)
            return short_val(msg, 100)
        rs = entry.get('result_summary')
        if isinstance(rs, dict):
            return short_val(rs.get('stderr_tail') or rs.get('stdout_tail') or rs, 100)
        if rs:
            return short_val(rs, 100)
        return '-'

    items, seen = [], set()
    for p in (prev_path, trace_path):
        if p and p.is_file():
            for raw in p.read_text(encoding='utf-8', errors='replace').splitlines():
                if not raw.strip() or raw in seen:
                    continue
                seen.add(raw)
                try:
                    obj = json.loads(raw)
                    if isinstance(obj, dict):
                        items.append(obj)
                except Exception:
                    pass

    filtered = []
    for x in items:
        if hours > 0:
            dt = parse_ts(x.get('ts'))
            if dt is None or (now_dt - dt).total_seconds() > hours * 3600.0:
                continue
        if proj_filter and str(x.get('project') or '').lower() != proj_filter:
            continue
        filtered.append(x)

    counts = {}
    for x in filtered:
        st = str(x.get('status') or 'unknown')
        counts[st] = counts.get(st, 0) + 1
    errs = [x for x in filtered if x.get('status') != 'succeeded']
    dist = ', '.join(f"{k}={v}" for k, v in sorted(counts.items())) or 'none'
    print(f"[McpTrace] matched={len(filtered)} | errors={len(errs)} | status=({dist})")
    shown = errs[-trace_limit:] if (errs or only_errors) else filtered[-trace_limit:]
    label = 'errors' if (errs or only_errors) else 'recent'
    if not shown:
        print(f"  ({label}: none)")
    else:
        for x in shown:
            cid_tail = (str(x.get('cid') or '')[-6:]) or '-'
            reason = brief_reason(x) if x.get('status') != 'succeeded' else '-'
            reason_part = f" -> {reason}" if reason != '-' else ''
            print(
                f"  [{fmt_ts_short(x.get('ts'))}] ..{cid_tail} {x.get('tool', '-')} "
                f"({x.get('project', '-') or '-'}, {x.get('status', '-')}, {x.get('duration_ms', '-')}ms){reason_part}"
            )
'@
    Invoke-DiagPython -PythonExe $PythonExe -ScriptText $snapSummaryPy -EnvVars @{
        GB_DIAG_SNAPSHOT_PATH = $SnapshotPath
        GB_DIAG_TRACE_PATH = $TracePath
        GB_DIAG_TRACE_PREV_PATH = $TracePrevPath
        GB_DIAG_TRACE_TAIL = $TraceTail
        GB_DIAG_TRACE_LIMIT = $TraceLimit
        GB_DIAG_HOURS = $Hours
        GB_DIAG_PROJECT = $Project
        GB_DIAG_ONLY_ERRORS = $(if ($OnlyErrors) { "1" } else { "0" })
        GB_DIAG_INCLUDE_MCP_TRACE = $(if ($IncludeMcpTrace) { "1" } else { "0" })
    }
}

if ($Summary) {
    Write-Host "=== Gemini Bridge 诊断单屏摘要 (-Summary) ===" -ForegroundColor Cyan
    $gbProc = Get-Process -Name "gemini-bridge" -ErrorAction SilentlyContinue | Select-Object -First 1
    $cfProc = Get-Process -Name "cloudflared" -ErrorAction SilentlyContinue | Select-Object -First 1
    $gbPidTxt = if ($gbProc) { "PID=$($gbProc.Id)" } else { "offline" }
    $cfPidTxt = if ($cfProc) { "PID=$($cfProc.Id)" } else { "offline" }

    $localStatus = "missing runtime.json"
    $pubStatus = "-"
    if (Test-Path $RuntimeJson) {
        try {
            $rt = Get-Content $RuntimeJson -Raw -Encoding UTF8 | ConvertFrom-Json
            $port = [int]$rt.port
            try {
                $hResp = Invoke-WebRequest -Uri "http://127.0.0.1:$port/healthz" -Headers @{ "X-Gemini-Bridge-Check" = "$($rt.nonce)" } -TimeoutSec 2 -UseBasicParsing
                $localStatus = "127.0.0.1:$port $($hResp.StatusCode) $(("$($hResp.Content)").Trim()) (auth=$($rt.authMode))"
            } catch {
                $localStatus = "127.0.0.1:$port FAIL ($($_.Exception.Message))"
            }
            $origin = [string]$rt.origin
            if ($origin -match '^https?://') {
                try {
                    $pResp = Invoke-WebRequest -Uri "$($origin.TrimEnd('/'))/healthz" -TimeoutSec 3 -UseBasicParsing
                    $pubStatus = "$($pResp.StatusCode) $(("$($pResp.Content)").Trim())"
                } catch {
                    $pubStatus = "FAIL ($($_.Exception.Message))"
                }
            }
        } catch {
            $localStatus = "runtime.json parse error"
        }
    }
    Write-Host "进程: gemini-bridge=$gbPidTxt | cloudflared=$cfPidTxt"
    Write-Host "本地: $localStatus | 公网: $pubStatus"

    if ($PythonExe) {
        $summaryPy = @'
import collections, json, os, pathlib, sqlite3

app_root = pathlib.Path(os.environ.get("GB_DIAG_APPDATA_ROOT", ""))
db_path = app_root / "control.sqlite3"
if db_path.is_file():
    try:
        con = sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True)
        try:
            tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            conns = con.execute("SELECT COUNT(*) FROM connections").fetchone()[0] if "connections" in tables else 0
            active = con.execute("SELECT COUNT(*) FROM active_tool_calls").fetchone()[0] if "active_tool_calls" in tables else 0
            pend = con.execute("SELECT COUNT(*) FROM approvals WHERE status='pending'").fetchone()[0] if "approvals" in tables else 0
            print(f"DB: connections={conns} | active_calls={active} | pending_approvals={pend}")
        finally:
            con.close()
    except Exception as exc:
        print(f"DB: error ({exc})")

items = []
for p in (app_root / "logs" / "mcp_trace.prev.jsonl", app_root / "logs" / "mcp_trace.jsonl"):
    if p.is_file():
        for raw in p.read_text("utf-8", errors="replace").splitlines():
            if raw.strip():
                try:
                    items.append(json.loads(raw))
                except Exception:
                    pass
bad_or_slow = [
    x for x in items
    if x.get("status") not in ("succeeded", "running")
    or (isinstance(x.get("duration_ms"), (int, float)) and x["duration_ms"] >= 3000)
]
print(f"Trace: total={len(items)} | err_or_slow(>3s)={len(bad_or_slow)}")
for x in bad_or_slow[-5:]:
    cid_tail = str(x.get("cid") or "")[-6:] or "-"
    print(f"  - [{x.get('ts', '-')}] ..{cid_tail} {x.get('tool', '-')} status={x.get('status', '-')} dur={x.get('duration_ms', '-')}ms")

bundle_path = app_root / "logs" / "debug_bundle.json"
if bundle_path.is_file():
    try:
        b = json.loads(bundle_path.read_text("utf-8", errors="replace"))
        snap = b.get("snapshot") or {}
        meta = snap.get("meta") or {}
        rs = snap.get("runtimeState") or {}
        fsm = snap.get("fsmSnapshot") or {}
        print(
            f"DebugBundle: at={b.get('generatedAt', '-')} | path={meta.get('pathKind', '-')} | "
            f"proj={rs.get('selectedProjectId', '-') or '-'} | draft={rs.get('connectorDraftActive')} | "
            f"lockPend={rs.get('modelLockPending')} | fsm={fsm.get('state', 'null')} | "
            f"webTrace={len(snap.get('webTraceTail') or [])} | mcpTail={len(b.get('mcpTraceTail') or [])}"
        )
    except Exception as exc:
        print(f"DebugBundle: parse error ({exc})")
else:
    print("DebugBundle: 未生成 (logs\\debug_bundle.json)")
'@
        Invoke-DiagPython -PythonExe $PythonExe -ScriptText $summaryPy -EnvVars @{
            GB_DIAG_APPDATA_ROOT = $AppDataRoot
        }
    }
    if ($Snapshot) {
        Write-Host ""
        Show-SnapshotSummary -IncludeMcpTrace $true
    }
    if (-not $Bundle) {
        exit 0
    }
}

if ((-not $Summary) -and $Snapshot) {
    Show-SnapshotSummary -IncludeMcpTrace $true
    if (-not $Bundle) {
        exit 0
    }
}

if (-not $Snapshot) {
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
            $displayMcpPath = [string]$rt.mcpPath
            if ($displayMcpPath -match '^/mcp/.+') {
                $displayMcpPath = "/mcp/[REDACTED]"
            }
            Write-Host "127.0.0.1:$port 监听正常 (authMode=$($rt.authMode), mcpPath=$displayMcpPath)" -ForegroundColor Green
        } else {
            Write-Host "127.0.0.1:$port 未响应（服务可能未启动或端口已变更）" -ForegroundColor Red
        }
        $client.Close()

        if ($rt.nonce) {
            try {
                $diagResp = Invoke-RestMethod -Uri "http://127.0.0.1:$port/healthz/trace" -Headers @{ "X-Gemini-Bridge-Check" = "$($rt.nonce)" } -TimeoutSec 2 -ErrorAction Stop
                $diagRows = @($diagResp.rows | Select-Object -First 10)
                if ($diagRows.Count -gt 0) {
                    Write-Host "[连接诊断流水] 最近 $($diagRows.Count) 条:" -ForegroundColor DarkCyan
                    foreach ($row in $diagRows) {
                        Write-Host "  $row"
                    }
                } else {
                    Write-Host "[连接诊断流水] 当前暂无请求记录" -ForegroundColor DarkGray
                }
            } catch {
                Write-Host "[连接诊断流水] 暂不可用（若服务刚同步尚未重启可忽略）: $($_.Exception.Message)" -ForegroundColor Yellow
            }
        }

        if ($CheckTools) {
            $requiredTools = @("file_access_scope", "read_lines", "search_files", "apply_patch", "git_read", "run_command", "list_directory", "read_file")
            $mcpPathRaw = [string]$rt.mcpPath
            if ($rt.authMode -eq "secret-url" -and $mcpPathRaw -match '^/mcp/.+') {
                try {
                    $rpcBody = '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
                    $rpcResp = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port$mcpPathRaw" -ContentType "application/json" -Headers @{ "Accept" = "application/json, text/event-stream" } -Body $rpcBody -TimeoutSec 5 -ErrorAction Stop
                    $names = @($rpcResp.result.tools | ForEach-Object { [string]$_.name })
                    $missing = @($requiredTools | Where-Object { $names -notcontains $_ })
                    if ($missing.Count -eq 0) {
                        Write-Host "[工具名校验] 必须工具全部就绪 ($($requiredTools.Count)/$($requiredTools.Count)，总工具数=$($names.Count))" -ForegroundColor Green
                    } else {
                        Write-Host "[工具名校验] 缺失必须工具: $($missing -join ', ')" -ForegroundColor Red
                    }
                } catch {
                    Write-Host "[工具名校验] 调用 tools/list 失败: $($_.Exception.Message)" -ForegroundColor Yellow
                }
            } else {
                Write-Host "[工具名校验] 当前为 $($rt.authMode) 模式，无本地免密令牌，跳过主动调用 tools/list" -ForegroundColor DarkGray
            }
        }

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
    Show-SnapshotSummary -IncludeMcpTrace $false
}
}

if ($Bundle) {
    Write-Host ""
    Write-Host "================ 7. 生成脱敏诊断排查包 (-Bundle) ================" -ForegroundColor Cyan
    if (-not $PythonExe) {
        Write-Warning "未找到 Python 解释器，无法生成脱敏诊断包。"
    } else {
        $ProjectRoot = Split-Path $PSScriptRoot -Parent
        $bundlePy = @'
import collections
import datetime
import json
import os
import pathlib
import socket
import sqlite3
import sys
import urllib.request
import zipfile

project_root = pathlib.Path(os.environ.get("GB_DIAG_PROJECT_ROOT", ""))
backend_dir = project_root / "backend"
if backend_dir.is_dir():
    sys.path.insert(0, str(backend_dir))

from gemini_bridge.secret_redactor import redact_structure, redact_text

app_data_root = pathlib.Path(os.environ.get("GB_DIAG_APPDATA_ROOT", ""))
logs_dir = app_data_root / "logs"
logs_dir.mkdir(parents=True, exist_ok=True)
ts_str = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
zip_path = logs_dir / f"diagnose_bundle_{ts_str}.zip"

included_files = []
skipped_files = [
    "owner.sqlite3",
    "control.sqlite3",
    "runtime.json",
    "secret_url.json",
    "desktop_prefs.json",
    "projects.json",
    "tunnel.config.json",
    "undo/",
    "downloads/",
]

def _redact(txt: str) -> str:
    return redact_text(txt, state_dir=app_data_root, mode="bundle")

def _read_tail_lines(path: pathlib.Path, max_lines: int = 200, max_bytes: int = 256 * 1024) -> str:
    lines = collections.deque(maxlen=max_lines)
    with path.open("r", encoding="utf-8", errors="replace") as fh:
        for line in fh:
            lines.append(line)
    text = "".join(lines)
    encoded = text.encode("utf-8", errors="replace")
    if len(encoded) > max_bytes:
        text = encoded[-max_bytes:].decode("utf-8", errors="replace")
    return _redact(text)

# 1. Build diagnose_summary.txt (never include runtime.json raw secrets)
summary_lines = [
    f"GeneratedAt: {datetime.datetime.now().astimezone().isoformat(timespec='seconds')}",
    f"AppDataRoot: {_redact(str(app_data_root))}",
]

rt_path = app_data_root / "runtime.json"
if rt_path.is_file():
    try:
        rt = json.loads(rt_path.read_text(encoding="utf-8", errors="replace"))
        port = int(rt.get("port") or 8765)
        auth_mode = rt.get("authMode", "-")
        origin = str(rt.get("origin") or "")
        mcp_path = str(rt.get("mcpPath") or "")
        if mcp_path.startswith("/mcp/"):
            mcp_path = "/mcp/[REDACTED]"
        listening = False
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=1.0):
                listening = True
        except OSError:
            listening = False
        pub_status = "-"
        if origin.startswith("http"):
            try:
                req = urllib.request.Request(origin.rstrip("/") + "/healthz", method="GET")
                with urllib.request.urlopen(req, timeout=3.0) as resp:
                    pub_status = f"{resp.status} {resp.read(64).decode('utf-8', 'replace').strip()}"
            except Exception as exc:
                pub_status = f"ERR: {exc}"
        summary_lines.append(f"LocalPort127.0.0.1:{port} listening={listening} authMode={auth_mode} mcpPath={mcp_path}")
        summary_lines.append(f"PublicHealthz: {pub_status}")
    except Exception as exc:
        summary_lines.append(f"RuntimeSummaryError: {exc}")
else:
    summary_lines.append("RuntimeJson: missing")

db_path = app_data_root / "control.sqlite3"
if db_path.is_file():
    try:
        con = sqlite3.connect(db_path.as_uri() + "?mode=ro", uri=True)
        con.row_factory = sqlite3.Row
        try:
            tables = {r["name"] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
            if "connections" in tables:
                cnt = con.execute("SELECT COUNT(*) FROM connections").fetchone()[0]
                summary_lines.append(f"DB.connections: {cnt}")
            if "policies" in tables:
                cnt = con.execute("SELECT COUNT(*) FROM policies").fetchone()[0]
                summary_lines.append(f"DB.policies: {cnt}")
            if "approvals" in tables:
                rows = con.execute("SELECT status, COUNT(*) AS cnt FROM approvals GROUP BY status").fetchall()
                st_str = ", ".join(f"{r['status']}={r['cnt']}" for r in rows)
                summary_lines.append(f"DB.approvals: {st_str or 'none'}")
            if "active_tool_calls" in tables:
                cnt = con.execute("SELECT COUNT(*) FROM active_tool_calls").fetchone()[0]
                summary_lines.append(f"DB.active_tool_calls: {cnt}")
        finally:
            con.close()
    except Exception as exc:
        summary_lines.append(f"DBSummaryError: {exc}")

# Trace stats (last 200 entries)
trace_lines = collections.deque(maxlen=200)
for tp in (logs_dir / "mcp_trace.prev.jsonl", logs_dir / "mcp_trace.jsonl"):
    if tp.is_file():
        with tp.open("r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                if line.strip():
                    trace_lines.append(line)

status_counts = collections.Counter()
tool_counts = collections.Counter()
for raw_line in trace_lines:
    try:
        obj = json.loads(raw_line)
        if isinstance(obj, dict):
            status_counts[str(obj.get("status") or "-")] += 1
            tool_counts[str(obj.get("tool") or "-")] += 1
    except Exception:
        status_counts["parse_error"] += 1

summary_lines.append(f"RecentMcpTraceCount: {len(trace_lines)}")
summary_lines.append(f"RecentMcpTraceStatus: {dict(status_counts)}")
summary_lines.append(f"RecentMcpTraceTopTools: {tool_counts.most_common(10)}")

ext_ver = "-"
manifest_path = project_root / "extension-chromium" / "manifest.json"
if manifest_path.is_file():
    try:
        m = json.loads(manifest_path.read_text(encoding="utf-8", errors="replace"))
        ext_ver = m.get("version_name") or m.get("version") or "-"
    except Exception:
        pass

with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
    zf.writestr("diagnose_summary.txt", _redact("\n".join(summary_lines) + "\n"))
    included_files.append("diagnose_summary.txt")

    for log_name in ("tunnel.log", "tunnel.err.log", "cloudflared.err.log", "autostart.log"):
        lp = logs_dir / log_name
        arc_name = f"logs/{log_name}"
        if lp.is_file():
            zf.writestr(arc_name, _read_tail_lines(lp, max_lines=200, max_bytes=256 * 1024))
            included_files.append(arc_name)
        else:
            skipped_files.append(f"{arc_name} (not found)")

    if trace_lines:
        redacted_trace = []
        for raw_line in trace_lines:
            try:
                obj = json.loads(raw_line)
                safe_obj = redact_structure(obj, state_dir=app_data_root, mode="bundle")
                redacted_trace.append(json.dumps(safe_obj, ensure_ascii=False))
            except Exception:
                redacted_trace.append(_redact(raw_line.rstrip("\r\n")))
        zf.writestr("logs/mcp_trace_tail.jsonl", "\n".join(redacted_trace) + "\n")
        included_files.append("logs/mcp_trace_tail.jsonl")
    else:
        skipped_files.append("logs/mcp_trace_tail.jsonl (empty)")

    snap_path = logs_dir / "dom_snapshot.json"
    if snap_path.is_file():
        try:
            snap_obj = json.loads(snap_path.read_text(encoding="utf-8", errors="replace"))
            safe_snap = redact_structure(snap_obj, state_dir=app_data_root, mode="bundle")
            snap_txt = json.dumps(safe_snap, ensure_ascii=False, indent=2)
            if len(snap_txt.encode("utf-8")) > 512 * 1024:
                snap_txt = snap_txt.encode("utf-8")[:512 * 1024].decode("utf-8", "ignore")
            zf.writestr("logs/dom_snapshot.json", snap_txt)
        except Exception:
            zf.writestr("logs/dom_snapshot.json", _read_tail_lines(snap_path, max_lines=500, max_bytes=512 * 1024))
        included_files.append("logs/dom_snapshot.json")
    else:
        skipped_files.append("logs/dom_snapshot.json (not found)")

    dbg_path = logs_dir / "debug_bundle.json"
    if dbg_path.is_file():
        try:
            dbg_obj = json.loads(dbg_path.read_text(encoding="utf-8", errors="replace"))
            safe_dbg = redact_structure(dbg_obj, state_dir=app_data_root, mode="bundle")
            dbg_txt = json.dumps(safe_dbg, ensure_ascii=False, indent=2)
            if len(dbg_txt.encode("utf-8")) > 512 * 1024:
                dbg_txt = dbg_txt.encode("utf-8")[:512 * 1024].decode("utf-8", "ignore")
            zf.writestr("logs/debug_bundle.json", dbg_txt)
        except Exception:
            zf.writestr("logs/debug_bundle.json", _read_tail_lines(dbg_path, max_lines=500, max_bytes=512 * 1024))
        included_files.append("logs/debug_bundle.json")
    else:
        skipped_files.append("logs/debug_bundle.json (not found)")

    meta = {
        "generatedAt": datetime.datetime.now().astimezone().isoformat(timespec="seconds"),
        "extensionVersion": ext_ver,
        "redactionMode": "bundle",
        "includedFiles": included_files,
        "skippedFiles": skipped_files,
    }
    zf.writestr("bundle_meta.json", json.dumps(meta, ensure_ascii=False, indent=2))
    included_files.append("bundle_meta.json")

size_kb = zip_path.stat().st_size / 1024.0
print(f"诊断包已生成: {zip_path} ({size_kb:.1f} KiB)")
print("已自动脱敏，可安全发给他人排查。")
'@
        Invoke-DiagPython -PythonExe $PythonExe -ScriptText $bundlePy -EnvVars @{
            GB_DIAG_PROJECT_ROOT = $ProjectRoot
            GB_DIAG_APPDATA_ROOT = $AppDataRoot
        }
    }
}
