// Gemini Bridge 页内嵌入式控制台（装配入口 · Shadow DOM 隔离）
// 职责：管理顶层兼容 state、子控制器与 featureRegistry 装配、轮询刷新与统一生命周期销毁。

import { DIRECT_CARD_SELECTOR } from "./consent_detector.js";
import { el, formatRemaining, isHighRiskItem } from "./renderers.js";
import { HIJACK_GLOBAL_CSS, OVERLAY_CSS } from "./overlay/styles.js";
import {
  extractRevealableLocalPath,
  findComposerPill,
  isBridgeConsentCard,
  isCodeInModelReply,
  isHomeUrlPath,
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
import { createFileCardsController, parseFileCardsBlock } from "./overlay/file_cards.js";
import { collectGeminiDomSnapshot } from "./overlay/dom_snapshot.js";
import { createActivationFsm } from "./overlay/activation_fsm.js";
import { createIslandBarController } from "./overlay/island_bar.js";
import { createComposerEventsController } from "./overlay/composer_events.js";
import { createPathRevealController } from "./overlay/path_reveal_ui.js";
import { createConnectorActionsController } from "./overlay/connector_actions.js";
import { createBridgeActionsController } from "./overlay/bridge_actions.js";
import { createFeatureRegistry } from "./overlay/features/registry.js";
import { createContextMeterFeature } from "./overlay/features/context_meter.js";
import { createAutomationGuard } from "./overlay/automation_guard.js";
import { createEditorAdapter } from "./overlay/editor_adapter.js";
import { createComposerLock } from "./overlay/composer_lock.js";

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
  parseFileCardsBlock,
};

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

export function mountGeminiBridgeOverlay({
  transport,
  theme = "dark",
  shadowMode = "closed",
  enableLivePoll = true,
  fileCardStableMs,
  now,
}) {
  const defaultConnectorName =
    normalizeConnectorName(transport.defaultConnectorName || "Gemini Bridge") || "Gemini Bridge";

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
    allowChoiceById: new Map(),
    allowMenuItemId: null,

    drawerTab: null,
    moreSettingsOpen: false,
    projectMenuOpen: false,
    quickProjMenuOpen: false,
    hiddenProjectsExpanded: false,
    usageMenuOpen: false,
    usageLoading: false,
    usageError: null,
    usageData: loadCachedUsage(),
    autoActivateAttempted: false,
    probingModel: false,
    modelLockPending: false,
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
    islandExpanded: true,

    riskConfirm: null,
    projectMismatchPrompt: null,
    workspaceAddForm: null,

    selectedConnectionId: "",
    selectedProjectId: "",
    homeProjectId: "",
    chatProjects: {},
    chatProjectInjected: {},
    sessionTickets: {},
    sessionTicketInjected: {},
    pendingHomeSessionTicket: null,
    pendingHomeSessionToken: "",
    pendingHomeSessionTransferAt: 0,
    pendingBindInflight: {},
    settingSessionMode: false,
    noteDraftText: "",
    noteDraftMode: "note",
    noteDraftScope: "",
    submittingNote: false,
    cancellingNoteIds: new Set(),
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

    skipWebConsent: false,
    connectorName: "",
    connectorNameDraft: defaultConnectorName,
    activatingConnector: false,
    lastEditorInputAt: 0,
    isEditorComposing: false,
    lastUiMenuClickAt: 0,
    connectorDraftActive: false,
    activatedChatPaths: new Set(),
    pendingHomeActivatedAt: 0,
    pendingHomeSendAt: 0,
    recentHomeRedirectPath: "",
    recentHomeRedirectAt: 0,
    connectorPicker: null,
    detectedConsentCards: [],
    handledCardEls: new WeakSet(),
    revealedCardEls: new WeakSet(),
    handledFingerprints: new Map(),

    activitySeeded: false,
    seenActivityIds: new Set(),
    lastToolCallSeeded: false,
    seenToolCallIds: new Set(),
    recentMcpCall: null,
    recentStopResidual: null,
    domMcpCalling: false,
    togglingPause: false,
    consecutiveTransportErrors: 0,
    contextInvalidated: false,
    glowActiveSince: 0,
    lastGlowMeta: null,
    glowFade: null,
    toast: null,
  };

  let toastTimer = null;
  let pollTimer = null;
  let liveTimer = null;
  let countdownTimer = null;
  let routeWatchTimer = null;
  let mutateTimer = null;
  let lastSilentSig = "";
  let lastProjectsSig = "";
  let lastFileCardsCap = false;
  let destroyed = false;

  let unsubSkipStorage = null;
  if (typeof transport.getSkipWebConsent === "function") {
    Promise.resolve(transport.getSkipWebConsent())
      .then((enabled) => {
        if (destroyed) return;
        const nextVal = Boolean(enabled);
        if (nextVal !== state.skipWebConsent) {
          state.skipWebConsent = nextVal;
          if (nextVal) state.handledFingerprints.clear();
          islandBar.renderTop();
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
      islandBar.renderTop();
      islandBar.renderBottom();
      webConsent.scanWebConsent();
    });
  }

  let hijackStyle = document.getElementById("gemini-bridge-hijack-style");
  if (!hijackStyle) {
    hijackStyle = document.createElement("style");
    hijackStyle.id = "gemini-bridge-hijack-style";
    hijackStyle.textContent = HIJACK_GLOBAL_CSS;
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

  function showToast(text, tone = "info") {
    state.toast = { text, tone };
    islandBar.renderTop();
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      state.toast = null;
      islandBar.renderTop();
    }, 3000);
  }

  function setTheme(nextTheme) {
    state.theme = nextTheme;
    topRoot.setAttribute("data-theme", nextTheme);
    bottomRoot.setAttribute("data-theme", nextTheme);
    fileCards.syncTheme?.(nextTheme);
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

  function activeApprovals() {
    return state.approvals.filter((a) => a.status === "pending" || a.status === "running");
  }

  function pruneHandledFingerprints(nowTs = Date.now(), maxAgeMs = 60_000, maxSize = 200) {
    for (const [fp, ts] of state.handledFingerprints.entries()) {
      if (nowTs - ts > maxAgeMs) state.handledFingerprints.delete(fp);
    }
    while (state.handledFingerprints.size > maxSize) {
      const oldest = state.handledFingerprints.keys().next().value;
      if (oldest === undefined) break;
      state.handledFingerprints.delete(oldest);
    }
  }

  function closeDrawerWithSmoothIsland() {
    state.drawerTab = null;
    state.moreSettingsOpen = false;
    state.projectMenuOpen = false;
    state.riskConfirm = null;
    state.workspaceAddForm = null;
    state.connectorPicker = null;
    const shouldSmoothCollapse = Boolean(
      layoutShuttle.getLastIsHomeMode() &&
        !islandBar.isHovered() &&
        !state.islandExpanded &&
        !layoutShuttle.getCachedFound()?.explicit &&
        !layoutShuttle.getShuttleState().active
    );
    if (shouldSmoothCollapse) {
      state.islandExpanded = true;
      renderAll();
      requestAnimationFrame(() => {
        if (!destroyed && !islandBar.isHovered() && !state.drawerTab && !state.connectorPicker) {
          islandBar.setIslandExpanded(false);
        }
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
    const visibleProjects = dash.projects.filter((p) => !chatBinding.isProjectHidden?.(p.id));
    const fallbackPool = visibleProjects.length > 0 ? visibleProjects : dash.projects;
    const fallbackProject = fallbackPool.find((p) => p.isDefault) ?? fallbackPool[0];
    const boundPid = chatBinding.getBoundProjectForPath(curPath);
    if (boundPid && validIds.has(boundPid)) {
      state.selectedProjectId = boundPid;
    } else if (isHomeUrlPath(curPath)) {
      const homePid = chatBinding.getHomeProjectId();
      state.selectedProjectId =
        homePid && validIds.has(homePid)
          ? homePid
          : fallbackProject.id;
    } else {
      const domBound = chatBinding.detectBoundProjectFromDom?.(document, validIds);
      if (domBound && validIds.has(domBound)) {
        chatBinding.bindProjectToChatPath(curPath, domBound);
        state.selectedProjectId = domBound;
      } else {
        const homePid = chatBinding.getHomeProjectId();
        state.selectedProjectId =
          homePid && validIds.has(homePid)
            ? homePid
            : fallbackProject.id;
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

  function renderAll() {
    layoutShuttle.syncAnchors();
    islandBar.renderTop();
    islandBar.renderBottom();
  }

  const featureRegistry = createFeatureRegistry({
    doc: document,
    transport,
    getStateSnapshot: () => ({
      theme: state.theme,
      selectedProjectId: state.selectedProjectId,
      selectedConnectionId: state.selectedConnectionId,
      drawerTab: state.drawerTab,
      connectorDraftActive: Boolean(state.connectorDraftActive),
      modelLockPending: Boolean(state.modelLockPending),
      autoActivateAttempted: Boolean(state.autoActivateAttempted),
      activeApprovalsCount: activeApprovals().length,
      isHome: isHomeUrlPath(location.pathname || "/"),
      path: location.pathname || "/",
      usageMenuOpen: Boolean(state.usageMenuOpen && !state.drawerTab),
      dashboard: state.dashboard ? { paused: Boolean(state.dashboard.paused), capabilities: state.dashboard.capabilities || {} } : null,
    }),
    getActivityWindowState: () => ({
      generating: transport.mode === "extension" ? mcpActivity.isGeminiGenerating() : true,
      residual: mcpActivity.isCurrentSessionResidualWindow(),
    }),
    toggleUsagePopover: ({ fetchUsage = false } = {}) => {
      if (state.drawerTab) state.drawerTab = null;
      state.quickProjMenuOpen = false;
      state.usageMenuOpen = !state.usageMenuOpen;
      if (state.usageMenuOpen) {
        featureRegistry.emit("onUsagePopoverOpen", { source: "context_pill" });
      }
      if (state.usageMenuOpen && fetchUsage && !state.usageData) {
        usageQuota.refreshUsageQuota();
      } else {
        renderAll();
      }
    },
    onRenderRequest: () => renderAll(),
    onRenderBottomRequest: () => islandBar.renderBottom(),
    showToast,
    getCurrentRoute: () => location.pathname || "/",
  });

  const onPageHide = () => {
    const shuttleState = layoutShuttle.getShuttleState();
    const rect = shuttleState.active
      ? { left: shuttleState.cx - shuttleState.w / 2, top: shuttleState.y, width: shuttleState.w }
      : layoutShuttle.getLastStableRect() || layoutShuttle.snapshotBottomRect();
    layoutShuttle.persistDockState(rect, layoutShuttle.getLastIsHomeMode(), true);
  };

  const automationGuard = createAutomationGuard({ now });
  const editorAdapter = createEditorAdapter({
    doc: document,
    getPillEl: () => ctx.layout?.getCachedFound?.()?.pill || findComposerPill(document)?.pill || null,
  });
  const composerLock = createComposerLock({
    now,
    onTrace: (ev, detail) => ctx.appendWebTrace?.(ev, detail),
  });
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
    fileCardStableMs,
    now,
    featureRegistry,
    automationGuard,
    editorAdapter,
    composerLock,

    mcpActivity: null,
    chat: null,
    usage: null,
    layout: null,
    ui: null,
    webConsent: null,
    fileCards: null,
    activationFsm: null,

    clearIslandHoverTimer: () => islandBar.clearHoverTimer(),
    setIslandExpanded: (v) => islandBar.setIslandExpanded(v),
    applyIslandCompactInPlace: (c) => islandBar.applyIslandCompactInPlace(c),
    renderTop: () => islandBar.renderTop(),
    renderBottom: (s) => islandBar.renderBottom(s),
    renderAll,
    showToast,
    showPathRevealToast: (a, m, t) => pathReveal.showPathRevealToast(a, m, t),
    setTheme,
    refreshAll: (r, s) => refreshAll(r, s),
    ensureRunningPoll,
    syncPolicySelection,
    effectiveConnectorName: () => connectorActions.effectiveConnectorName(),
    isConnectorActiveNow: () => connectorActions.isConnectorActiveNow(),
    syncConnectorActiveState: (tr, opt) => connectorActions.syncConnectorActiveState(tr, opt),
    markChatPathActivated: (p) => connectorActions.markChatPathActivated(p),
    triggerActivateConnector: (o, opt) => connectorActions.triggerActivateConnector(o, opt),
    triggerDeactivateConnector: () => connectorActions.triggerDeactivateConnector(),
    setConnectorName: (n) => connectorActions.setConnectorName(n),
    isUserTypingInComposer: (ms) => composerEvents.isUserTypingInComposer(ms),
    confirmProjectMismatchSwitch: (id) => composerEvents.confirmProjectMismatchSwitch(id),
    confirmProjectMismatchKeepCurrent: () => composerEvents.confirmProjectMismatchKeepCurrent(),
    openOrToggleDrawer,
    closeDrawerWithSmoothIsland,
    appendWebTrace: (ev, detail) => mcpActivity.appendWebTrace(ev, detail),
    getActiveMcpSignal: () => mcpActivity.getActiveMcpSignal(),
    onGenEnded: (payload) => featureRegistry.emit("onGenEnded", payload),
    scanWebConsent: () => webConsent.scanWebConsent(),
    recordWebConsentTurn: (path, ts) => webConsent.recordTurn(path, ts),
    setSkipWebConsent,
    submitDecision: (item, dec) => bridgeActions.submitDecision(item, dec),
    submitStopCall: (id) => bridgeActions.submitStopCall(id),
    toggleBridgePaused: (p) => bridgeActions.toggleBridgePaused(p),
    savePolicyObject: (obj, lbl) => bridgeActions.savePolicyObject(obj, lbl),
    applyApproveMode: () => bridgeActions.applyApproveMode(),
    executeRiskConfirm: () => bridgeActions.executeRiskConfirm(),
    setCurrentSessionMode: (m) => bridgeActions.setCurrentSessionMode(m),
    submitOwnerNote: () => bridgeActions.submitOwnerNote(),
    cancelOwnerNote: (id) => bridgeActions.cancelOwnerNote(id),
    activeApprovals,
    onPageHide,
  };

  const mcpActivity = createMcpActivityController(ctx);
  ctx.mcpActivity = mcpActivity;
  const chatBinding = createChatBindingController(ctx);
  ctx.chat = chatBinding;
  const usageQuota = createUsageQuotaController(ctx);
  ctx.usage = usageQuota;
  const connectorActions = createConnectorActionsController(ctx);
  const activationFsm = createActivationFsm({
    doc: document,
    getLocation: () => globalThis.location || { pathname: "/" },
    state,
    transport,
    chat: chatBinding,
    effectiveConnectorName: () => connectorActions.effectiveConnectorName(),
    isConnectorActiveNow: () => connectorActions.isConnectorActiveNow(),
    isUserTypingInComposer: (ms) => composerEvents.isUserTypingInComposer(ms),
    isPageGenerating: () => mcpActivity.isGeminiGenerating(),
    triggerActivateConnector: (n, opt) => connectorActions.triggerActivateConnector(n, opt),
    syncConnectorActiveState: (tr, opt) => connectorActions.syncConnectorActiveState(tr, opt),
    markChatPathActivated: (p) => connectorActions.markChatPathActivated(p),
    syncPolicySelection,
    renderBottom: (s) => islandBar.renderBottom(s),
    renderAll,
    appendWebTrace: (ev, detail) => mcpActivity.appendWebTrace(ev, detail),
    isDestroyed: () => destroyed,
    getCachedPill: () => layoutShuttle.getCachedFound()?.pill || null,
    automationGuard,
    composerLock,
    editorAdapter,
    onFeatureRouteChange: (prevPath, curPath, opts = {}) => {
      const homeRedirect = Boolean(opts?.homeRedirect);
      mcpActivity.onRouteChange?.({ prevPath, curPath, homeRedirect });
      featureRegistry.emit("onRouteChange", { prevPath, curPath, homeRedirect });
    },
  });
  ctx.activationFsm = activationFsm;
  const layoutShuttle = createLayoutShuttleController(ctx);
  ctx.layout = layoutShuttle;
  const uiPanels = createUiPanelsController(ctx);
  ctx.ui = uiPanels;
  const islandBar = createIslandBarController(ctx);
  const pathReveal = createPathRevealController(ctx);
  const composerEvents = createComposerEventsController(ctx);
  const bridgeActions = createBridgeActionsController(ctx);
  const webConsent = createWebConsentController(ctx);
  ctx.webConsent = webConsent;
  const fileCards = createFileCardsController(ctx);
  ctx.fileCards = fileCards;
  const modelLock = createModelLockController(ctx);
  ctx.modelLock = modelLock;
  featureRegistry.register(createContextMeterFeature);

  composerEvents.attach();

  globalThis.__gbModelProbeHandler = () => modelLock.probeModels(true);
  globalThis.__gbDomSnapshotHandler = () =>
    collectGeminiDomSnapshot({
      doc: document,
      effectiveConnectorName: connectorActions.effectiveConnectorName(),
      modelLockConfig: modelLock.getConfig?.() || state.modelLockConfig || null,
      extensionVersion: transport.extensionVersion || "",
      consentDiag: webConsent.getConsentDiag(),
      tabSessionId: mcpActivity.getTabSessionId(),
      runtimeState: {
        path: globalThis.location?.pathname || "/",
        selectedProjectId: state.selectedProjectId || "",
        connectorDraftActive: Boolean(state.connectorDraftActive),
        modelLockPending: Boolean(state.modelLockPending),
        autoActivateAttempted: Boolean(state.autoActivateAttempted),
        isEditorComposing: Boolean(state.isEditorComposing),
        lastEditorInputAgeMs: state.lastEditorInputAt > 0 ? Math.max(0, Date.now() - state.lastEditorInputAt) : null,
        drawerOpen: Boolean(state.drawerOpen),
        activeApprovalsCount: Array.isArray(state.approvals) ? state.approvals.length : 0,
        composerLock: composerLock.getSnapshot(),
      },
      fsmSnapshot: activationFsm.getDebugSnapshot(),
      featureSnapshots: featureRegistry.collectDebugSnapshots(),
      lastActivateDiag: state.lastActivateDiag || null,
      activationWaterfalls: automationGuard.getRecentWaterfalls(),
    });

  async function refreshAll(resetDraft = false, silent = false) {
    if (state.loading && silent) return;
    state.loading = true;
    try {
      const curSessionPath = chatBinding.getNormalizedSessionPath?.(location.pathname || "/") || "";
      const dash = await transport.getDashboard(curSessionPath || null);
      if (destroyed) return;
      state.dashboard = dash;
      if (dash?.chatSession?.path && dash.chatSession.sessionToken) {
        if (!state.pendingBindInflight?.[dash.chatSession.path]) {
          state.sessionTickets[dash.chatSession.path] = {
            token: dash.chatSession.sessionToken,
            mode: dash.chatSession.mode || "inherit",
            revision: dash.chatSession.revision || 1,
            cid: dash.chatSession.cid || "",
          };
        }
      } else if (
        curSessionPath &&
        dash?.capabilities?.sessionTickets &&
        !dash?.chatSession &&
        !state.pendingBindInflight?.[curSessionPath] &&
        (connectorActions.isConnectorActiveNow() || chatBinding.hasBridgeEvidenceForChat?.(curSessionPath, document))
      ) {
        chatBinding.ensureSessionTicketForCurrentPath?.({ pathname: curSessionPath });
      } else if (
        !curSessionPath &&
        isHomeUrlPath(location.pathname || "/") &&
        dash?.capabilities?.pendingSessionTickets &&
        !dash?.paused &&
        !state.userDeactivatedHome &&
        !(state.pendingHomeSessionToken && state.pendingHomeSessionTransferAt > 0 && Date.now() - state.pendingHomeSessionTransferAt < 10 * 60 * 1000)
      ) {
        chatBinding.ensurePendingHomeTicket?.();
      }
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
                lt.status === "denied" || lt.status === "failed" || isHighRiskItem(lt) ? "high" : "normal";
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
      featureRegistry.emit("onPollData", state.dashboard);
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
      if (!destroyed) {
        pruneHandledFingerprints();
        const projsSig = (state.dashboard?.projects ?? []).map((p) => `${p.id}:${p.isDefault ? 1 : 0}`).join("|");
        const projectsChanged = projsSig !== lastProjectsSig;
        lastProjectsSig = projsSig;
        const curFileCardsCap = Boolean(state.dashboard?.capabilities?.fileCards);
        const fileCardsCapBecameReady = curFileCardsCap && !lastFileCardsCap;
        lastFileCardsCap = curFileCardsCap;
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
          fileCards: curFileCardsCap,
          sessMode: state.dashboard?.chatSession
            ? `${state.dashboard.chatSession.path}:${state.dashboard.chatSession.mode}:${state.dashboard.chatSession.revision}:${state.dashboard.chatSession.sessionToken}`
            : null,
          notes: (state.dashboard?.ownerNotes ?? []).map((n) => `${n.id}:${n.status}`).join("|"),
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
          const noteInputFocused = Boolean(
            state.drawerTab === "notes" &&
              topShadow.activeElement?.getAttribute?.("data-field") === "note-text"
          );
          if (silent && (state.workspaceAddForm || noteInputFocused)) {
            islandBar.renderBottom();
          } else {
            renderAll();
          }
        }
        if (fileCardsCapBecameReady) {
          fileCards.onCapabilitiesReady();
        } else if (!silent || projectsChanged) {
          fileCards.scanFileCardBlocks();
        }
        if (!silent || projectsChanged) {
          pathReveal.scanRevealablePaths();
        }
      }
    }
  }

  const onResize = () => layoutShuttle.scheduleTrack(200, true);
  const onPopState = () => layoutShuttle.scheduleTrack(640, true);
  const onPageShow = () => layoutShuttle.scheduleTrack(640, true);
  const onTransitionEnd = () => layoutShuttle.syncAnchors(false);
  const onWindowLoad = () => {
    if (!destroyed) {
      activationFsm.onWindowLoad();
      layoutShuttle.syncAnchors(false);
      modelLock.onRouteOrDomTick();
    }
  };
  const onCurrentEntryChange = () => {
    if (!destroyed) layoutShuttle.scheduleTrack(620, true);
  };
  const onVisibilityChange = () => {
    if (!destroyed && !document.hidden) {
      activationFsm.onVisibilityVisible?.();
      layoutShuttle.syncAnchors(false);
    }
  };

  window.addEventListener("resize", onResize, { passive: true });
  window.addEventListener("popstate", onPopState);
  window.addEventListener("pageshow", onPageShow);
  window.addEventListener("load", onWindowLoad);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("beforeunload", onPageHide);
  document.addEventListener("visibilitychange", onVisibilityChange);
  document.addEventListener("transitionend", onTransitionEnd, true);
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
          t.hasAttribute("data-gb-path-toast") ||
          t.hasAttribute("data-gb-file-cards") ||
          t.hasAttribute("data-gb-file-card"))
      ) {
        continue;
      }
      if (rec.type === "attributes") {
        if (t instanceof Element && t.closest?.(DIRECT_CARD_SELECTOR)) {
          instantConsent = true;
        }
        continue;
      }
      const addedNodes = [...rec.addedNodes];
      if (
        addedNodes.length > 0 &&
        addedNodes.every(
          (n) =>
            n instanceof Element &&
            (n.hasAttribute("data-gb-path-reveal") ||
              n.hasAttribute("data-gb-path-toast") ||
              n.hasAttribute("data-gb-file-cards") ||
              n.hasAttribute("data-gb-file-card"))
        )
      ) {
        continue;
      }
      external = true;
      for (const added of rec.addedNodes) {
        if (!(added instanceof Element)) continue;
        if (
          added.matches?.(DIRECT_CARD_SELECTOR) ||
          added.querySelector?.(DIRECT_CARD_SELECTOR)
        ) {
          instantConsent = true;
        }
      }
    }
    if (instantConsent) {
      webConsent.scanWebConsent();
    }
    if (!external) return;
    if ((location.pathname || "/") !== layoutShuttle.getLastPathname()) {
      layoutShuttle.scheduleTrack(560, true);
    }
    if (fileCards.hasCachedCards() && state.dashboard?.capabilities?.fileCards === true) {
      fileCards.scanFileCardBlocks({ cacheOnly: true });
    }
    clearTimeout(mutateTimer);
    mutateTimer = setTimeout(() => {
      layoutShuttle.syncAnchors(false);
      webConsent.scanWebConsent();
      fileCards.scanFileCardBlocks();
      pathReveal.scanRevealablePaths();
      mcpActivity.scanDomMcpActivity();
      connectorActions.syncConnectorActiveState(true);
      featureRegistry.emit("onDomTick", { path: location.pathname || "/" });
    }, 260);
  });
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["disabled", "aria-disabled", "hidden"],
  });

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
        if (!document.hidden && webConsent.hasUnhandledDirectCard()) {
          webConsent.scanWebConsent();
        }
        if (!document.hidden && !state.loading && state.decidingIds.size === 0 && state.policySaveState !== "saving") {
          await refreshAll(false, true);
        }
        scheduleLivePoll();
      }, delay);
    };
    scheduleLivePoll();
  }

  islandBar.renderBottom();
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
    rescanFileCards: () => fileCards.scanFileCardBlocks(),
    rescanPaths: () => pathReveal.scanRevealablePaths(),
    activateConnector: (overrideName = "") => connectorActions.triggerActivateConnector(overrideName),
    deactivateConnector: () => connectorActions.triggerDeactivateConnector(),
    destroy: () => {
      destroyed = true;
      unsubSkipStorage?.();
      try {
        globalThis.navigation?.removeEventListener?.("currententrychange", onCurrentEntryChange);
      } catch {}
      composerEvents.destroy();
      islandBar.destroy();
      clearTimeout(mutateTimer);
      clearTimeout(toastTimer);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("load", onWindowLoad);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("beforeunload", onPageHide);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      document.removeEventListener("transitionend", onTransitionEnd, true);
      observer.disconnect();
      featureRegistry.destroyAll();
      webConsent.destroy?.();
      fileCards.destroy?.();
      mcpActivity.destroy?.();
      uiPanels.destroy?.();
      modelLock.destroy?.();
      if (globalThis.__gbModelProbeHandler) delete globalThis.__gbModelProbeHandler;
      if (globalThis.__gbDomSnapshotHandler) delete globalThis.__gbDomSnapshotHandler;
      activationFsm.destroy();
      composerLock.destroy();
      layoutShuttle.destroy?.();
      usageQuota.destroy?.();
      chatBinding.destroy?.();
      connectorActions.destroy?.();
      for (const elNode of document.querySelectorAll("[data-gb-hijacked]")) {
        elNode.removeAttribute("data-gb-hijacked");
      }
      pathReveal.destroy();
      document.documentElement?.removeAttribute?.("data-gb-activating-mention");
      hijackStyle?.remove();
      clearInterval(pollTimer);
      clearInterval(routeWatchTimer);
      clearTimeout(liveTimer);
      clearInterval(countdownTimer);
      topHost.remove();
      bottomHost.remove();
    },
  };
}
