// Gemini Bridge 页内嵌入式控制台（极简减法版 · Shadow DOM 隔离）
// 1. 输入框下方：极简单行条（品牌与状态点 + 项目/模式 + 仅出现时才显示的待确认徽章 + 记录 / 设置）
// 2. 输入框上方审批卡：标题与路径 + 一句话说明与默认收起的「查看改动」+ 一排「允许一次 / 允许全部 / 拒绝」
// 3. 设置卡片：每次打开默认只显示摘要（「审批 / 完全放开」+「自动跳过网页自带确认卡」开关 + 折叠的「更多设置」）；
//    开启「完全放开」或「自动跳过网页自带确认卡」均弹出统一的勾选确认框，打钩后才可点确认。

import {
  describePolicySummary,
  el,
  formatRemaining,
  isHighRiskItem,
} from "./renderers.js";
import { OVERLAY_CSS, svgIcon } from "./overlay/styles.js";
import {
  buildPresetPolicy,
  extractRevealableLocalPath,
  findComposerPill,
  isBridgeConsentCard,
  isCodeInModelReply,
  isEditableElement,
  isHomeUrlPath,
  isVisibleRect,
  normalizePolicy,
  pickAutoWebConsentButton,
  supportsCommandPolicy,
} from "./overlay/dom_helpers.js";
import {
  BUILTIN_GEMINI_APPS,
  activateGeminiConnector,
  deactivateGeminiConnector,
  extractConnectorMenuCandidates,
  findComposerEditor,
  getEditorPlainText,
  hasConnectorMentionInEditor,
  isAppFooterText,
  isAttachmentMenuText,
  isEditorEmptyForAutoActivate,
  isSkillFooterText,
  normalizeConnectorName,
  parseMentionMenuItem,
} from "./overlay/connector.js";
import { createChatBindingController } from "./overlay/chat_binding.js";
import { createLayoutShuttleController } from "./overlay/layout_shuttle.js";
import { createUiPanelsController } from "./overlay/ui_panels.js";
import { createUsageQuotaController, loadCachedUsage } from "./overlay/usage_quota.js";
import { createModelLockController } from "./overlay/model_lock.js";
import { createMcpActivityController } from "./overlay/mcp_activity.js";
import { createWebConsentController } from "./overlay/web_consent.js";
import { collectGeminiDomSnapshot } from "./overlay/dom_snapshot.js";

export {
  BUILTIN_GEMINI_APPS,
  parseMentionMenuItem,
  extractConnectorMenuCandidates,
  findComposerEditor,
  getEditorPlainText,
  hasConnectorMentionInEditor,
  deactivateGeminiConnector,
  activateGeminiConnector,
  pickAutoWebConsentButton,
  isBridgeConsentCard,
  isCodeInModelReply,
  extractRevealableLocalPath,
};

export function mountGeminiBridgeOverlay({ transport, theme = "dark", shadowMode = "closed", enableLivePoll = true }) {
  const state = {
    theme,
    dashboard: null,
    transportError: null,
    approvals: [],
    activities: [],
    activityNextCursor: null,
    loading: false,
    loadingMoreActivity: false,

    approvalIndex: 0,
    lastAnimatedApprovalId: null,
    cardMinimized: false,
    webConsentIndex: 0,
    webCardMinimized: false,
    lastAnimatedWebFp: null,
    diffExpandedIds: new Set(),
    decidingIds: new Set(),
    stoppingCallIds: new Set(),
    allowChoiceById: new Map(), // approvalId -> selected decision (e.g. "allow_similar" | "allow_all")
    allowMenuItemId: null, // 当前展开分裂放行菜单的审批 id

    drawerTab: null, // null | "settings" | "records"
    moreSettingsOpen: false, // 每次打开设置卡片强制回到 false（默认只显示摘要）
    projectMenuOpen: false,
    quickProjMenuOpen: false,
    usageMenuOpen: false,
    usageLoading: false,
    usageError: null,
    usageData: loadCachedUsage(),
    autoActivateAttempted: false,
    probingModel: false,
    deactivatedPathsReady: typeof transport.getDeactivatedPaths !== "function",
    chatProjectsReady: typeof transport.getChatProjects !== "function",
    userDeactivatedHome: false,
    pendingHomeDeactivatedTransferAt: 0,
    userDeactivatedPaths: new Set(),
    pendingNextTurnActivate: false,
    turnSendAt: 0,
    navigatingTransitionUntil: 0,
    staleNavEditor: null,
    staleNavPath: "",
    islandExpanded: true, // 始终保持控制台展开，方便直接切换项目与查看状态

    // 风险勾选确认框状态：{ kind: "auto_all" | "skip_web", checked: boolean } | null
    riskConfirm: null,

    // 发前防串台确认状态：{ currentProjectId, matchedProjectIds, reason, matchedTokens, editor, pill } | null
    projectMismatchPrompt: null,

    // 添加工作区表单状态：{ path: string, name: string, makeDefault: boolean, submitting: boolean, error: string } | null
    workspaceAddForm: null,

    selectedConnectionId: "",
    selectedProjectId: "",
    homeProjectId: "",
    chatProjects: {}, // normalizedChatPath -> projectId（按会话绑定项目，跨标签同步）
    chatProjectInjected: {}, // normalizedChatPath -> 最近一次已注入给模型的 projectId
    pendingHomeProjectId: "",
    pendingHomeProjectTransferAt: 0,
    policyDraft: null,
    policyBaseline: null,
    policyRevision: 0,
    policyDirty: false,
    policySaveState: "idle",
    policySaveMessage: "",
    policySaveCode: null,

    expandedLogIds: new Set(),

    // 是否自动跳过网页自带确认小卡
    skipWebConsent: false,
    // Gemini 网页 @ 菜单挂载的目标 MCP 连接名称（空字符串表示回退至 transport.defaultConnectorName）
    connectorName: "",
    connectorNameDraft: "",
    activatingConnector: false,
    connectorDraftActive: false, // 当前输入框内是否实时挂载着目标芯片
    activatedChatPaths: new Set(), // 当前已挂载过工具的会话路径
    pendingHomeActivatedAt: 0, // 首页激活后等待首条消息跳转到具体会话时承接状态
    pendingHomeSendAt: 0, // 仅在首页真实发出消息时置位，防止在首页点侧边栏切换旧会话误承接激活状态
    recentHomeRedirectPath: "", // 首页首条消息跳转至 /app/<id> 后保留短窗口供网页确认跳过校验
    recentHomeRedirectAt: 0,
    connectorPicker: null, // { candidates: string[], draft: string, error: string } | null
    detectedConsentCards: [],
    handledCardEls: new WeakSet(),
    revealedCardEls: new WeakSet(), // 用户主动点「显示原卡」时临时解除隐藏
    handledFingerprints: new Map(), // fingerprint -> timestamp（短冷却防框架重绘连点，不永久拉黑后续新卡片）
    // MCP 调用实时侦测状态（后端审批执行 + 单查询 activeCalls/lastToolCall + 网页工具调用 DOM）
    activitySeeded: false,
    seenActivityIds: new Set(),
    lastToolCallSeeded: false,
    seenToolCallIds: new Set(),
    recentMcpCall: null, // { action, risk, until }
    recentStopResidual: null, // { path, until } 仅本会话刚结束/停止生成后的短窗口内检测残留调用
    domMcpCalling: false,
    togglingPause: false,
    consecutiveTransportErrors: 0,
    contextInvalidated: false,
    glowActiveSince: 0,
    lastGlowMeta: null, // { mode, risk }
    glowFade: null, // { mode, risk, startedAt }
    toast: null,
  };

  let unsubSkipStorage = null;
  if (typeof transport.getSkipWebConsent === "function") {
    Promise.resolve(transport.getSkipWebConsent())
      .then((enabled) => {
        if (destroyed) return;
        const nextVal = Boolean(enabled);
        if (nextVal !== state.skipWebConsent) {
          state.skipWebConsent = nextVal;
          if (nextVal) state.handledFingerprints.clear();
          renderTop();
          webConsent.scanWebConsent();
        }
      })
      .catch(() => {});
  } else if (transport.mode !== "extension") {
    try {
      state.skipWebConsent = localStorage.getItem("gemini_bridge_skip_web_consent") === "1";
    } catch {}
  }
  if (typeof transport.onSkipWebConsentChange === "function") {
    unsubSkipStorage = transport.onSkipWebConsentChange((nextVal) => {
      if (destroyed) return;
      const enabled = Boolean(nextVal);
      if (enabled === state.skipWebConsent) return;
      state.skipWebConsent = enabled;
      if (enabled) state.handledFingerprints.clear();
      renderTop();
      renderBottom();
      webConsent.scanWebConsent();
    });
  }

  const defaultConnectorName = normalizeConnectorName(transport.defaultConnectorName || "Gemini Bridge") || "Gemini Bridge";
  state.connectorNameDraft = defaultConnectorName;

  function effectiveConnectorName() {
    const saved = normalizeConnectorName(state.connectorName);
    if (saved && !isSkillFooterText(saved) && !isAppFooterText(saved) && !isAttachmentMenuText(saved)) return saved;
    return defaultConnectorName;
  }

  function setConnectorName(nextName) {
    const rawCleaned = normalizeConnectorName(nextName);
    const cleaned = isAttachmentMenuText(rawCleaned) ? "" : rawCleaned;
    state.connectorName = cleaned;
    state.connectorNameDraft = cleaned || defaultConnectorName;
    if (typeof transport.setConnectorName === "function") {
      Promise.resolve(transport.setConnectorName(cleaned)).catch(() => {});
    } else if (transport.mode !== "extension") {
      try {
        localStorage.setItem("gemini_bridge_connector_name", cleaned);
      } catch {}
    }
  }

  let unsubConnectorStorage = null;
  if (typeof transport.getConnectorName === "function") {
    Promise.resolve(transport.getConnectorName())
      .then((saved) => {
        if (destroyed) return;
        const cleaned = normalizeConnectorName(saved);
        if (cleaned !== state.connectorName) {
          state.connectorName = cleaned;
          state.connectorNameDraft = cleaned || defaultConnectorName;
          webConsent.scanWebConsent();
          renderTop();
          renderBottom();
        }
      })
      .catch(() => {});
  } else if (transport.mode !== "extension") {
    try {
      const saved = normalizeConnectorName(localStorage.getItem("gemini_bridge_connector_name") || "");
      state.connectorName = saved;
      state.connectorNameDraft = saved || defaultConnectorName;
    } catch {}
  }
  if (typeof transport.onConnectorNameChange === "function") {
    unsubConnectorStorage = transport.onConnectorNameChange((nextVal) => {
      if (destroyed) return;
      const cleaned = normalizeConnectorName(nextVal);
      if (cleaned === state.connectorName) return;
      state.connectorName = cleaned;
      state.connectorNameDraft = cleaned || defaultConnectorName;
      webConsent.scanWebConsent();
      renderTop();
      renderBottom();
    });
  }

  // 注入轻量接管隐藏样式：被正上方流光卡片接管的原卡直接不占位置，点击瞬间离屏实体盒确保事件生效；
  // 一键激活工具期间临时静默隐藏原生 @ 菜单（保留几何与点击性，肉眼零闪烁）；
  // 回复内本机路径旁轻量「打开位置」小图标按钮样式（深浅色通用，不干扰正文选中复制）
  let hijackStyle = document.getElementById("gemini-bridge-hijack-style");
  if (!hijackStyle) {
    hijackStyle = document.createElement("style");
    hijackStyle.id = "gemini-bridge-hijack-style";
    hijackStyle.textContent =
      '[data-gb-hijacked="1"]{display:none !important;}' +
      '[data-gb-hijacked="clicking"]{position:fixed !important;left:50% !important;bottom:96px !important;transform:translateX(-50%) !important;opacity:0.01 !important;z-index:2147483640 !important;pointer-events:auto !important;}' +
      '[data-gb-chat-scroller="1"]::after{content:"";display:block;width:100%;height:var(--gb-chat-clearance,0px);flex:0 0 auto;pointer-events:none;}' +
      '[data-gb-activating-mention="1"] .cdk-overlay-container,[data-gb-activating-mention="1"] .cdk-overlay-pane,[data-gb-activating-mention="1"] [role="menu"],[data-gb-activating-mention="1"] [role="listbox"]{opacity:0 !important;pointer-events:none !important;transition:none !important;animation:none !important;}' +
      '[data-gb-probing-model="1"] .cdk-overlay-container,[data-gb-probing-model="1"] .cdk-overlay-pane,[data-gb-probing-model="1"] gem-popover,[data-gb-probing-model="1"] .gds-mode-switch-menu{opacity:0 !important;pointer-events:none !important;transition:none !important;animation:none !important;}' +
      '.gb-path-reveal-btn{display:inline-flex;align-items:center;justify-content:center;vertical-align:middle;width:19px;height:19px;margin:0 2px 0 4px;padding:0;border-radius:5px;border:1px solid color-mix(in srgb,currentColor 18%,transparent);background:color-mix(in srgb,currentColor 7%,transparent);color:inherit;opacity:.68;cursor:pointer;line-height:1;transition:opacity .15s ease,background-color .15s ease,border-color .15s ease,color .15s ease,transform .12s ease;}' +
      '.gb-path-reveal-btn:hover{opacity:1;color:#3367e8;border-color:rgba(51,103,232,.48);background:rgba(51,103,232,.14);}' +
      '.gb-path-reveal-btn:active{transform:scale(.94);}' +
      '.gb-path-reveal-btn[data-state="busy"]{opacity:.48;cursor:wait;}' +
      '.gb-path-reveal-btn[data-state="ok"]{opacity:1;color:#1ea362;border-color:rgba(30,163,98,.48);background:rgba(30,163,98,.14);}' +
      '.gb-path-reveal-btn[data-state="error"]{opacity:1;color:#d93829;border-color:rgba(217,56,41,.48);background:rgba(217,56,41,.14);}' +
      '.gb-path-reveal-toast{position:fixed;z-index:2147483645;max-width:340px;padding:6px 10px;border-radius:8px;font-size:12px;line-height:1.4;font-family:system-ui,-apple-system,sans-serif;color:#fff;background:rgba(20,24,33,.92);border:1px solid rgba(255,255,255,.14);box-shadow:0 8px 24px rgba(0,0,0,.28);pointer-events:none;}' +
      '.gb-path-reveal-toast[data-tone="error"]{background:rgba(166,34,26,.95);border-color:rgba(255,180,170,.3);}';
    (document.head || document.documentElement).append(hijackStyle);
  }

  const topHost = document.createElement("div");
  topHost.setAttribute("data-gemini-bridge-host", "top");
  const bottomHost = document.createElement("div");
  bottomHost.setAttribute("data-gemini-bridge-host", "bottom");

  const topShadow = topHost.attachShadow({ mode: shadowMode });
  const bottomShadow = bottomHost.attachShadow({ mode: shadowMode });

  const topStyle = document.createElement("style");
  topStyle.textContent = OVERLAY_CSS;
  const bottomStyle = document.createElement("style");
  bottomStyle.textContent = OVERLAY_CSS;

  const topRoot = el("div", { class: "gb-root", "data-theme": state.theme });
  const bottomRoot = el("div", { class: "gb-root", "data-theme": state.theme });

  topShadow.append(topStyle, topRoot);
  bottomShadow.append(bottomStyle, bottomRoot);

  let toastTimer = null;
  let pollTimer = null;
  let liveTimer = null;
  let countdownTimer = null;
  let glowFadeTimer = null;
  let islandHoverTimer = null;
  let islandHovered = false;
  let destroyed = false;

  const ctx = {
    transport,
    doc: document,
    win: window,
    topHost,
    bottomHost,
    topRoot,
    bottomRoot,
    topShadow,
    bottomShadow,
    state,

    isDestroyed: () => destroyed,
    defaultConnectorName,
    clearIslandHoverTimer: () => {
      clearTimeout(islandHoverTimer);
      islandHoverTimer = null;
    },

    mcpActivity: null,
    chat: null,
    usage: null,
    layout: null,
    ui: null,
    webConsent: null,

    renderTop: () => renderTop(),
    renderBottom: (skipSync) => renderBottom(skipSync),
    renderAll: () => renderAll(),
    showToast: (text, tone) => showToast(text, tone),
    setTheme: (nextTheme) => setTheme(nextTheme),
    refreshAll: (resetDraft, silent) => refreshAll(resetDraft, silent),
    syncPolicySelection: (forceReset) => syncPolicySelection(forceReset),
    effectiveConnectorName: () => effectiveConnectorName(),
    isConnectorActiveNow: () => isConnectorActiveNow(),
    syncConnectorActiveState: (triggerRender, options) => syncConnectorActiveState(triggerRender, options),
    markChatPathActivated: (pathname) => markChatPathActivated(pathname),
    triggerActivateConnector: (overrideName, options) => triggerActivateConnector(overrideName, options),
    triggerDeactivateConnector: () => triggerDeactivateConnector(),
    openOrToggleDrawer: (tab, openProjectMenu) => openOrToggleDrawer(tab, openProjectMenu),
    closeDrawerWithSmoothIsland: () => closeDrawerWithSmoothIsland(),
    applyIslandCompactInPlace: (compact) => applyIslandCompactInPlace(compact),
    appendWebTrace: (ev, detail) => mcpActivity.appendWebTrace(ev, detail),
    getActiveMcpSignal: () => mcpActivity.getActiveMcpSignal(),
    scanWebConsent: () => webConsent.scanWebConsent(),
    setSkipWebConsent: (enabled) => setSkipWebConsent(enabled),
    setConnectorName: (nextName) => setConnectorName(nextName),
    submitDecision: (item, decision) => submitDecision(item, decision),
    submitStopCall: (callId) => submitStopCall(callId),
    toggleBridgePaused: (nextPaused) => toggleBridgePaused(nextPaused),
    savePolicyObject: (policyObj, label) => savePolicyObject(policyObj, label),
    applyApproveMode: () => applyApproveMode(),
    executeRiskConfirm: () => executeRiskConfirm(),
    confirmProjectMismatchSwitch: (projectId) => confirmProjectMismatchSwitch(projectId),
    confirmProjectMismatchKeepCurrent: () => confirmProjectMismatchKeepCurrent(),
    activeApprovals: () => activeApprovals(),
  };

  const mcpActivity = createMcpActivityController(ctx);
  ctx.mcpActivity = mcpActivity;
  const chatBinding = createChatBindingController(ctx);
  ctx.chat = chatBinding;
  const usageQuota = createUsageQuotaController(ctx);
  ctx.usage = usageQuota;
  const layoutShuttle = createLayoutShuttleController(ctx);
  ctx.layout = layoutShuttle;
  const uiPanels = createUiPanelsController(ctx);
  ctx.ui = uiPanels;
  const webConsent = createWebConsentController(ctx);
  ctx.webConsent = webConsent;
  const modelLock = createModelLockController(ctx);
  globalThis.__gbModelProbeHandler = () => modelLock.probeModels(true);
  globalThis.__gbDomSnapshotHandler = () => {
    return collectGeminiDomSnapshot({
      doc: document,
      effectiveConnectorName: effectiveConnectorName(),
      modelLockConfig: modelLock.getConfig?.() || state.modelLockConfig || null,
      extensionVersion: transport.extensionVersion || "",
      consentDiag: webConsent.getConsentDiag(),
      tabSessionId: mcpActivity.getTabSessionId(),
    });
  };

  let routeWatchTimer = null;
  let lastSilentSig = "";
  let lastProjectsSig = "";

  function addBoundedSet(set, val, maxSize = 400) {
    if (set.has(val)) {
      set.delete(val);
      set.add(val);
      return;
    }
    set.add(val);
    while (set.size > maxSize) {
      const oldest = set.values().next().value;
      if (oldest === undefined) break;
      set.delete(oldest);
    }
  }

  function pruneHandledFingerprints(now = Date.now(), maxAgeMs = 60_000, maxSize = 200) {
    for (const [fp, ts] of state.handledFingerprints.entries()) {
      if (now - ts > maxAgeMs) state.handledFingerprints.delete(fp);
    }
    while (state.handledFingerprints.size > maxSize) {
      const oldest = state.handledFingerprints.keys().next().value;
      if (oldest === undefined) break;
      state.handledFingerprints.delete(oldest);
    }
  }

  function applyIslandCompactInPlace(compact) {
    compact = false;
    const curBar = bottomRoot.querySelector(".gb-bar");
    const extraEl = curBar?.querySelector(".gb-island-extra");
    if (!curBar || !extraEl || curBar.getAttribute("data-island") !== "true") return false;
    curBar.setAttribute("data-island-compact", String(compact));
    curBar.setAttribute("aria-expanded", String(!compact));
    curBar.setAttribute("aria-label", compact ? "展开 Gemini Bridge 控制台" : "Gemini Bridge 控制台");
    if (compact) {
      curBar.setAttribute("role", "button");
      curBar.setAttribute("tabindex", "0");
    } else {
      curBar.removeAttribute("role");
      curBar.removeAttribute("tabindex");
    }
    extraEl.setAttribute("aria-hidden", String(compact));
    return true;
  }

  function setIslandExpanded(nextExpanded) {
    const val = true;
    if (state.islandExpanded === val) return;
    state.islandExpanded = val;
    const islandMode = !layoutShuttle.getCachedFound()?.explicit && layoutShuttle.getLastIsHomeMode();
    if (islandMode && !layoutShuttle.getShuttleState().active && !layoutShuttle.hasUrgentIslandActivityNow()) {
      if (applyIslandCompactInPlace(!val)) {
        layoutShuttle.syncAnchors(false);
        return;
      }
    }
    renderBottom();
  }

  const onIslandMouseEnter = () => {
    islandHovered = true;
    if (destroyed || !layoutShuttle.getLastIsHomeMode() || layoutShuttle.getCachedFound()?.explicit || layoutShuttle.getShuttleState().active) return;
    clearTimeout(islandHoverTimer);
    islandHoverTimer = setTimeout(() => {
      if (destroyed || !layoutShuttle.getLastIsHomeMode() || state.islandExpanded) return;
      setIslandExpanded(true);
    }, 80);
  };
  const onIslandMouseLeave = () => {
    islandHovered = false;
    clearTimeout(islandHoverTimer);
    if (destroyed || !state.islandExpanded) return;
    islandHoverTimer = setTimeout(() => {
      if (destroyed || islandHovered || !state.islandExpanded) return;
      setIslandExpanded(false);
    }, 340);
  };
  bottomRoot.addEventListener("mouseenter", onIslandMouseEnter);
  bottomRoot.addEventListener("mouseleave", onIslandMouseLeave);

  function showToast(text, tone = "info") {
    state.toast = { text, tone };
    renderTop();
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      state.toast = null;
      renderTop();
    }, 3000);
  }

  function setTheme(nextTheme) {
    state.theme = nextTheme;
    topRoot.setAttribute("data-theme", nextTheme);
    bottomRoot.setAttribute("data-theme", nextTheme);
  }

  function setSkipWebConsent(enabled) {
    state.skipWebConsent = Boolean(enabled);
    if (state.skipWebConsent) state.handledFingerprints.clear();
    if (typeof transport.setSkipWebConsent === "function") {
      Promise.resolve(transport.setSkipWebConsent(state.skipWebConsent)).catch(() => {});
    } else if (transport.mode !== "extension") {
      try {
        localStorage.setItem("gemini_bridge_skip_web_consent", state.skipWebConsent ? "1" : "0");
      } catch {}
    }
    webConsent.scanWebConsent();
  }

  function closeDrawerWithSmoothIsland() {
    state.drawerTab = null;
    state.moreSettingsOpen = false;
    state.projectMenuOpen = false;
    state.riskConfirm = null;
    state.workspaceAddForm = null;
    state.connectorPicker = null;
    const shouldSmoothCollapse = Boolean(
      layoutShuttle.getLastIsHomeMode() && !islandHovered && !state.islandExpanded && !layoutShuttle.getCachedFound()?.explicit && !layoutShuttle.getShuttleState().active
    );
    if (shouldSmoothCollapse) {
      state.islandExpanded = true;
      renderAll();
      requestAnimationFrame(() => {
        if (!destroyed && !islandHovered && !state.drawerTab && !state.connectorPicker) setIslandExpanded(false);
      });
      return;
    }
    renderAll();
  }

  function openOrToggleDrawer(tab, openProjectMenu = false) {
    if (state.drawerTab === tab && (!openProjectMenu || state.projectMenuOpen)) {
      closeDrawerWithSmoothIsland();
      return;
    }
    state.drawerTab = tab;
    // 每次打开设置卡片一律默认显示摘要！
    state.moreSettingsOpen = false;
    state.projectMenuOpen = Boolean(openProjectMenu && tab === "settings");
    state.quickProjMenuOpen = false;
    state.usageMenuOpen = false;
    state.riskConfirm = null;
    state.workspaceAddForm = null;
    state.connectorPicker = null;
    if (tab === "records") {
      refreshAll(false, true);
    }
    renderAll();
  }

  const ACTIVATED_PATHS_KEY = "gemini_bridge_activated_paths_v1";
  function normalizeActivatedChatPath(pathname) {
    return chatBinding.normalizeDeactivatedChatPath(pathname) || (typeof pathname === "string" ? pathname.trim() : "");
  }
  try {
    const rawPaths = globalThis.sessionStorage?.getItem(ACTIVATED_PATHS_KEY);
    if (rawPaths) {
      const parsed = JSON.parse(rawPaths);
      if (Array.isArray(parsed)) {
        for (const p of parsed) {
          const norm = normalizeActivatedChatPath(p);
          if (norm && norm.startsWith("/") && !isHomeUrlPath(norm)) state.activatedChatPaths.add(norm);
        }
      }
    }
  } catch {}

  function persistActivatedPaths() {
    try {
      const arr = [...state.activatedChatPaths].slice(-50);
      globalThis.sessionStorage?.setItem(ACTIVATED_PATHS_KEY, JSON.stringify(arr));
    } catch {}
  }

  function markChatPathActivated(pathname) {
    const norm = normalizeActivatedChatPath(pathname);
    if (!norm || isHomeUrlPath(norm)) return;
    if (!state.activatedChatPaths.has(norm)) {
      addBoundedSet(state.activatedChatPaths, norm, 200);
      persistActivatedPaths();
    }
  }

  function unmarkChatPathActivated(pathname) {
    if (!pathname) return;
    const norm = normalizeActivatedChatPath(pathname);
    let changed = state.activatedChatPaths.delete(pathname);
    if (norm && state.activatedChatPaths.delete(norm)) changed = true;
    if (changed) {
      persistActivatedPaths();
    }
  }

  function isConnectorActiveNow() {
    if (state.connectorDraftActive) return true;
    const curPath = location.pathname || "/";
    const norm = normalizeActivatedChatPath(curPath);
    if (!isHomeUrlPath(curPath) && (state.activatedChatPaths.has(curPath) || (norm && state.activatedChatPaths.has(norm)))) {
      return true;
    }
    if (
      isHomeUrlPath(curPath) &&
      state.pendingHomeActivatedAt > 0 &&
      Date.now() - state.pendingHomeActivatedAt < 10 * 60 * 1000
    ) {
      return true;
    }
    return false;
  }

  function syncConnectorActiveState(triggerRender = true, options = {}) {
    const prev = isConnectorActiveNow();
    const prevDraftActive = state.connectorDraftActive;
    const editor = findComposerEditor(document, layoutShuttle.getCachedFound()?.pill || null);
    const inDraft = Boolean(editor && hasConnectorMentionInEditor(editor, effectiveConnectorName()));
    const curPath = location.pathname || "/";
    const now = Date.now();

    if (options?.fromNavigation) {
      // 路由刚切换时旧会话输入框可能尚未被 Angular 清空，绝不能把残留芯片误归属到新会话或误删取消记录
      state.navigatingTransitionUntil = now + 1200;
      state.staleNavEditor = inDraft ? editor : null;
      state.staleNavPath = inDraft ? String(options?.prevPath || "") : "";
      state.connectorDraftActive = false;
      const next = isConnectorActiveNow();
      if (triggerRender && next !== prev) {
        renderBottom();
      }
      return next;
    }

    if (!inDraft) {
      if (state.staleNavEditor || state.navigatingTransitionUntil > 0) {
        state.staleNavEditor = null;
        state.staleNavPath = "";
        state.navigatingTransitionUntil = 0;
      }
    } else {
      const inNavCooldown =
        state.navigatingTransitionUntil > 0 &&
        now < state.navigatingTransitionUntil &&
        (editor === state.staleNavEditor || (state.staleNavPath && state.staleNavPath !== curPath));
      if (inNavCooldown) {
        state.connectorDraftActive = false;
        const next = isConnectorActiveNow();
        if (triggerRender && next !== prev) {
          renderBottom();
        }
        return next;
      }
      state.staleNavEditor = null;
      state.staleNavPath = "";
      state.navigatingTransitionUntil = 0;
    }

    state.connectorDraftActive = inDraft;
    if (inDraft) {
      if (isHomeUrlPath(curPath)) {
        state.userDeactivatedHome = false;
        state.pendingHomeDeactivatedTransferAt = 0;
        state.pendingHomeActivatedAt = Date.now();
      } else {
        chatBinding.unmarkChatPathDeactivated(curPath);
        markChatPathActivated(curPath);
      }
    } else if (
      prevDraftActive &&
      editor &&
      editor.isConnected &&
      !options?.fromSend &&
      !state.activatingConnector &&
      !state.pendingNextTurnActivate &&
      !(state.turnSendAt > 0 && Date.now() - state.turnSendAt < 3000)
    ) {
      // 方案 A：用户在输入框手动删掉工具芯片，视同本会话解除挂载（不再自动补全，也不再注入项目标签）
      state.pendingHomeActivatedAt = 0;
      if (isHomeUrlPath(curPath)) {
        state.userDeactivatedHome = true;
      } else {
        chatBinding.markChatPathDeactivated(curPath);
        unmarkChatPathActivated(curPath);
      }
      showToast(`已移除「${effectiveConnectorName()}」，本会话将不再自动挂载`, "info");
    }
    const next = isConnectorActiveNow();
    if (triggerRender && next !== prev) {
      renderBottom();
    }
    return next;
  }

  function triggerDeactivateConnector() {
    const targetName = effectiveConnectorName();
    const curPath = location.pathname || "/";
    const res = deactivateGeminiConnector({
      doc: document,
      pillEl: layoutShuttle.getCachedFound()?.pill || findComposerPill(document)?.pill || null,
      targetName,
    });
    state.connectorDraftActive = false;
    state.pendingHomeActivatedAt = 0;
    if (isHomeUrlPath(curPath)) state.userDeactivatedHome = true;
    else chatBinding.markChatPathDeactivated(curPath);
    state.pendingNextTurnActivate = false;
    unmarkChatPathActivated(curPath);
    state.connectorPicker = null;
    showToast(
      res.removedFromEditor ? `已取消激活并移除「${targetName}」` : `已取消激活「${targetName}」`,
      "info"
    );
    renderAll();
    return res;
  }

  async function triggerActivateConnector(overrideName = "", options = {}) {
    if (state.activatingConnector) return { status: "busy" };
    const silent = Boolean(options?.silent);
    const expectedPath = typeof options?.expectedPath === "string" ? options.expectedPath : "";
    const targetName = normalizeConnectorName(overrideName) || effectiveConnectorName();
    state.activatingConnector = true;
    state.connectorPicker = null;
    renderBottom();
    renderTop();
    try {
      const res = await activateGeminiConnector({
        doc: document,
        pillEl: layoutShuttle.getCachedFound()?.pill || findComposerPill(document)?.pill || null,
        targetName,
        shouldAbortBeforeInsert: options?.shouldAbortBeforeInsert || null,
        shouldAbort: options?.shouldAbort || null,
        abortOnUserInput: Boolean(options?.abortOnUserInput),
      });
      if (destroyed) return res;
      if (res.status === "aborted") {
        return res;
      }
      if (res.status === "activated" || res.status === "already_active") {
        const curPath = location.pathname || "/";
        if (expectedPath && curPath !== expectedPath) {
          return { status: "aborted" };
        }
        if (res.autoDetected && res.name) {
          setConnectorName(res.name);
        }
        state.connectorDraftActive = true;
        state.staleNavEditor = null;
        state.staleNavPath = "";
        state.navigatingTransitionUntil = 0;
        if (isHomeUrlPath(curPath)) {
          state.userDeactivatedHome = false;
          state.pendingHomeDeactivatedTransferAt = 0;
          state.pendingHomeActivatedAt = Date.now();
        } else if (!silent || chatBinding.hasBridgeEvidenceForChat(curPath, document)) {
          if (!silent) {
            chatBinding.unmarkChatPathDeactivated(curPath);
          }
          markChatPathActivated(curPath);
        }
        if (res.status === "already_active") {
          showToast(`当前输入框已挂载「${res.name}」，可直接发送`, "ok");
        } else if (res.autoDetected) {
          showToast(`已自动识别并激活「${res.name}」（已记住）`, "ok");
        } else {
          showToast(`已激活「${res.name}」，可直接提问`, "ok");
        }
      } else if (res.status === "needs_choice") {
        if (!silent) {
          state.connectorPicker = {
            candidates: res.candidates || [],
            draft: effectiveConnectorName(),
            error: "",
          };
          showToast("检测到多个自定义连接，请点选一次以记住", "info");
        }
      } else if (res.status === "no_editor") {
        if (!silent) showToast("未找到 Gemini 输入框，请先切到对话输入区域", "error");
      } else if (res.status === "menu_timeout") {
        if (!silent) showToast("未能唤起 Gemini @ 菜单，请先点一下输入框后再试", "error");
      } else if (res.status === "click_no_effect") {
        if (!silent) showToast(`选中「${res.name || targetName}」后未生效，请重试`, "error");
      } else {
        const avail = Array.isArray(res.availableApps) && res.availableApps.length > 0
          ? `（实际菜单项：${res.availableApps.slice(0, 6).join("、")}）`
          : "";
        if (!silent) {
          state.connectorPicker = {
            candidates: [],
            draft: effectiveConnectorName(),
            error: `菜单中未找到「${targetName}」${avail}，请确认已在 Gemini 关联本机 MCP，或在下方核对连接名称。`,
          };
        }
      }
      return res;
    } catch (err) {
      if (!destroyed && !silent) showToast(err?.message || "激活工具失败", "error");
      return { status: "error", message: err?.message || "" };
    } finally {
      if (destroyed) return;
      state.activatingConnector = false;
      renderAll();
    }
  }



  function syncPolicySelection(forceReset = false) {
    const dash = state.dashboard;
    if (!dash) return;
    if (dash.connections.length === 0) {
      state.selectedConnectionId = dash.enforcement === "active" ? "" : "preview";
    } else if (!dash.connections.some((c) => c.id === state.selectedConnectionId)) {
      state.selectedConnectionId = dash.connections[0].id;
    }
    if (dash.projects.length === 0) {
      state.selectedProjectId = "";
      state.policyDraft = null;
      state.policyBaseline = null;
      state.policyRevision = 0;
      state.policyDirty = false;
      return;
    }
    const curPath = location.pathname || "/";
    const validIds = new Set(dash.projects.map((p) => p.id));
    const boundPid = chatBinding.getBoundProjectForPath(curPath);
    if (boundPid && validIds.has(boundPid)) {
      state.selectedProjectId = boundPid;
    } else if (isHomeUrlPath(curPath)) {
      const homePid = chatBinding.getHomeProjectId();
      if (homePid && validIds.has(homePid)) {
        state.selectedProjectId = homePid;
      } else {
        const def = dash.projects.find((p) => p.isDefault) ?? dash.projects[0];
        state.selectedProjectId = def.id;
      }
    } else {
      const domBound = chatBinding.detectBoundProjectFromDom?.(document, validIds);
      if (domBound && validIds.has(domBound)) {
        chatBinding.bindProjectToChatPath(curPath, domBound);
        state.selectedProjectId = domBound;
      } else {
        const homePid = chatBinding.getHomeProjectId();
        if (homePid && validIds.has(homePid)) {
          state.selectedProjectId = homePid;
        } else {
          const def = dash.projects.find((p) => p.isDefault) ?? dash.projects[0];
          state.selectedProjectId = def.id;
        }
      }
    }
    const project = dash.projects.find((p) => p.id === state.selectedProjectId);
    const installedPlugins = Array.isArray(dash.plugins) ? dash.plugins : [];
    const matched = dash.policies.find(
      (entry) =>
        entry.projectId === state.selectedProjectId &&
        entry.policy?.connectionId === state.selectedConnectionId
    );
    const withCommand = supportsCommandPolicy(dash, matched?.policy);
    const serverPolicy = normalizePolicy(
      matched?.policy,
      state.selectedConnectionId,
      project,
      installedPlugins,
      withCommand
    );
    const serverRevision = matched?.revision ?? 0;
    if (forceReset || !state.policyDirty || !state.policyDraft) {
      state.policyBaseline = JSON.stringify(serverPolicy);
      state.policyDraft = JSON.parse(state.policyBaseline);
      state.policyRevision = serverRevision;
      state.policyDirty = false;
      if (state.policySaveState === "error") {
        state.policySaveState = "idle";
        state.policySaveMessage = "";
        state.policySaveCode = null;
      }
    }
  }

  function activeApprovals() {
    return state.approvals.filter((a) => a.status === "pending" || a.status === "running");
  }

  async function submitDecision(item, decision) {
    if (!item || state.decidingIds.has(item.id)) return;
    state.allowMenuItemId = null;
    state.decidingIds.add(item.id);
    renderTop();
    try {
      const updated = await transport.decideApproval(item.id, decision);
      const idx = state.approvals.findIndex((x) => x.id === item.id);
      if (idx >= 0 && updated) state.approvals[idx] = updated;

      await refreshAll(decision === "allow_all" || decision === "allow_similar", true);
      ensureRunningPoll();
    } catch (error) {
      if (error?.code === "already_decided" || error?.code === "revision_conflict") {
        showToast(error?.message || "状态已更新，正在刷新", "error");
        await refreshAll(false, true);
      } else {
        showToast(error?.message || "操作失败", "error");
      }
    } finally {
      state.decidingIds.delete(item.id);
      renderAll();
    }
  }

  async function submitStopCall(callId) {
    if (!callId || state.stoppingCallIds.has(callId) || typeof transport.stopCall !== "function") return;
    state.stoppingCallIds.add(callId);
    renderAll();
    try {
      await transport.stopCall(callId);
      showToast("已在本机停止正在运行的命令");
      await refreshAll(false, true);
    } catch (error) {
      if (error?.code === "not_found" || error?.code === "already_finished") {
        await refreshAll(false, true);
      } else {
        showToast(error?.message || "停止命令失败", "error");
      }
    } finally {
      state.stoppingCallIds.delete(callId);
      renderAll();
    }
  }

  async function toggleBridgePaused(nextPaused) {
    if (state.togglingPause || typeof transport.setBridgePaused !== "function") return;
    state.togglingPause = true;
    renderAll();
    try {
      const res = await transport.setBridgePaused(Boolean(nextPaused));
      if (state.dashboard) state.dashboard.paused = Boolean(res?.paused ?? nextPaused);
      if (nextPaused) {
        state.recentMcpCall = null;
        showToast("已暂停本机工具调用，后台残留调用将被立即拦截");
      } else {
        showToast("已恢复本机工具调用");
      }
      await refreshAll(false, true);
    } catch (error) {
      showToast(error?.message || "切换暂停状态失败", "error");
    } finally {
      state.togglingPause = false;
      renderAll();
    }
  }

  async function savePolicyObject(policyObj, successLabel) {
    if (!policyObj || !state.selectedProjectId) return false;
    state.policySaveState = "saving";
    state.policySaveMessage = "";
    state.policySaveCode = null;
    renderAll();
    try {
      const primaryCid = policyObj.connectionId || state.selectedConnectionId;
      const saved = await transport.saveProjectPolicy(
        state.selectedProjectId,
        policyObj,
        state.policyRevision
      );
      state.policyRevision = saved?.revision ?? state.policyRevision + 1;
      state.policyBaseline = JSON.stringify(saved?.policy ?? policyObj);
      state.policyDraft = JSON.parse(state.policyBaseline);
      state.policyDirty = false;
      state.policySaveState = "saved";

      // 多账号/多连接场景：将当前保存的权限同步到其余已配对连接
      const otherConns = (state.dashboard?.connections ?? []).filter(
        (c) => c?.id && c.id !== primaryCid
      );
      let syncFailed = 0;
      for (const conn of otherConns) {
        const matched = (state.dashboard?.policies ?? []).find(
          (entry) =>
            entry.projectId === state.selectedProjectId &&
            entry.policy?.connectionId === conn.id
        );
        const rev = matched?.revision ?? 0;
        const clonedPolicy = {
          ...(saved?.policy ?? policyObj),
          connectionId: conn.id,
        };
        try {
          await transport.saveProjectPolicy(state.selectedProjectId, clonedPolicy, rev);
        } catch {
          syncFailed += 1;
        }
      }

      await refreshAll(true, true);
      state.policySaveState = "saved";
      if (syncFailed > 0) {
        showToast(`当前连接已保存，但有 ${syncFailed} 个连接同步失败，请刷新后重试`, "error");
      } else if (otherConns.length > 0 && successLabel) {
        showToast(`${successLabel}（已同步至全部 ${otherConns.length + 1} 个连接）`);
      }
      return true;
    } catch (error) {
      state.policySaveState = "error";
      state.policySaveCode = error?.code ?? null;
      state.policySaveMessage =
        error?.code === "revision_conflict"
          ? "权限已被更新，请刷新后再试。"
          : `保存失败：${error?.message || "未知错误"}`;
      showToast(state.policySaveMessage, "error");
      return false;
    } finally {
      renderAll();
    }
  }

  async function applyApproveMode() {
    const dash = state.dashboard;
    if (!dash || !state.selectedProjectId) return;
    const project = dash.projects.find((p) => p.id === state.selectedProjectId);
    const installedPlugins = Array.isArray(dash.plugins) ? dash.plugins : [];
    const withCommand = supportsCommandPolicy(dash, state.policyDraft);
    const nextPolicy = buildPresetPolicy("approve", state.selectedConnectionId, project, installedPlugins, withCommand);
    state.policyDraft = nextPolicy;
    state.policyDirty = JSON.stringify(nextPolicy) !== state.policyBaseline;
    if (dash.enforcement !== "active") {
      setSkipWebConsent(false);
      renderAll();
      return;
    }
    const ok = await savePolicyObject(nextPolicy, "已切回「审批」模式");
    if (ok) {
      setSkipWebConsent(false);
      renderAll();
    }
  }

  async function executeRiskConfirm() {
    const req = state.riskConfirm;
    if (!req || !req.checked) return;
    state.riskConfirm = null;

    if (req.kind === "skip_web") {
      setSkipWebConsent(true);
      renderAll();
      return;
    }

    if (req.kind === "auto_all") {
      const dash = state.dashboard;
      if (!dash || !state.selectedProjectId) return;
      const project = dash.projects.find((p) => p.id === state.selectedProjectId);
      const installedPlugins = Array.isArray(dash.plugins) ? dash.plugins : [];
      const withCommand = supportsCommandPolicy(dash, state.policyDraft);
      const nextPolicy = buildPresetPolicy("auto", state.selectedConnectionId, project, installedPlugins, withCommand);
      state.policyDraft = nextPolicy;
      state.policyDirty = JSON.stringify(nextPolicy) !== state.policyBaseline;
      if (dash.enforcement !== "active") {
        // 预览态同步开启自动跳过网页自带小卡片
        setSkipWebConsent(true);
        renderAll();
        return;
      }
      const ok = await savePolicyObject(nextPolicy);
      if (ok) {
        // 完全放开保存成功后同步开启自动跳过网页自带小卡片
        setSkipWebConsent(true);
        renderAll();
      }
    }
  }



  let lastRenderedDrawerTab = null;



  function renderTop() {
    const prevDrawerBody = topRoot.querySelector(".gb-drawer-body");
    const prevScrollTop =
      prevDrawerBody && lastRenderedDrawerTab && lastRenderedDrawerTab === state.drawerTab
        ? prevDrawerBody.scrollTop
        : 0;
    const stack = el("div", { class: "gb-stack" });
    if (state.toast) {
      stack.append(el("div", { class: "gb-toast", "data-tone": state.toast.tone, text: state.toast.text }));
    } else {
      const recentAlert = uiPanels.formatRecentAlert(state.activities?.[0]);
      if (recentAlert) {
        const alertBtn = el("button", {
          type: "button",
          class: "gb-toast gb-alert-pill",
          "data-tone": "error",
          text: `${recentAlert.text} · 点击查看`,
        });
        alertBtn.addEventListener("click", () => openOrToggleDrawer(recentAlert.drawer, false));
        stack.append(alertBtn);
      }
    }
    const pickerNode = uiPanels.renderConnectorPickerCard();
    if (pickerNode) stack.append(pickerNode);
    const mismatchNode = uiPanels.renderProjectMismatchCard();
    if (mismatchNode) stack.append(mismatchNode);
    const quickMenuNode = uiPanels.renderQuickProjectMenu();
    if (quickMenuNode) stack.append(quickMenuNode);
    const drawerNode = uiPanels.renderDrawer();
    if (drawerNode) stack.append(drawerNode);
    const approvalNode = uiPanels.renderApprovalCard();
    if (approvalNode) {
      stack.append(approvalNode);
    } else {
      const webNode = uiPanels.renderWebConsentCard();
      if (webNode) stack.append(webNode);
    }
    topRoot.replaceChildren(stack);
    const nextDrawerBody = topRoot.querySelector(".gb-drawer-body");
    lastRenderedDrawerTab = nextDrawerBody ? state.drawerTab : null;
    if (nextDrawerBody && prevScrollTop > 0) {
      nextDrawerBody.scrollTop = prevScrollTop;
    }
    layoutShuttle.syncChatBottomClearance();
  }

  function renderBottom(skipSync = false) {
    const dash = state.dashboard;
    const svcState = state.transportError
      ? "error"
      : !dash
        ? "loading"
        : dash.service?.state === "ready"
          ? "ready"
          : "offline";

    const active = activeApprovals();
    const mcpSignal = mcpActivity.getActiveMcpSignal();
    const hasPoppedCard = Boolean(
      state.drawerTab ||
        state.connectorPicker ||
        state.projectMismatchPrompt ||
        (active.length > 0 && !state.cardMinimized) ||
        (state.detectedConsentCards.length > 0 && !state.webCardMinimized)
    );
    const dotState =
      svcState === "ready" && mcpSignal.active
        ? mcpSignal.risk === "high"
          ? "calling-high"
          : hasPoppedCard
            ? "calling-paused"
            : "calling"
        : svcState;

    const islandMode = !layoutShuttle.getCachedFound()?.explicit && layoutShuttle.getLastIsHomeMode();
    const shuttleState = layoutShuttle.getShuttleState();
    const visualIsland = shuttleState.active && shuttleState.holdFrames > 0 ? !shuttleState.targetIsHome : islandMode;
    const hasUrgentIslandActivity = Boolean(
      (mcpSignal.active && !mcpSignal.passiveGlow) ||
        active.length > 0 ||
        state.detectedConsentCards.length > 0 ||
        state.drawerTab ||
        state.connectorPicker ||
        state.projectMismatchPrompt
    );
    const isShuttleReturning = Boolean(
      shuttleState.active &&
        shuttleState.targetIsHome &&
        shuttleState.holdFrames === 0 &&
        !shuttleState.compactSwitched &&
        !state.islandExpanded &&
        !hasUrgentIslandActivity
    );
    const islandCompact = false;
    const brandIcon = transport.iconUrl
      ? el("img", { src: transport.iconUrl, alt: "", width: visualIsland ? "15" : "14", height: visualIsland ? "15" : "14" })
      : svgIcon("spark", visualIsland ? 14 : 13);

    const statusDotEl = el("span", { class: "gb-dot", "data-s": dotState });
    const statusTextEl =
      state.contextInvalidated
        ? el("span", { style: "color:var(--warn);font-weight:450;", text: "扩展已更新，请刷新" })
        : svcState === "offline"
          ? el("span", { style: "color:var(--warn);font-weight:450;", text: "离线" })
          : svcState === "error"
            ? el("span", { style: "color:var(--danger);font-weight:450;", text: "未连接" })
            : null;

    const midExtras = [];
    const isBridgePaused = Boolean(dash?.paused);
    if (svcState === "ready" && isBridgePaused && typeof transport.setBridgePaused === "function") {
      const resumeBtn = el("button", {
        type: "button",
        class: "gb-bar-btn",
        "data-tone": "warn",
        disabled: state.togglingPause,
        title: "本机工具调用已暂停，所有云端工具请求都会被拦截；点击恢复",
        text: state.togglingPause ? "恢复中…" : "已暂停 · 恢复",
      });
      resumeBtn.addEventListener("click", () => toggleBridgePaused(false));
      midExtras.push(resumeBtn);
    } else if (mcpSignal.active && mcpSignal.label) {
      const tipLabel = mcpSignal.fullLabel || mcpSignal.label;
      midExtras.push(
        el(
          "span",
          {
            class: "gb-bar-live",
            "data-risk": mcpSignal.background ? "high" : mcpSignal.risk,
            title: mcpSignal.background
              ? `${tipLabel}（当前页已停止，检测到后台旧任务或其他会话仍在调用本机工具）`
              : tipLabel,
          },
          [
            el("span", { class: "gb-bar-live-dot", "aria-hidden": "true" }),
            el("span", { class: "gb-bar-live-text", text: mcpSignal.label }),
          ]
        )
      );
      if (mcpSignal.stopCallId && typeof transport.stopCall === "function") {
        const stopping = state.stoppingCallIds.has(mcpSignal.stopCallId);
        const stopBtn = el(
          "button",
          {
            type: "button",
            class: "gb-stop-pill",
            disabled: stopping,
            "data-call-id": mcpSignal.stopCallId,
            title: "直接在本机停止当前正在执行的命令",
            "aria-label": "停止当前本机命令",
          },
          [
            el("span", { class: "gb-stop-sq", "aria-hidden": "true" }),
            el("span", { text: stopping ? "停止中…" : "停止" }),
          ]
        );
        stopBtn.addEventListener("click", () => submitStopCall(mcpSignal.stopCallId));
        midExtras.push(stopBtn);
      }
      if (svcState === "ready" && typeof transport.setBridgePaused === "function") {
        const pauseBtn = el("button", {
          type: "button",
          class: "gb-bar-btn",
          "data-tone": mcpSignal.background ? "warn" : "cobalt",
          disabled: state.togglingPause,
          title: "暂停本机所有工具调用，立刻掐断后台残留任务",
          text: state.togglingPause ? "暂停中…" : "暂停",
        });
        pauseBtn.addEventListener("click", () => toggleBridgePaused(true));
        midExtras.push(pauseBtn);
      }
    }

    const needsPair =
      svcState === "ready" &&
      dash?.enforcement === "active" &&
      (dash?.connections?.length ?? 0) === 0;

    if (svcState === "error" || svcState === "offline" || needsPair) {
      const guideBtn = el(
        "button",
        {
          type: "button",
          class: "gb-bar-btn",
          "data-tone": "cobalt",
          "data-active": String(state.drawerTab === "setup"),
        },
        [svgIcon("terminal", 12), el("span", { text: needsPair ? "配对 Gemini" : "连接本机" })]
      );
      guideBtn.addEventListener("click", () => openOrToggleDrawer("setup"));
      midExtras.push(el("span", { class: "gb-bar-sep", "aria-hidden": "true" }), guideBtn);
    }

    if (active.length > 0) {
      const pendingBtn = el("button", {
        type: "button",
        class: "gb-bar-btn",
        "data-tone": "cobalt",
        text: `${active.length} 待确认`,
      });
      pendingBtn.addEventListener("click", () => {
        state.cardMinimized = !state.cardMinimized;
        renderAll();
      });
      midExtras.push(pendingBtn);
    }

    if (state.detectedConsentCards.length > 0) {
      const count = state.detectedConsentCards.length;
      const consentChip = el("button", {
        type: "button",
        class: "gb-bar-btn",
        "data-tone": "warn",
        text: count > 1 ? `网页确认 ${count}` : "网页确认",
      });
      consentChip.addEventListener("click", () => {
        if (state.drawerTab) {
          state.drawerTab = null;
          state.webCardMinimized = false;
        } else {
          state.webCardMinimized = !state.webCardMinimized;
        }
        renderTop();
        renderBottom();
      });
      midExtras.push(consentChip);
    }

    const right = el("div", { class: "gb-bar-right" });
    if (svcState === "ready" && !needsPair) {
      const isActivated = isConnectorActiveNow();
      const targetConnName = effectiveConnectorName();
      const activateBtn = el(
        "button",
        {
          type: "button",
          class: "gb-bar-btn",
          "data-action": "activate-connector",
          "data-tone": isActivated ? "ok" : "cobalt",
          "data-activated": String(isActivated),
          disabled: state.activatingConnector,
          title: isActivated
            ? `「${targetConnName}」已激活（点击取消激活并移除输入框工具芯片）`
            : `把「${targetConnName}」挂载到当前 Gemini 输入框`,
          "aria-label": isActivated ? `取消激活：${targetConnName}` : `激活工具：${targetConnName}`,
        },
        [
          svgIcon(isActivated ? "check" : "plug", 13),
          el("span", { text: state.activatingConnector ? "激活中…" : isActivated ? "已激活" : "激活" }),
        ]
      );
      activateBtn.addEventListener("click", () => {
        if (isConnectorActiveNow()) triggerDeactivateConnector();
        else triggerActivateConnector();
      });
      right.append(activateBtn);

      const recordsBtn = el(
        "button",
        {
          type: "button",
          class: "gb-bar-btn",
          "data-active": String(state.drawerTab === "records"),
        },
        [svgIcon("clock", 13), el("span", { text: "记录" })]
      );
      recordsBtn.addEventListener("click", () => openOrToggleDrawer("records"));
      right.append(recordsBtn);

      // 唯一的权限与项目设置入口：按已保存生效策略展示真实模式与例外，并为多项目提供彩色徽章区分
      if (state.selectedProjectId && dash) {
        const proj = dash.projects.find((p) => p.id === state.selectedProjectId);
        const projDisplay = chatBinding.getProjectDisplayName(proj) || state.selectedProjectId;
        const projColorIdx = chatBinding.getProjectColorIndex?.(proj?.id || state.selectedProjectId, dash.projects) ?? 0;
        const summary = describePolicySummary(state.policyBaseline || state.policyDraft, proj, dash.plugins ?? []);
        const barTone = summary.mode === "auto" || summary.elevated ? "auto" : null;
        const barTitle = summary.detail
          ? `当前项目：${projDisplay} · ${summary.detail}`
          : `切换项目或打开设置（当前项目：${projDisplay}）`;

        const quickBtn = el(
          "button",
          {
            type: "button",
            class: "gb-bar-btn",
            "data-role": "project",
            "data-proj-color": String(projColorIdx),
            "data-active": String(state.quickProjMenuOpen || state.drawerTab === "settings"),
            "data-tone": barTone,
            title: barTitle,
          },
          [
            el("span", { class: "gb-proj-dot", "data-proj-color": String(projColorIdx), "aria-hidden": "true" }),
            el("span", { class: "gb-bar-btn-text-cap", text: projDisplay }),
            el("span", { class: "gb-bar-caret", "aria-hidden": "true", text: "▾" }),
          ]
        );
        quickBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          state.drawerTab = null;
          state.quickProjMenuOpen = !state.quickProjMenuOpen;
          state.usageMenuOpen = false;
          renderAll();
        });
        right.append(quickBtn);
      } else if (dash && dash.projects.length === 0 && uiPanels.canAddWorkspace(dash)) {
        const addFirstBtn = el(
          "button",
          {
            type: "button",
            class: "gb-bar-btn",
            "data-active": String(state.drawerTab === "settings"),
            title: "打开设置添加第一个工作区",
          },
          [svgIcon("sliders", 13), el("span", { class: "gb-bar-btn-text-cap", text: "＋ 添加工作区" })]
        );
        addFirstBtn.addEventListener("click", () => openOrToggleDrawer("settings", false));
        right.append(addFirstBtn);
      }
    }

    const usagePctText = state.usageData?.current ? `用量 ${state.usageData.current.pct}%` : "用量";
    const usageBtn = el(
      "button",
      {
        type: "button",
        class: "gb-bar-btn",
        "data-role": "usage",
        "data-active": String(state.usageMenuOpen),
        title: "点击手动刷新并查看当前 Gemini 用量限额",
      },
      [el("span", { text: state.usageLoading ? "用量…" : usagePctText })]
    );
    usageBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (state.drawerTab) state.drawerTab = null;
      state.quickProjMenuOpen = false;
      state.usageMenuOpen = !state.usageMenuOpen;
      if (state.usageMenuOpen && !state.usageData) {
        usageQuota.refreshUsageQuota();
      } else {
        renderAll();
      }
    });
    right.append(usageBtn);

    let barNode;
    if (visualIsland) {
      const brandTitle =
        svcState === "offline"
          ? "Gemini Bridge（本机离线，悬停或点击展开）"
          : svcState === "error"
            ? "Gemini Bridge（未连接，悬停或点击展开）"
            : "Gemini Bridge（悬停或点击展开）";
      const brandPill = el("span", { class: "gb-brand-pill", title: brandTitle }, [
        brandIcon,
        el("span", { text: "Gemini Bridge" }),
      ]);
      const extraChildren = [statusDotEl, statusTextEl, ...midExtras];
      if (right.children.length > 0) {
        extraChildren.push(el("span", { class: "gb-island-sep", "aria-hidden": "true" }), right);
      }
      const islandExtra = el(
        "div",
        {
          class: "gb-island-extra",
          "aria-hidden": String(islandCompact),
        },
        extraChildren
      );
      barNode = el(
        "div",
        {
          class: "gb-bar",
          role: islandCompact ? "button" : null,
          tabindex: islandCompact ? "0" : null,
          "aria-label": islandCompact ? "展开 Gemini Bridge 控制台" : "Gemini Bridge 控制台",
          "aria-expanded": String(!islandCompact),
          "data-island": "true",
          "data-island-compact": String(islandCompact),
          "data-shuttle-returning": isShuttleReturning ? "true" : null,
        },
        [brandPill, islandExtra]
      );
      barNode.addEventListener("click", (ev) => {
        if (barNode.getAttribute("data-island-compact") !== "true") return;
        ev.stopPropagation();
        clearTimeout(islandHoverTimer);
        setIslandExpanded(true);
      });
      barNode.addEventListener("keydown", (ev) => {
        if (barNode.getAttribute("data-island-compact") !== "true") return;
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          ev.stopPropagation();
          clearTimeout(islandHoverTimer);
          setIslandExpanded(true);
        }
      });
    } else {
      const left = el("div", { class: "gb-bar-left" }, [
        el("span", { class: "gb-brand-pill", title: "Gemini Bridge 本机服务状态" }, [
          brandIcon,
          el("span", { text: "Gemini Bridge" }),
          statusDotEl,
          statusTextEl,
        ]),
        ...midExtras,
      ]);
      const barChildren =
        right.children.length > 0
          ? [left, el("span", { class: "gb-island-sep", "aria-hidden": "true" }), right]
          : [left];
      barNode = el(
        "div",
        {
          class: "gb-bar",
          "data-island": "false",
          "data-island-compact": "false",
        },
        barChildren
      );
    }

    // 光晕三态生命周期：on（柔和点亮） -> fading（1.1s 边旋转边柔和黯淡） -> off（卸载图层零开销）
    let glowPhase = "off";
    let glowMode = "idle";
    let glowRisk = "normal";
    let glowFadeDelay = "0s";
    const nowPerf = performance.now();

    if (mcpSignal.active) {
      if (!state.glowActiveSince) state.glowActiveSince = nowPerf;
      if (state.glowFade) {
        state.glowFade = null;
        clearTimeout(glowFadeTimer);
        glowFadeTimer = null;
      }
      state.lastGlowMeta = { mode: mcpSignal.mode, risk: mcpSignal.risk };
      glowPhase = "on";
      glowMode = mcpSignal.mode;
      glowRisk = mcpSignal.risk;
      const inElapsed = Math.min(340, Math.max(0, nowPerf - state.glowActiveSince));
      glowFadeDelay = `-${(inElapsed / 1000).toFixed(3)}s`;
    } else {
      if (state.glowActiveSince && state.lastGlowMeta) {
        state.glowActiveSince = 0;
        state.glowFade = {
          mode: state.lastGlowMeta.mode,
          risk: state.lastGlowMeta.risk,
          startedAt: nowPerf,
        };
        clearTimeout(glowFadeTimer);
        glowFadeTimer = setTimeout(() => {
          state.glowFade = null;
          state.lastGlowMeta = null;
          glowFadeTimer = null;
          renderBottom();
        }, 1140);
      }
      if (state.glowFade) {
        const fadeElapsed = Math.max(0, nowPerf - state.glowFade.startedAt);
        if (fadeElapsed < 1120) {
          glowPhase = "fading";
          glowMode = state.glowFade.mode;
          glowRisk = state.glowFade.risk;
          glowFadeDelay = `-${(fadeElapsed / 1000).toFixed(3)}s`;
        } else {
          state.glowFade = null;
          state.lastGlowMeta = null;
        }
      }
    }

    const shellChildren = [];
    if (glowPhase !== "off") {
      // 与权限确认卡片共用完全一致的相位同步公式，点亮与黯淡淡出全程不断档
      const durMs = glowMode === "pending" ? 5600 : 3400;
      const orbitDelay = `-${((nowPerf % durMs) / 1000).toFixed(3)}s`;
      const haloOrbit = el("div", { class: "gb-bar-orbit" });
      haloOrbit.style.animationDelay = orbitDelay;
      const ringOrbit = el("div", { class: "gb-bar-orbit" });
      ringOrbit.style.animationDelay = orbitDelay;
      const haloWrap = el("div", { class: "gb-bar-halo", "aria-hidden": "true" }, [haloOrbit]);
      haloWrap.style.animationDelay = glowFadeDelay;
      const ringWrap = el("div", { class: "gb-bar-ring", "aria-hidden": "true" }, [ringOrbit]);
      ringWrap.style.animationDelay = glowFadeDelay;
      if (glowPhase === "fading") {
        barNode.style.animationDelay = glowFadeDelay;
      }
      shellChildren.push(haloWrap, ringWrap);
    }
    shellChildren.push(barNode);

    const shell = el(
      "div",
      {
        class: "gb-bar-shell",
        "data-calling": String(mcpSignal.active),
        "data-glow": glowPhase,
        "data-glow-paused": String(hasPoppedCard),
        "data-call-mode": glowMode,
        "data-risk": glowRisk,
      },
      shellChildren
    );

    const usageNode = usageQuota.renderUsagePopover(visualIsland ? "below" : "above");
    if (usageNode) {
      bottomRoot.replaceChildren(usageNode, shell);
    } else {
      bottomRoot.replaceChildren(shell);
    }
    if (!skipSync && islandMode && !shuttleState.active) {
      layoutShuttle.syncAnchors(false);
    }
  }

  function renderAll() {
    layoutShuttle.syncAnchors();
    renderTop();
    renderBottom();
  }

  let pathRevealToastEl = null;
  let pathRevealToastTimer = null;

  function canRevealPath() {
    const dash = state.dashboard;
    return Boolean(dash?.capabilities?.pathReveal) && typeof transport.revealPath === "function";
  }

  function clearPathRevealToast() {
    clearTimeout(pathRevealToastTimer);
    pathRevealToastTimer = null;
    pathRevealToastEl?.remove?.();
    pathRevealToastEl = null;
  }

  function showPathRevealToast(anchorEl, message, tone = "info") {
    clearPathRevealToast();
    if (!message || !document.body) return;
    const toast = document.createElement("div");
    toast.className = "gb-path-reveal-toast";
    toast.setAttribute("data-gb-path-toast", "1");
    toast.setAttribute("data-tone", tone);
    toast.setAttribute("role", "status");
    toast.textContent = message;
    const rect = anchorEl?.getBoundingClientRect?.();
    if (rect && rect.width > 0 && rect.height > 0) {
      const vw = window.innerWidth || 1280;
      const left = Math.max(12, Math.min(vw - 352, rect.left));
      const top = rect.top > 48 ? rect.top - 38 : rect.bottom + 8;
      toast.style.left = `${Math.round(left)}px`;
      toast.style.top = `${Math.round(top)}px`;
    } else {
      toast.style.right = "16px";
      toast.style.bottom = "16px";
    }
    document.body.append(toast);
    pathRevealToastEl = toast;
    pathRevealToastTimer = setTimeout(() => clearPathRevealToast(), tone === "error" ? 3200 : 1800);
  }

  function clearRevealablePathButtons() {
    clearPathRevealToast();
    for (const btn of document.querySelectorAll('[data-gb-path-reveal="1"]')) {
      const prev = btn.previousSibling;
      if (prev && prev.nodeType === 1) {
        prev._gbPathSig = null;
        prev._gbPathResolved = "";
      }
      btn.remove();
    }
  }

  function setRevealButtonVisual(btn, visual) {
    btn.setAttribute("data-state", visual);
    const iconName = visual === "ok" ? "check" : visual === "error" ? "alert" : "folder";
    btn.replaceChildren(svgIcon(iconName, 12));
  }

  function createPathRevealButton(targetPath) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "gb-path-reveal-btn";
    btn.setAttribute("data-gb-path-reveal", "1");
    btn.setAttribute("data-gb-path", targetPath);
    btn.setAttribute("data-state", "idle");
    btn.setAttribute("title", `在文件管理器中显示：${targetPath}`);
    btn.setAttribute("aria-label", `在文件管理器中显示 ${targetPath}`);
    btn.append(svgIcon("folder", 12));

    let resetTimer = null;
    btn.addEventListener("click", async (event) => {
      // 防御网页恶意脚本伪造点击：真实扩展环境下仅响应用户真实点击
      if (transport.mode === "extension" && event && event.isTrusted !== true) {
        return;
      }
      event?.preventDefault?.();
      event?.stopPropagation?.();
      if (btn.getAttribute("data-state") === "busy") return;
      if (!canRevealPath()) return;
      clearTimeout(resetTimer);
      btn.setAttribute("data-state", "busy");
      const currentPath = btn.getAttribute("data-gb-path") || targetPath;
      try {
        await transport.revealPath(currentPath, state.selectedProjectId || null);
        setRevealButtonVisual(btn, "ok");
        btn.setAttribute("title", `已在文件管理器中定位：${currentPath}`);
        resetTimer = setTimeout(() => {
          setRevealButtonVisual(btn, "idle");
          btn.setAttribute("title", `在文件管理器中显示：${currentPath}`);
        }, 1500);
      } catch (err) {
        const msg = err?.message || "无法在文件管理器中打开该路径。";
        setRevealButtonVisual(btn, "error");
        btn.setAttribute("title", msg);
        showPathRevealToast(btn, msg, "error");
        resetTimer = setTimeout(() => {
          setRevealButtonVisual(btn, "idle");
          btn.setAttribute("title", `在文件管理器中显示：${currentPath}`);
        }, 2800);
      }
    });
    return btn;
  }

  function scanRevealablePaths() {
    if (!canRevealPath()) {
      clearRevealablePathButtons();
      return;
    }
    const projects = state.dashboard?.projects ?? [];
    const hasWorkspace = projects.length > 0;
    const projectsSig = projects.map((p) => `${p?.id || ""}:${p?.path || ""}`).join("|");
    const codes = document.querySelectorAll("code");
    for (const codeEl of codes) {
      if (!codeEl || !codeEl.parentElement) continue;
      if (topHost.contains(codeEl) || bottomHost.contains(codeEl)) continue;
      const existingNext = codeEl.nextSibling;
      const hasBtn = Boolean(
        existingNext &&
        existingNext.nodeType === 1 &&
        existingNext.getAttribute?.("data-gb-path-reveal") === "1"
      );

      const rawText = codeEl.textContent || "";
      const scanSig = `${projectsSig}|${rawText.length}|${rawText.slice(0, 48)}`;
      if (codeEl._gbPathSig === scanSig && (codeEl._gbPathResolved ? hasBtn : !hasBtn)) {
        continue;
      }

      const insideModelReply = isCodeInModelReply(codeEl);
      const insideExcluded =
        !insideModelReply ||
        Boolean(
          codeEl.closest?.(
            'pre, a, button, textarea, input, [contenteditable="true"], [contenteditable=""], [data-gb-hijacked], remy-confirmation-card, remy-confirmation-card-v2, [data-preview-consent-card]'
          )
        );
      const resolvedPath = insideExcluded
        ? null
        : extractRevealableLocalPath(rawText, { projects, hasWorkspace });

      codeEl._gbPathSig = scanSig;
      codeEl._gbPathResolved = resolvedPath || "";

      if (!resolvedPath) {
        if (hasBtn) existingNext.remove();
        continue;
      }
      if (hasBtn) {
        if (existingNext.getAttribute("data-gb-path") !== resolvedPath) {
          existingNext.setAttribute("data-gb-path", resolvedPath);
          existingNext.setAttribute("title", `在文件管理器中显示：${resolvedPath}`);
          existingNext.setAttribute("aria-label", `在文件管理器中显示 ${resolvedPath}`);
        }
        continue;
      }
      const btn = createPathRevealButton(resolvedPath);
      codeEl.parentElement.insertBefore(btn, codeEl.nextSibling);
    }
  }

  function ensureRunningPoll() {
    const hasRunning = state.approvals.some((a) => a.status === "running");
    if (hasRunning && !pollTimer) {
      pollTimer = setInterval(async () => {
        await refreshAll(false, true);
        if (!state.approvals.some((a) => a.status === "running")) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
      }, 1200);
    } else if (!hasRunning && pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  async function refreshAll(resetDraft = false, silent = false) {
    if (state.loading && silent) return;
    state.loading = true;
    try {
      const dash = await transport.getDashboard();
      if (destroyed) return;
      state.dashboard = dash;
      state.transportError = null;
      state.consecutiveTransportErrors = 0;
      state.contextInvalidated = false;
      syncPolicySelection(resetDraft);
      if (!state.autoActivateAttempted && !state.activatingConnector) {
        layoutShuttle.syncAnchors(false);
      }

      const hasDashSummary =
        Object.prototype.hasOwnProperty.call(dash ?? {}, "lastToolCall") ||
        Array.isArray(dash?.activeCalls);
      const needApprovals =
        !silent ||
        (dash?.pendingCount ?? 0) > 0 ||
        state.approvals.some((a) => a.status === "pending" || a.status === "running");
      const lastCallFailed =
        dash?.lastToolCall && (dash.lastToolCall.status === "denied" || dash.lastToolCall.status === "failed");
      const needActivity = !silent || state.drawerTab === "records" || !hasDashSummary || Boolean(lastCallFailed);

      const [appRes, actRes] = await Promise.all([
        needApprovals ? transport.listApprovals().catch(() => ({ items: [] })) : Promise.resolve(null),
        needActivity ? transport.listActivity(null).catch(() => ({ items: [], nextCursor: null })) : Promise.resolve(null),
      ]);
      const prevPending = activeApprovals().length;
      if (appRes) {
        state.approvals = appRes.items ?? [];
      } else if ((dash?.pendingCount ?? 0) === 0) {
        state.approvals = [];
      }
      if (activeApprovals().length > prevPending) state.cardMinimized = false;

      if (hasDashSummary) {
        const lt = dash?.lastToolCall;
        if (!state.lastToolCallSeeded) {
          if (lt?.id) addBoundedSet(state.seenToolCallIds, lt.id, 400);
          state.lastToolCallSeeded = true;
        } else if (lt?.id && !state.seenToolCallIds.has(lt.id)) {
          addBoundedSet(state.seenToolCallIds, lt.id, 400);
          if (
            lt.action !== "policy.save" &&
            lt.action !== "policy_save" &&
            lt.action !== "bridge.pause" &&
            lt.action !== "bridge.resume"
          ) {
            const ageMs = lt.createdAt ? Date.now() - Date.parse(lt.createdAt) : 0;
            if (!Number.isFinite(ageMs) || ageMs < 20000) {
              const callRisk =
                lt.status === "denied" || lt.status === "failed" || isHighRiskItem(lt)
                  ? "high"
                  : "normal";
              mcpActivity.triggerRecentMcpGlow(lt.action, callRisk, 16000);
            }
          }
        }
      }

      if (actRes) {
        const freshActs = actRes.items ?? [];
        if (!state.activitySeeded) {
          for (const x of freshActs) addBoundedSet(state.seenActivityIds, x.id, 400);
          state.activitySeeded = true;
        } else {
          let newestFresh = null;
          for (const x of freshActs) {
            if (!state.seenActivityIds.has(x.id)) {
              addBoundedSet(state.seenActivityIds, x.id, 400);
              if (!newestFresh) newestFresh = x;
            }
          }
          // 若后端尚未提供 lastToolCall，则用 activity 增量兜底点亮光晕
          if (
            !hasDashSummary &&
            newestFresh &&
            newestFresh.action !== "policy.save" &&
            newestFresh.action !== "policy_save" &&
            newestFresh.action !== "bridge.pause" &&
            newestFresh.action !== "bridge.resume"
          ) {
            const ageMs = newestFresh.createdAt ? Date.now() - Date.parse(newestFresh.createdAt) : 0;
            if (!Number.isFinite(ageMs) || ageMs < 20000) {
              const callRisk =
                newestFresh.status === "denied" || newestFresh.status === "failed" || isHighRiskItem(newestFresh)
                  ? "high"
                  : "normal";
              mcpActivity.triggerRecentMcpGlow(newestFresh.action, callRisk, 16000);
            }
          }
        }
        if (silent && state.activities.length > freshActs.length && state.drawerTab === "records") {
          const seen = new Set(freshActs.map((x) => x.id));
          state.activities = [...freshActs, ...state.activities.filter((x) => !seen.has(x.id))];
        } else {
          state.activities = freshActs;
          state.activityNextCursor = actRes.nextCursor ?? null;
        }
      }
      if (destroyed) return;
      state.consecutiveTransportErrors = 0;
      state.contextInvalidated = false;
      syncPolicySelection(resetDraft);
      ensureRunningPoll();
    } catch (error) {
      if (destroyed) return;
      const errMsg = String(error?.message || "");
      if (/context invalidated|extension context/i.test(errMsg)) {
        state.contextInvalidated = true;
        state.transportError = "扩展已更新或重载，请按 F5 刷新当前页面。";
        state.dashboard = null;
        state.approvals = [];
        state.activities = [];
        state.activityNextCursor = null;
      } else {
        state.consecutiveTransportErrors += 1;
        // 已有正常连接时，前 2 次偶发通信失败静默重试，不立刻闪红「未连接」
        if (state.dashboard && state.consecutiveTransportErrors < 3) {
          setTimeout(() => {
            if (!destroyed) refreshAll(true);
          }, 900);
        } else {
          state.transportError = errMsg || "未连接到本机服务";
          state.dashboard = null;
          state.approvals = [];
          state.activities = [];
          state.activityNextCursor = null;
        }
      }
    } finally {
      state.loading = false;
      if (destroyed) return;
      pruneHandledFingerprints();
      const projsSig = (state.dashboard?.projects ?? []).map((p) => `${p.id}:${p.isDefault ? 1 : 0}`).join("|");
      const projectsChanged = projsSig !== lastProjectsSig;
      lastProjectsSig = projsSig;
      const showOwnActiveCalls =
        state.drawerTab === "records" ||
        activeApprovals().length > 0 ||
        (transport.mode === "extension" ? mcpActivity.isGeminiGenerating() : true) ||
        mcpActivity.isCurrentSessionResidualWindow();
      const nextSig = JSON.stringify({
        err: state.transportError,
        ctxInv: state.contextInvalidated,
        paused: Boolean(state.dashboard?.paused),
        st: state.dashboard?.service?.state,
        enf: state.dashboard?.enforcement,
        proj: state.selectedProjectId,
        projs: projsSig,
        wsAdd: Boolean(state.dashboard?.capabilities?.workspaceAdd),
        pathReveal: Boolean(state.dashboard?.capabilities?.pathReveal),
        rev: state.policyRevision,
        conns: state.dashboard?.connections?.length ?? 0,
        activeCalls: showOwnActiveCalls
          ? (state.dashboard?.activeCalls ?? []).map((c) => c?.id || c?.action || c?.tool)
          : [],
        lastTool:
          state.drawerTab === "records" && state.dashboard?.lastToolCall
            ? `${state.dashboard.lastToolCall.id}:${state.dashboard.lastToolCall.status}`
            : null,
        apps: state.approvals.map((a) => `${a.id}:${a.status}`),
        acts: state.drawerTab === "records" ? state.activities.slice(0, 8).map((a) => `${a.id}:${a.status}`) : [],
      });
      if (!silent || nextSig !== lastSilentSig) {
        lastSilentSig = nextSig;
        if (silent && state.workspaceAddForm) {
          renderBottom();
        } else {
          renderAll();
        }
      }
      if (!silent || projectsChanged) {
        scanRevealablePaths();
      }
    }
  }

  // 捕获阶段监听发送意图（防止页面自身逻辑 stopPropagation 导致漏捕首页取消状态的延续，并在发送前按会话注入绑定项目标记）
  let replayingSendClick = false;
  let autoSendTimer = null;

  const isSendButtonEl = (btn) => {
    if (!btn) return false;
    if (btn.disabled || btn.getAttribute("aria-disabled") === "true") return false;
    if (btn.matches('[aria-label*="Stop" i], [aria-label*="停止"], .stop')) return false;
    return (
      btn.matches('[aria-label*="Send" i], [aria-label*="发送"], [data-test-id*="send" i], .send-button') ||
      Boolean(btn.closest(".send-button-container"))
    );
  };

  const findSendButton = (pill) => {
    if (!pill) return null;
    for (const b of pill.querySelectorAll("button")) {
      if (isSendButtonEl(b)) return b;
    }
    return null;
  };

  let lastHandledSendEvent = null;

  const prepareSendIntent = (editor = null, sourceEvent = null, options = {}) => {
    if (sourceEvent && lastHandledSendEvent === sourceEvent) {
      return { injected: false, blockedByMismatch: false };
    }
    if (sourceEvent) {
      lastHandledSendEvent = sourceEvent;
    }
    const curPathNow = location.pathname || "/";
    const isHome = isHomeUrlPath(curPathNow);
    if (editor) {
      // 发送瞬间先同步草稿芯片状态（绕开 MutationObserver 260ms 防抖延迟），
      // 防止用户在发送前刚删除或粘贴覆盖芯片时被误判为仍处于激活状态。
      syncConnectorActiveState(true);
    }
    const targetName = effectiveConnectorName();
    const hasMention = Boolean(editor && targetName && hasConnectorMentionInEditor(editor, targetName));
    const curDeactivated = isHome ? state.userDeactivatedHome : chatBinding.isChatPathDeactivated(curPathNow);

    if (
      !options?.skipMismatchCheck &&
      editor &&
      !curDeactivated &&
      (hasMention || isConnectorActiveNow()) &&
      state.dashboard?.projects?.length > 1
    ) {
      const currentPid =
        state.selectedProjectId ||
        (isHome ? chatBinding.getHomeProjectId() : chatBinding.getBoundProjectForPath(curPathNow)) ||
        (state.dashboard.projects.find((p) => p.isDefault) ?? state.dashboard.projects[0])?.id ||
        "";
      const mismatch = chatBinding.detectProjectMismatch?.(
        getEditorPlainText(editor),
        currentPid,
        state.dashboard.projects,
        targetName
      );
      if (mismatch && mismatch.matchedProjects?.length > 0) {
        state.projectMismatchPrompt = {
          currentProjectId: currentPid,
          matchedProjectIds: mismatch.matchedProjects.map((p) => p.id),
          reason: mismatch.reason,
          matchedTokens: mismatch.matchedTokens,
          editor,
          pill: options?.pill || null,
        };
        mcpActivity.appendWebTrace("project_mismatch_guard", {
          current: currentPid,
          matched: mismatch.matchedProjects.map((p) => p.id),
          reason: mismatch.reason,
        });
        renderAll();
        return { injected: false, blockedByMismatch: true };
      }
    }

    state.projectMismatchPrompt = null;
    let deactivatedNew = false;
    if (!hasMention) {
      if (isHome) {
        // 新会话首条消息未挂载工具时即发出的，视为明确不使用 Gemini Bridge，后续跳入 /app/<id> 后不自动补挂。
        state.userDeactivatedHome = true;
        state.pendingHomeActivatedAt = 0;
        state.pendingHomeSendAt = 0;
        state.pendingHomeDeactivatedTransferAt = Date.now();
        deactivatedNew = true;
      } else if (
        !chatBinding.isChatPathDeactivated(curPathNow) &&
        !chatBinding.hasBridgeEvidenceForChat(curPathNow, document)
      ) {
        chatBinding.markChatPathDeactivated(curPathNow);
        deactivatedNew = true;
      }
    } else if (isHome) {
      state.userDeactivatedHome = false;
      state.pendingHomeDeactivatedTransferAt = 0;
      state.pendingHomeSendAt = Date.now();
      state.recentHomeRedirectPath = "";
      state.recentHomeRedirectAt = 0;
    }
    let injected = false;
    if (editor) {
      injected = Boolean(chatBinding.maybeInjectProjectTagBeforeSend(editor));
    }
    state.pendingNextTurnActivate = true;
    state.turnSendAt = Date.now();
    mcpActivity.appendWebTrace("send_intent", {
      hasMention,
      isHome,
      injected,
      deactivatedNew,
    });
    return { injected, blockedByMismatch: false };
  };

  const markSendIntent = (editor = null, sourceEvent = null, options = {}) => {
    return prepareSendIntent(editor, sourceEvent, options).injected;
  };

  function replaySendAfterMismatch(savedPill = null, savedEditor = null) {
    const curPill =
      (savedPill && savedPill.isConnected ? savedPill : null) ||
      layoutShuttle.getCachedFound()?.pill ||
      findComposerPill(document)?.pill ||
      null;
    const curEditor =
      (savedEditor && savedEditor.isConnected ? savedEditor : null) ||
      findComposerEditor(document, curPill);
    if (!curEditor) {
      renderAll();
      return;
    }
    prepareSendIntent(curEditor, null, { skipMismatchCheck: true, pill: curPill });
    renderAll();
    clearTimeout(autoSendTimer);
    autoSendTimer = setTimeout(() => {
      autoSendTimer = null;
      if (destroyed) return;
      const latestPill = layoutShuttle.getCachedFound()?.pill || curPill || findComposerPill(document)?.pill || null;
      const latestEditor = findComposerEditor(document, latestPill) || curEditor;
      if (!latestEditor || isEditorEmptyForAutoActivate(latestEditor)) return;
      const targetBtn = findSendButton(latestPill);
      if (!targetBtn) {
        showToast("已确认项目，请按回车或点击发送", "ok");
        return;
      }
      replayingSendClick = true;
      try {
        targetBtn.click();
      } finally {
        replayingSendClick = false;
      }
    }, 24);
  }

  function confirmProjectMismatchSwitch(targetProjectId) {
    const dash = state.dashboard;
    if (!dash || !Array.isArray(dash.projects) || !dash.projects.some((p) => p.id === targetProjectId)) {
      state.projectMismatchPrompt = null;
      renderAll();
      return;
    }
    const prompt = state.projectMismatchPrompt;
    const curPathNow = location.pathname || "/";
    state.selectedProjectId = targetProjectId;
    chatBinding.setHomeProjectId(targetProjectId);
    if (!isHomeUrlPath(curPathNow)) {
      chatBinding.bindProjectToChatPath(curPathNow, targetProjectId, { resetInjected: true });
    }
    syncPolicySelection(true);
    state.projectMismatchPrompt = null;
    replaySendAfterMismatch(prompt?.pill || null, prompt?.editor || null);
  }

  function confirmProjectMismatchKeepCurrent() {
    const prompt = state.projectMismatchPrompt;
    state.projectMismatchPrompt = null;
    replaySendAfterMismatch(prompt?.pill || null, prompt?.editor || null);
  }

  const onCaptureKeyDown = (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const path = event.composedPath?.() ?? [event.target];
      const pill = layoutShuttle.getCachedFound()?.pill || findComposerPill(document)?.pill || null;
      const editor = findComposerEditor(document, pill);
      if (editor && path.some((n) => n === editor || (editor.contains && n instanceof Node && editor.contains(n)))) {
        const overlayMenuOpen = Boolean(
          document.querySelector(
            ".cdk-overlay-container [role='menu'], .cdk-overlay-container [role='listbox'], .cdk-overlay-container mat-option"
          )
        );
        const hasEnabledSend = Boolean(findSendButton(pill));
        if (!overlayMenuOpen && (!isEditorEmptyForAutoActivate(editor) || hasEnabledSend)) {
          const res = prepareSendIntent(editor, event, { pill, trigger: "keydown" });
          if (res.blockedByMismatch) {
            event.preventDefault();
            event.stopImmediatePropagation();
            return;
          }
        }
      }
    }
  };
  const onCaptureClick = (event) => {
    if (replayingSendClick) return;
    if (event.button !== 0) return;
    const target = event.target;
    const clickedBtn = !replayingSendClick && target instanceof Element ? target.closest("button") : null;
    const pill = clickedBtn ? layoutShuttle.getCachedFound()?.pill || findComposerPill(document)?.pill || null : null;
    if (!clickedBtn || !pill?.contains(clickedBtn) || !isSendButtonEl(clickedBtn)) return;
    const editor = findComposerEditor(document, pill);
    if (!editor) return;
    const res = prepareSendIntent(editor, event, { pill, trigger: "click" });
    if (res.blockedByMismatch) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (!res.injected) return;
    // 补齐项目标记会增高输入框，若在 pointerdown 注入会导致发送按钮移位丢失点击；
    // 改为在 click 捕获阶段注入后短暂等待编辑器同步，再自动补发一次 click，实现单击即发。
    event.preventDefault();
    event.stopImmediatePropagation();
    clearTimeout(autoSendTimer);
    autoSendTimer = setTimeout(() => {
      autoSendTimer = null;
      if (destroyed) return;
      const curPill = layoutShuttle.getCachedFound()?.pill || pill;
      const curEditor = findComposerEditor(document, curPill);
      if (!curEditor || isEditorEmptyForAutoActivate(curEditor)) return;
      const targetBtn =
        clickedBtn.isConnected && isSendButtonEl(clickedBtn)
          ? clickedBtn
          : findSendButton(curPill);
      if (!targetBtn) return;
      replayingSendClick = true;
      try {
        targetBtn.click();
      } finally {
        replayingSendClick = false;
      }
    }, 24);
  };
  document.addEventListener("keydown", onCaptureKeyDown, true);
  document.addEventListener("click", onCaptureClick, true);

  const onKeyDown = (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const path = event.composedPath?.() ?? [event.target];
      const editor = findComposerEditor(document, layoutShuttle.getCachedFound()?.pill || null);
      if (editor && path.some((n) => n === editor || (editor.contains && n instanceof Node && editor.contains(n)))) {
        const overlayMenuOpen = Boolean(
          document.querySelector(
            ".cdk-overlay-container [role='menu'], .cdk-overlay-container [role='listbox'], .cdk-overlay-container mat-option"
          )
        );
        if (!overlayMenuOpen && !isEditorEmptyForAutoActivate(editor)) {
          markSendIntent(editor, event);
        }
      }
      // 发送首条消息启动会话时，跟随输入框下滑动画贴身过渡
      layoutShuttle.scheduleTrack(620, true);
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const path = event.composedPath?.() ?? [event.target];
    if (path.some(isEditableElement)) return;
    if (event.key === "Escape") {
      if (state.allowMenuItemId) {
        state.allowMenuItemId = null;
        renderTop();
      } else if (state.quickProjMenuOpen) {
        state.quickProjMenuOpen = false;
        renderAll();
      } else if (state.usageMenuOpen) {
        state.usageMenuOpen = false;
        renderAll();
      } else if (state.projectMenuOpen) {
        state.projectMenuOpen = false;
        renderTop();
      } else if (state.workspaceAddForm) {
        if (!state.workspaceAddForm.submitting) {
          state.workspaceAddForm = null;
          renderAll();
        }
      } else if (state.riskConfirm) {
        state.riskConfirm = null;
        renderTop();
      } else if (state.connectorPicker) {
        state.connectorPicker = null;
        renderAll();
      } else if (state.projectMismatchPrompt) {
        state.projectMismatchPrompt = null;
        renderAll();
      } else if (state.drawerTab) {
        closeDrawerWithSmoothIsland();
      } else if (state.islandExpanded) {
        clearTimeout(islandHoverTimer);
        setIslandExpanded(false);
      }
    }
  };
  document.addEventListener("keydown", onKeyDown);

  const onResize = () => layoutShuttle.scheduleTrack(200, true);
  const onPopState = () => layoutShuttle.scheduleTrack(640, true);
  const onPageShow = () => layoutShuttle.scheduleTrack(640, true);
  const onPageHide = () => {
    const shuttleState = layoutShuttle.getShuttleState();
    const rect = shuttleState.active
      ? { left: shuttleState.cx - shuttleState.w / 2, top: shuttleState.y, width: shuttleState.w }
      : layoutShuttle.getLastStableRect() || layoutShuttle.snapshotBottomRect();
    layoutShuttle.persistDockState(rect, layoutShuttle.getLastIsHomeMode(), true);
  };
  const onTransitionEnd = () => layoutShuttle.syncAnchors(false);
  const onPageClick = (event) => {
    const target = event.target;
    if (
      target === topHost ||
      target === bottomHost ||
      topHost.contains(target) ||
      bottomHost.contains(target)
    ) {
      return;
    }
    // 提前刷新停泊坐标接力（防止点击 <a> 发起新对话触发跨文档重载时丢掉起飞位置）
    onPageHide();
    const clickedBtn = !replayingSendClick && target instanceof Element ? target.closest("button") : null;
    const pill = clickedBtn ? layoutShuttle.getCachedFound()?.pill || findComposerPill(document)?.pill || null : null;
    if (
      clickedBtn &&
      pill?.contains(clickedBtn) &&
      isSendButtonEl(clickedBtn)
    ) {
      const editor = findComposerEditor(document, pill);
      if (editor) {
        markSendIntent(editor, event);
      }
    }
    if (state.allowMenuItemId || state.projectMenuOpen || state.quickProjMenuOpen || state.usageMenuOpen) {
      state.allowMenuItemId = null;
      state.projectMenuOpen = false;
      state.quickProjMenuOpen = false;
      state.usageMenuOpen = false;
      renderAll();
    }
    if (state.islandExpanded && !state.drawerTab) {
      clearTimeout(islandHoverTimer);
      setIslandExpanded(false);
    }
    if (
      clickedBtn ||
      (target instanceof Element && target.closest("a, button, [role='button'], [role='menuitem'], [role='listitem']"))
    ) {
      layoutShuttle.scheduleTrack(620, true);
    }
  };
  window.addEventListener("resize", onResize, { passive: true });
  window.addEventListener("popstate", onPopState);
  window.addEventListener("pageshow", onPageShow);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("beforeunload", onPageHide);
  document.addEventListener("transitionend", onTransitionEnd, true);
  document.addEventListener("click", onPageClick, true);

  const onCurrentEntryChange = () => {
    if (!destroyed) layoutShuttle.scheduleTrack(620, true);
  };
  try {
    globalThis.navigation?.addEventListener?.("currententrychange", onCurrentEntryChange);
  } catch {}

  routeWatchTimer = setInterval(() => {
    if (destroyed) return;
    if ((location.pathname || "/") !== layoutShuttle.getLastPathname()) {
      layoutShuttle.scheduleTrack(620, true);
    }
    modelLock.onRouteOrDomTick();
  }, 220);

  let mutateTimer = null;
  const observer = new MutationObserver((records) => {
    let external = false;
    let instantConsent = false;
    for (const rec of records) {
      const t = rec.target;
      if (!t) continue;
      if (t === topHost || t === bottomHost || topHost.contains(t) || bottomHost.contains(t)) continue;
      if (
        t instanceof Element &&
        (t.hasAttribute("data-gb-bridge-mode-btn") ||
          t.hasAttribute("data-gb-path-reveal") ||
          t.hasAttribute("data-gb-path-toast"))
      ) {
        continue;
      }
      const addedNodes = [...rec.addedNodes];
      if (
        addedNodes.length > 0 &&
        addedNodes.every(
          (n) =>
            n instanceof Element &&
            (n.hasAttribute("data-gb-path-reveal") || n.hasAttribute("data-gb-path-toast"))
        )
      ) {
        continue;
      }
      external = true;
      for (const added of rec.addedNodes) {
        if (!(added instanceof Element)) continue;
        if (
          added.matches?.("remy-confirmation-card-v2, remy-confirmation-card, [data-preview-consent-card]") ||
          added.querySelector?.("remy-confirmation-card-v2, remy-confirmation-card, [data-preview-consent-card]")
        ) {
          instantConsent = true;
        }
      }
    }
    if (!external) return;
    // 路由切换（新对话 <-> 旧对话）0ms 立即启动穿梭跟踪，不被流式打字防抖推迟
    if ((location.pathname || "/") !== layoutShuttle.getLastPathname()) {
      layoutShuttle.scheduleTrack(560, true);
    }
    // 发现网页确认卡刚挂载时 0ms 同步隐藏接管，彻底消除首帧闪烁
    if (instantConsent) {
      webConsent.scanWebConsent();
    }
    clearTimeout(mutateTimer);
    // 流式输出文字等高频 DOM 变化时仅做防抖单次轻量检查，不再每帧触发 rAF 扫描或强清位置缓存
    mutateTimer = setTimeout(() => {
      layoutShuttle.syncAnchors(false);
      webConsent.scanWebConsent();
      scanRevealablePaths();
      mcpActivity.scanDomMcpActivity();
      syncConnectorActiveState(true);
    }, 260);
  });
  observer.observe(document.body, { childList: true, subtree: true });

  countdownTimer = setInterval(() => {
    for (const node of topShadow.querySelectorAll("[data-countdown-for]")) {
      const exp = node.getAttribute("data-expires-at");
      if (exp) node.textContent = formatRemaining(exp);
    }
  }, 1000);

  if (transport.mode === "extension" && enableLivePoll !== false) {
    const scheduleLivePoll = () => {
      if (destroyed) return;
      const busy =
        mcpActivity.scanDomMcpActivity() ||
        mcpActivity.isCurrentSessionResidualWindow() ||
        state.approvals.some((a) => a.status === "running");
      const hasBgCalls = (state.dashboard?.activeCalls?.length ?? 0) > 0;
      const delay = busy ? 850 : hasBgCalls ? 1800 : 3000;
      liveTimer = setTimeout(async () => {
        if (destroyed) return;
        if (!document.hidden && !state.loading && state.decidingIds.size === 0 && state.policySaveState !== "saving") {
          await refreshAll(false, true);
        }
        scheduleLivePoll();
      }, delay);
    };
    scheduleLivePoll();
  }

  renderBottom();
  layoutShuttle.syncAnchors();
  layoutShuttle.scheduleTrack(600);
  refreshAll(true, false);
  webConsent.scanWebConsent();

  return {
    refresh: (reset = false) => refreshAll(reset, false),
    setTheme,
    openDrawer: (tab) => {
      state.drawerTab = tab;
      state.moreSettingsOpen = false;
      state.riskConfirm = null;
      renderAll();
    },
    rescanConsent: () => webConsent.scanWebConsent(),
    rescanPaths: () => scanRevealablePaths(),
    activateConnector: (overrideName = "") => triggerActivateConnector(overrideName),
    deactivateConnector: () => triggerDeactivateConnector(),
    destroy: () => {
      destroyed = true;
      unsubSkipStorage?.();
      unsubConnectorStorage?.();
      try {
        globalThis.navigation?.removeEventListener?.("currententrychange", onCurrentEntryChange);
      } catch {}
      bottomRoot.removeEventListener("mouseenter", onIslandMouseEnter);
      bottomRoot.removeEventListener("mouseleave", onIslandMouseLeave);
      document.removeEventListener("keydown", onCaptureKeyDown, true);
      document.removeEventListener("click", onCaptureClick, true);
      clearTimeout(autoSendTimer);
      clearTimeout(mutateTimer);
      clearTimeout(toastTimer);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("beforeunload", onPageHide);
      document.removeEventListener("transitionend", onTransitionEnd, true);
      document.removeEventListener("click", onPageClick, true);
      observer.disconnect();
      webConsent.destroy?.();
      mcpActivity.destroy?.();
      uiPanels.destroy?.();
      modelLock.destroy?.();
      if (globalThis.__gbModelProbeHandler) {
        delete globalThis.__gbModelProbeHandler;
      }
      if (globalThis.__gbDomSnapshotHandler) {
        delete globalThis.__gbDomSnapshotHandler;
      }
      layoutShuttle.destroy?.();
      usageQuota.destroy?.();
      chatBinding.destroy?.();
      for (const elNode of document.querySelectorAll("[data-gb-hijacked]")) {
        elNode.removeAttribute("data-gb-hijacked");
      }
      clearRevealablePathButtons();
      document.documentElement?.removeAttribute?.("data-gb-activating-mention");
      hijackStyle?.remove();
      clearInterval(pollTimer);
      clearInterval(routeWatchTimer);
      clearTimeout(liveTimer);
      clearTimeout(glowFadeTimer);
      clearTimeout(islandHoverTimer);
      clearInterval(countdownTimer);
      topHost.remove();
      bottomHost.remove();
    },
  };
}
