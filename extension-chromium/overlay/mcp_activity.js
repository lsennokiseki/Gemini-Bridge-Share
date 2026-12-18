import { formatAction, formatBarAction, isHighRiskItem } from "../renderers.js";
import { isHomeUrlPath, isVisibleRect, redactGeminiPath } from "./dom_helpers.js";

const WEB_TRACE_KEY = "gb_web_trace_v1";
const WEB_TRACE_MAX = 120;

function makeTabSessionId() {
  return Math.random().toString(36).slice(2, 8).padEnd(6, "0").slice(0, 6);
}

function sanitizeTraceDetail(detail) {
  if (!detail || typeof detail !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(detail)) {
    if (v === undefined) continue;
    if ((k === "from" || k === "to" || k === "path") && typeof v === "string") {
      out[k] = redactGeminiPath(v);
    } else if (typeof v === "string") {
      out[k] = v.slice(0, 120);
    } else if (typeof v === "number" || typeof v === "boolean" || v === null) {
      out[k] = v;
    } else if (Array.isArray(v)) {
      out[k] = v
        .slice(0, 8)
        .filter((x) => typeof x === "string" || typeof x === "number" || typeof x === "boolean")
        .map((x) => (typeof x === "string" ? x.slice(0, 60) : x));
    }
  }
  return out;
}

export function createMcpActivityController(ctx) {
  const { state, transport, doc, topHost, bottomHost } = ctx;
  const tabSessionId = makeTabSessionId();

  let lastLoggedGen = false;
  let lastLoggedCalling = false;
  let lastGenPath = "";
  let recentCallTimer = null;
  let residualWatchTimer = null;

  function getTabSessionId() {
    return tabSessionId;
  }

  function appendWebTrace(ev, detail = {}) {
    try {
      const storage = globalThis.localStorage;
      if (!storage) return;
      const raw = storage.getItem(WEB_TRACE_KEY);
      const list = raw ? JSON.parse(raw) : [];
      const arr = Array.isArray(list) ? list : [];
      const curPath = globalThis.location?.pathname || "/";
      arr.push({
        ts: new Date().toISOString(),
        tab: tabSessionId,
        ev: String(ev || ""),
        path: redactGeminiPath(curPath),
        project: state.selectedProjectId || "",
        ...sanitizeTraceDetail(detail),
      });
      if (arr.length > WEB_TRACE_MAX) arr.splice(0, arr.length - WEB_TRACE_MAX);
      storage.setItem(WEB_TRACE_KEY, JSON.stringify(arr));
    } catch {
      // 忽略存储配额或隐私模式异常
    }
  }

  function triggerRecentMcpGlow(action, risk = "normal", durationMs = 16000) {
    state.recentMcpCall = { action, risk, until: Date.now() + durationMs };
    clearTimeout(recentCallTimer);
    recentCallTimer = setTimeout(() => {
      recentCallTimer = null;
      if (ctx.isDestroyed?.()) return;
      if (state.recentMcpCall && Date.now() >= state.recentMcpCall.until) {
        state.recentMcpCall = null;
        ctx.renderBottom?.();
      }
    }, durationMs + 60);
  }

  function clearResidualWindow() {
    state.recentStopResidual = null;
    clearTimeout(residualWatchTimer);
    residualWatchTimer = null;
  }

  function armResidualWindow(path, durationMs = 60000) {
    clearTimeout(residualWatchTimer);
    state.recentStopResidual = { path, until: Date.now() + durationMs };
    residualWatchTimer = setTimeout(() => {
      residualWatchTimer = null;
      if (ctx.isDestroyed?.()) return;
      if (state.recentStopResidual && Date.now() >= state.recentStopResidual.until) {
        state.recentStopResidual = null;
        ctx.renderBottom?.();
      }
    }, durationMs + 60);
  }

  function isCurrentSessionResidualWindow() {
    if (transport.mode !== "extension") return false;
    const rec = state.recentStopResidual;
    if (!rec) return false;
    const curPath = globalThis.location?.pathname || "/";
    if (rec.path !== curPath || Date.now() >= rec.until) {
      clearResidualWindow();
      return false;
    }
    return true;
  }

  function isGeminiGenerating(docRef = doc) {
    for (const sel of [
      'button[aria-label*="Stop" i]',
      'button[aria-label*="停止"]',
      'button[aria-label*="中断"]',
      'model-response[aria-busy="true"]',
      '[data-test-id="model-response"][aria-busy="true"]',
      '[data-test-id="model-response"] [aria-busy="true"]',
      '[data-test-id="model-response"][data-turn-status="streaming"]',
    ]) {
      const node = docRef.querySelector?.(sel);
      if (node && isVisibleRect(node.getBoundingClientRect(), 8, 8)) return true;
    }
    return false;
  }

  function scanDomMcpActivity() {
    if (transport.mode !== "extension") return false;
    let generating = isGeminiGenerating(doc);
    let calling = false;
    const responses = doc.querySelectorAll?.('model-response, [data-test-id="model-response"]') || [];
    const lastResp = responses[responses.length - 1];
    if (!generating && lastResp?.getAttribute?.("data-turn-status") === "streaming" && (!lastResp.getBoundingClientRect || isVisibleRect(lastResp.getBoundingClientRect(), 8, 8))) {
      generating = true;
    }
    if (generating) {
      if (lastResp) {
        const keywords = ["gemini bridge"];
        for (const conn of state.dashboard?.connections ?? []) {
          const lbl = (conn?.label || "").trim().toLowerCase();
          if (lbl.length >= 3 && !keywords.includes(lbl)) keywords.push(lbl);
        }
        const spinners = lastResp.querySelectorAll?.(
          'remy-tool-call, [class*="tool-call"], [class*="extension-call"], mat-progress-spinner, mat-progress-bar, [role="progressbar"]'
        ) || [];
        for (const sp of spinners) {
          if (topHost?.contains?.(sp) || bottomHost?.contains?.(sp)) continue;
          const r = sp.getBoundingClientRect();
          if (!isVisibleRect(r, 8, 8)) continue;
          if (sp.tagName.toLowerCase().startsWith("remy-")) {
            calling = true;
            break;
          }
          let cur = sp;
          for (let d = 0; d < 4 && cur && cur !== lastResp; d++) {
            const txt = (cur.textContent || "").trim().toLowerCase();
            if (txt.length > 0 && txt.length <= 280 && keywords.some((k) => txt.includes(k))) {
              calling = true;
              break;
            }
            cur = cur.parentElement;
          }
          if (calling) break;
        }
      }
    }
    const curPath = globalThis.location?.pathname || "/";
    if (generating) {
      lastGenPath = curPath;
      if (state.recentStopResidual) clearResidualWindow();
    } else if (state.recentStopResidual && state.recentStopResidual.path !== curPath) {
      clearResidualWindow();
    }
    if (generating !== lastLoggedGen || calling !== lastLoggedCalling) {
      const genEnded = lastLoggedGen && !generating;
      appendWebTrace(
        generating !== lastLoggedGen ? (generating ? "gen_start" : "gen_end") : "mcp_dom_change",
        { generating, calling }
      );
      lastLoggedGen = generating;
      lastLoggedCalling = calling;
      if (genEnded) {
        if (curPath === lastGenPath) {
          armResidualWindow(curPath, 60000);
        } else {
          clearResidualWindow();
        }
        if (state.recentMcpCall) {
          state.recentMcpCall = null;
          ctx.renderBottom?.();
        }
        ctx.onGenEnded?.({ path: curPath });
      }
    }
    if (calling !== state.domMcpCalling) {
      state.domMcpCalling = calling;
      ctx.renderBottom?.();
    }
    return generating || calling;
  }

  function getActiveMcpSignal() {
    const dash = state.dashboard;
    if (dash?.paused) {
      return { active: false, paused: true, mode: "idle", risk: "normal", label: null };
    }
    const pageGenerating = transport.mode === "extension" ? isGeminiGenerating(doc) : true;
    const showGlobalRunSignal = pageGenerating || isCurrentSessionResidualWindow();

    // 1) 后端若直接上报正在进行中的调用列表（仅归属当前生成中的会话，或本会话刚停止后的残留检测窗口）
    if (showGlobalRunSignal && Array.isArray(dash?.activeCalls) && dash.activeCalls.length > 0) {
      const stoppable = dash.activeCalls.find((c) => c && c.stoppable && c.id);
      const first = stoppable || dash.activeCalls[0];
      const act = first?.action || first?.tool || "";
      return {
        active: true,
        mode: pageGenerating ? "running" : "pending",
        passiveGlow: !pageGenerating,
        background: !pageGenerating,
        risk: isHighRiskItem({ action: act, risk: first?.risk }) ? "high" : "normal",
        label: pageGenerating
          ? act ? `调用中 · ${formatBarAction(act)}` : "调用中"
          : act ? `后台 · ${formatBarAction(act)}` : "后台调用",
        fullLabel: pageGenerating
          ? act ? `调用中 · ${formatAction(act)}` : "调用 MCP 中"
          : act ? `后台调用 · ${formatAction(act)}` : "后台调用中",
        stopCallId: stoppable ? stoppable.id : null,
      };
    }

    // 2) 本机审批队列中正在执行
    const runningApp = showGlobalRunSignal ? state.approvals.find((a) => a.status === "running") : null;
    if (runningApp) {
      return {
        active: true,
        mode: pageGenerating ? "running" : "pending",
        passiveGlow: !pageGenerating,
        background: !pageGenerating,
        risk: isHighRiskItem(runningApp) ? "high" : "normal",
        label: `${pageGenerating ? "执行中" : "后台"} · ${formatBarAction(runningApp.action)}`,
        fullLabel: `${pageGenerating ? "执行中" : "后台执行"} · ${formatAction(runningApp.action)}`,
      };
    }

    // 3) 网页 DOM 检测到当前回答正在调我方 MCP 工具
    if (state.domMcpCalling) {
      return {
        active: true,
        mode: "running",
        risk: "normal",
        label: "调用中",
        fullLabel: "调用 MCP 中",
      };
    }

    // 4) 待确认的本机审批或网页确认卡（与上方确认卡片同步转速和相位）
    const pendingApp = state.approvals.find((a) => a.status === "pending");
    if (pendingApp) {
      return {
        active: true,
        mode: "pending",
        risk: isHighRiskItem(pendingApp) ? "high" : "normal",
        label: null,
      };
    }
    if (state.detectedConsentCards.length > 0) {
      const hasRisky = state.detectedConsentCards.some((c) => c.risky);
      return {
        active: true,
        mode: "pending",
        risk: hasRisky ? "high" : "normal",
        label: null,
      };
    }

    // 5) 自动放行的近期 MCP 调用保持窗口（16 秒）：仅当前页生成中或本会话刚停止残留窗口内显示，不串到其他会话
    if (showGlobalRunSignal && state.recentMcpCall && Date.now() < state.recentMcpCall.until) {
      return {
        active: true,
        mode: pageGenerating ? "running" : "pending",
        passiveGlow: !pageGenerating,
        background: !pageGenerating,
        risk: state.recentMcpCall.risk || "normal",
        label: `${pageGenerating ? "刚调用" : "后台"} · ${formatBarAction(state.recentMcpCall.action)}`,
        fullLabel: `${pageGenerating ? "刚调用" : "后台调用"} · ${formatAction(state.recentMcpCall.action)}`,
      };
    }
    const latestAct = showGlobalRunSignal ? state.activities[0] : null;
    if (latestAct && latestAct.status === "running") {
      const ageMs = latestAct.createdAt ? Date.now() - Date.parse(latestAct.createdAt) : 0;
      if (!Number.isFinite(ageMs) || ageMs < 5 * 60 * 1000) {
        return {
          active: true,
          mode: pageGenerating ? "running" : "pending",
          passiveGlow: !pageGenerating,
          background: !pageGenerating,
          risk: isHighRiskItem(latestAct) ? "high" : "normal",
          label: `${pageGenerating ? "运行中" : "后台"} · ${formatBarAction(latestAct.action)}`,
          fullLabel: `${pageGenerating ? "运行中" : "后台运行"} · ${formatAction(latestAct.action)}`,
        };
      }
    }

    // 6) 当前会话或输入框处于「已激活」状态：外圈流光持续轻柔流转（未激活则不转；真正调用工具时上方分支自动加速）
    if (ctx.isConnectorActiveNow?.()) {
      return {
        active: true,
        mode: "pending",
        risk: "normal",
        label: null,
        passiveGlow: true,
      };
    }

    return { active: false, mode: "idle", risk: "normal", label: null };
  }

  function onRouteChange({ curPath, homeRedirect } = {}) {
    if (!homeRedirect) return;
    const nextPath = curPath || globalThis.location?.pathname || "/";
    if (isHomeUrlPath(nextPath)) return;
    lastGenPath = nextPath;
    armResidualWindow(nextPath, 60000);
  }

  function destroy() {
    clearTimeout(recentCallTimer);
    recentCallTimer = null;
    clearTimeout(residualWatchTimer);
    residualWatchTimer = null;
  }

  return {
    getTabSessionId,
    appendWebTrace,
    triggerRecentMcpGlow,
    clearResidualWindow,
    armResidualWindow,
    isCurrentSessionResidualWindow,
    isGeminiGenerating,
    scanDomMcpActivity,
    getActiveMcpSignal,
    onRouteChange,
    destroy,
  };
}
