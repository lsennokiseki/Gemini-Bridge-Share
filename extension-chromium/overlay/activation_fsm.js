import {
  hasVisibleChatTurn,
  isAutoActivateChatPath,
  isHomeUrlPath,
  redactGeminiPath,
} from "./dom_helpers.js";
import {
  findComposerEditor,
  hasConnectorMentionInEditor,
  isEditorEmptyForAutoActivate,
} from "./connector.js";

export const FSM_STATES = Object.freeze({
  IDLE: "IDLE",
  WAITING_PAGE_READY: "WAITING_PAGE_READY",
  WAITING_MODEL_LOCK: "WAITING_MODEL_LOCK",
  WAITING_USER_IDLE: "WAITING_USER_IDLE",
  ACTIVATING: "ACTIVATING",
  RETRY_BACKOFF: "RETRY_BACKOFF",
  ACTIVE: "ACTIVE",
  DEACTIVATED: "DEACTIVATED",
});

export const RETRY_DELAYS = Object.freeze([1200, 1800, 2600, 3800, 5000, 6500]);
export const PENDING_NEXT_TURN_TIMEOUT_MS = 15000;
export const NAV_TRANSITION_COOLDOWN_MS = 1200;
const MAX_TRANSITION_LOG = 40;

const TRANSIENT_BACKOFF = Object.freeze({
  model_lock_busy: { state: FSM_STATES.WAITING_MODEL_LOCK, delayMs: 180, maxDefers: 32 },
  page_loading: { state: FSM_STATES.WAITING_PAGE_READY, delayMs: 250, maxDefers: 48 },
  user_typing: { state: FSM_STATES.WAITING_USER_IDLE, delayMs: 350, maxDefers: 12 },
  ui_menu_open: { state: FSM_STATES.WAITING_USER_IDLE, delayMs: 300, maxDefers: 12 },
  locked_by_send: { state: FSM_STATES.WAITING_USER_IDLE, delayMs: 250, maxDefers: 16 },
  locked_by_auto_mount: { state: FSM_STATES.WAITING_USER_IDLE, delayMs: 200, maxDefers: 12 },
  locked_by_manual_mount: { state: FSM_STATES.WAITING_USER_IDLE, delayMs: 250, maxDefers: 12 },
  locked_by_manual_deactivate: { state: FSM_STATES.WAITING_USER_IDLE, delayMs: 250, maxDefers: 12 },
  not_ready: { state: FSM_STATES.WAITING_PAGE_READY, delayMs: 350, maxDefers: 10 },
});

const RETRYABLE_FAILURE_STATUSES = new Set(["menu_timeout", "not_found", "no_editor", "click_no_effect"]);
const TERMINAL_BLOCK_REASONS = new Set(["deactivated", "no_bridge_evidence", "already_mentioned", "paused", "transport_error"]);

const BLOCK_STATE_MAP = Object.freeze({
  deactivated: FSM_STATES.DEACTIVATED,
  model_lock_busy: FSM_STATES.WAITING_MODEL_LOCK,
  page_loading: FSM_STATES.WAITING_PAGE_READY,
  user_typing: FSM_STATES.WAITING_USER_IDLE,
  ui_menu_open: FSM_STATES.WAITING_USER_IDLE,
  locked_by_send: FSM_STATES.WAITING_USER_IDLE,
  already_mentioned: FSM_STATES.ACTIVE,
  tab_hidden: FSM_STATES.IDLE,
});

/**
 * Create the frontend connector activation finite-state machine.
 * Centralizes auto-activation gates, transient backoff (without burning runAttempt),
 * progressive retries, route transitions, and a 40-entry ring buffer for diagnostics.
 */
export function createActivationFsm(deps) {
  const {
    doc,
    getLocation = () => globalThis.location || { pathname: "/" },
    state,
    transport,
    chat,
    effectiveConnectorName,
    isUserTypingInComposer,
    isPageGenerating = () => false,
    triggerActivateConnector,
    syncConnectorActiveState,
    markChatPathActivated,
    syncPolicySelection,
    renderBottom,
    renderAll,
    appendWebTrace,
    isDestroyed = () => false,
    getCachedPill = () => null,
    automationGuard = null,
    composerLock = null,
    editorAdapter = null,
  } = deps;
  const hasChip = (ed, name) => (editorAdapter ? editorAdapter.hasMentionChip(ed, name) : hasConnectorMentionInEditor(ed, name));
  const isEdEmpty = (ed) => (editorAdapter ? editorAdapter.isEmpty(ed) : isEditorEmptyForAutoActivate(ed));
  const findEd = (pill) => (editorAdapter ? editorAdapter.findEditor(pill) : findComposerEditor(doc, pill));

  let currentState = FSM_STATES.IDLE;
  let runAttempt = 0;
  let deferAttempt = 0;
  let timerId = null;
  let hasNavigatedRoute = false;
  let lastAutoSkipKey = "";
  let gateBlockedReason = "";
  let gateBlockedAt = 0;
  let cycleOpenedForEpoch = false;
  const transitions = [];

  const currentPath = () => getLocation()?.pathname || "/";
  const flushGateWait = (nowTs = Date.now()) => {
    if (gateBlockedReason && gateBlockedAt > 0) {
      automationGuard?.markStage?.("gateWait", Math.max(0, nowTs - gateBlockedAt), { reason: gateBlockedReason });
    }
    gateBlockedReason = "";
    gateBlockedAt = 0;
  };
  const noteGateBlocked = (reason, nowTs = Date.now()) => {
    if (!reason || gateBlockedReason === reason) return;
    flushGateWait(nowTs);
    gateBlockedReason = reason;
    gateBlockedAt = nowTs;
  };
  const startWaterfallCycle = (path, trigger) => {
    gateBlockedReason = "";
    gateBlockedAt = 0;
    cycleOpenedForEpoch = true;
    automationGuard?.beginCycle?.({ path, isHome: isHomeUrlPath(path), trigger });
  };
  const endWaterfallCycle = (outcome, nowTs = Date.now()) => {
    flushGateWait(nowTs);
    return automationGuard?.finishCycle?.(outcome) || null;
  };
  const clearTimer = () => { if (timerId) { clearTimeout(timerId); timerId = null; } };
  const resetCounters = (clearSkip = true) => {
    runAttempt = 0;
    deferAttempt = 0;
    if (clearSkip) lastAutoSkipKey = "";
  };

  function pushTransition(from, event, to, reason = "", path = currentPath()) {
    transitions.push({
      ts: new Date().toISOString(),
      from,
      event,
      to,
      reason: String(reason || ""),
      path: redactGeminiPath(path),
      attempt: runAttempt,
      defer: deferAttempt,
    });
    if (transitions.length > MAX_TRANSITION_LOG) {
      transitions.splice(0, transitions.length - MAX_TRANSITION_LOG);
    }
  }

  const isPathDeactivated = (path) =>
    isHomeUrlPath(path) ? Boolean(state.userDeactivatedHome) : Boolean(chat?.isChatPathDeactivated?.(path));

  const hasBridgeEvidence = (path) => {
    if (isHomeUrlPath(path)) return true;
    return typeof chat?.hasBridgeEvidenceForChat === "function"
      ? Boolean(chat.hasBridgeEvidenceForChat(path, doc))
      : true;
  };

  const isModelLockBusy = () =>
    Boolean(state.probingModel || state.modelLockPending || doc?.documentElement?.hasAttribute?.("data-gb-probing-model"));

  const isPageLoading = () => Boolean(doc?.readyState && doc.readyState !== "complete");
  const isTabHidden = () => Boolean(doc?.hidden || doc?.visibilityState === "hidden");

  function hasOpenExternalUiMenu() {
    if (Date.now() - (state.lastUiMenuClickAt || 0) < 1200) return true;
    if (!doc || typeof doc.querySelectorAll !== "function") return false;
    const overlays = doc.querySelectorAll(
      ".cdk-overlay-container [role='menu'], .cdk-overlay-container [role='dialog'], [role='menu'][aria-hidden='false']"
    );
    for (const elNode of overlays) {
      if (!elNode || elNode.isConnected === false) continue;
      if (typeof elNode.getBoundingClientRect === "function") {
        const rect = elNode.getBoundingClientRect();
        if (rect && rect.width > 0 && rect.height > 0) return true;
      } else if (elNode.getAttribute?.("aria-hidden") !== "true") {
        return true;
      }
    }
    return false;
  }

  function logGateSkip(path, reason) {
    const skipKey = `${path}|${reason}`;
    if (skipKey === lastAutoSkipKey) return false;
    lastAutoSkipKey = skipKey;
    appendWebTrace?.("auto_activate_skip", { reason, phase: "gate" });
    return true;
  }

  function evaluateBlock(path, editorOrResolver, { checkReady = true, allowSelfAutoMount = false } = {}) {
    if (!isAutoActivateChatPath(path)) return "not_ready";
    if (checkReady && (!state.deactivatedPathsReady || state.chatProjectsReady === false || !state.dashboard)) {
      return "not_ready";
    }
    if (state.transportError) return "transport_error";
    if (state.dashboard?.paused) return "paused";
    if (isPathDeactivated(path)) return "deactivated";
    if (!hasBridgeEvidence(path)) return "no_bridge_evidence";
    if (isModelLockBusy()) return "model_lock_busy";
    if (isPageLoading()) return "page_loading";
    if (isTabHidden()) return "tab_hidden";
    if (isUserTypingInComposer?.(800)) return "user_typing";
    if (hasOpenExternalUiMenu()) return "ui_menu_open";
    const lockHolder = composerLock?.getHolder?.() || null;
    if ((lockHolder && !(allowSelfAutoMount && lockHolder === "auto_mount")) || composerLock?.getSnapshot?.().cooldownActive) return lockHolder && lockHolder !== "send_pipeline" ? `locked_by_${lockHolder}` : "locked_by_send";
    if (state.lastInjectedTagInfo) return "not_ready";
    if (state.pendingNextTurnActivate && state.turnSendAt > 0 && Date.now() - state.turnSendAt < 350) {
      return "not_ready";
    }
    const ed = typeof editorOrResolver === "function" ? editorOrResolver() : editorOrResolver;
    if (!ed || !ed.isConnected) return "not_ready";
    if (hasChip(ed, effectiveConnectorName())) return "already_mentioned";
    if (!isEdEmpty(ed)) return "not_empty";
    return "";
  }

  function getPreInsertAbortReason(expectedPath, ed) {
    if (isDestroyed()) return "destroyed";
    if (expectedPath !== currentPath()) return "route_changed";
    return evaluateBlock(expectedPath, ed, { checkReady: false, allowSelfAutoMount: true });
  }

  function canRetryEditorOnPath(path) {
    if (isDestroyed() || currentPath() !== path || isPathDeactivated(path) || state.dashboard?.paused) return false;
    const edNow = findEd(getCachedPill?.() || null);
    return Boolean(edNow && edNow.isConnected && !hasChip(edNow, effectiveConnectorName()) && isEdEmpty(edNow));
  }

  function scheduleAttempt(delayMs) {
    clearTimer();
    timerId = setTimeout(() => {
      timerId = null;
      if (!isDestroyed()) executeScheduledTick();
    }, delayMs);
  }

  function scheduleTransientBackoff(reason, phase = "timer") {
    const spec = TRANSIENT_BACKOFF[reason];
    if (!spec) return false;
    if (deferAttempt >= spec.maxDefers) {
      if (!state.activatingConnector) state.autoActivateAttempted = false;
      return false;
    }
    appendWebTrace?.("auto_activate_skip", { reason, phase });
    deferAttempt += 1;
    transition("TICK_GATE", { targetState: spec.state, reason, path: currentPath(), forceLog: phase === "timer" });
    scheduleAttempt(spec.delayMs);
    return true;
  }

  async function executeScheduledTick() {
    if (isDestroyed()) return;
    const nowPath = currentPath();
    const nowEditor = findComposerEditor(doc, getCachedPill?.() || null);
    const reason = evaluateBlock(nowPath, nowEditor);
    if (reason) {
      noteGateBlocked(reason);
      if (TRANSIENT_BACKOFF[reason]) {
        if (!scheduleTransientBackoff(reason, "timer")) {
          endWaterfallCycle(`${reason}_budget_exhausted`);
          transition("TICK_GATE", { targetState: FSM_STATES.IDLE, reason: `${reason}_budget_exhausted`, path: nowPath });
        }
        return;
      }
      appendWebTrace?.("auto_activate_skip", { reason, phase: "timer" });
      if (reason === "tab_hidden" && !state.activatingConnector) state.autoActivateAttempted = false;
      if (reason !== "not_ready" && reason !== "not_empty") endWaterfallCycle(reason);
      transition("TICK_GATE", { targetState: BLOCK_STATE_MAP[reason] || FSM_STATES.IDLE, reason, path: nowPath });
      return;
    }
    if (state.activatingConnector) {
      noteGateBlocked("not_ready");
      scheduleTransientBackoff("not_ready", "timer");
      return;
    }

    flushGateWait();
    transition("TICK_GATE", { targetState: FSM_STATES.ACTIVATING, reason: "dispatch", path: nowPath });
    const attemptSnapshot = runAttempt;
    const connStart = Date.now();
    const res = await triggerActivateConnector("", {
      silent: true,
      expectedPath: nowPath,
      abortOnUserInput: true,
      shouldAbortBeforeInsert: () => getPreInsertAbortReason(currentPath(), findComposerEditor(doc, getCachedPill?.() || null)),
      shouldAbort: () => {
        const p = currentPath();
        return isDestroyed() || p !== nowPath || !hasBridgeEvidence(p) || isPathDeactivated(p) || Boolean(state.dashboard?.paused);
      },
    });
    if (isDestroyed()) return;

    automationGuard?.markStage?.("connector", Date.now() - connStart, {
      menuOpenMs: res?.diag?.menuOpenMs || 0,
      chipConfirmMs: res?.diag?.chipConfirmMs || 0,
      status: String(res?.status || "unknown"),
    });
    appendWebTrace?.("auto_activate_run", {
      attempt: attemptSnapshot,
      deferAttempt,
      status: String(res?.status || "unknown"),
      reason: res?.reason ? String(res.reason) : undefined,
    });
    transition("ACTIVATE_RESULT", { res, expectedPath: nowPath, silent: true });
  }

  function handleActivateResult(res, detail = {}) {
    const status = String(res?.status || "unknown");
    const expectedPath = detail.expectedPath || currentPath();
    const nowPath = currentPath();

    if (status === "activated" || status === "already_active") {
      resetCounters(false);
      endWaterfallCycle(status);
      return { to: FSM_STATES.ACTIVE, reason: status };
    }
    if (status === "aborted") {
      const abortReason = String(res?.reason || "aborted");
      if (detail.silent) appendWebTrace?.("auto_activate_skip", { reason: abortReason, phase: "result" });
      if (abortReason === "user_edited") {
        state.autoActivateAttempted = true;
        endWaterfallCycle("aborted_user_edited");
        return { to: FSM_STATES.IDLE, reason: abortReason };
      }
      if (abortReason === "tab_hidden") {
        if (!state.activatingConnector) state.autoActivateAttempted = false;
        endWaterfallCycle("tab_hidden");
        return { to: FSM_STATES.IDLE, reason: abortReason };
      }
      const spec = TRANSIENT_BACKOFF[abortReason];
      if (spec) {
        if (deferAttempt < 24 && nowPath === expectedPath && canRetryEditorOnPath(nowPath)) {
          deferAttempt += 1;
          noteGateBlocked(abortReason);
          scheduleAttempt(450);
          return { to: spec.state, reason: abortReason };
        }
        if (!state.activatingConnector) state.autoActivateAttempted = false;
        endWaterfallCycle(`${abortReason}_no_retry`);
        return { to: spec.state, reason: `${abortReason}_no_retry` };
      }
      if (detail.silent && runAttempt < RETRY_DELAYS.length && nowPath === expectedPath && canRetryEditorOnPath(nowPath)) {
        runAttempt += 1;
        scheduleAttempt(450);
        return { to: FSM_STATES.RETRY_BACKOFF, reason: abortReason };
      }
      endWaterfallCycle(`aborted_${abortReason}`);
      return { to: FSM_STATES.IDLE, reason: abortReason };
    }
    if (detail.silent && !isDestroyed() && RETRYABLE_FAILURE_STATUSES.has(status) && runAttempt < RETRY_DELAYS.length && nowPath === expectedPath) {
      const delay = RETRY_DELAYS[runAttempt];
      runAttempt += 1;
      scheduleAttempt(delay);
      return { to: FSM_STATES.RETRY_BACKOFF, reason: status };
    }
    state.autoActivateAttempted = true;
    endWaterfallCycle(status === "needs_choice" ? "needs_choice" : status);
    return { to: FSM_STATES.IDLE, reason: status === "needs_choice" ? "needs_choice" : status };
  }

  function transition(event, detail = {}) {
    const from = currentState;
    const path = detail.path || currentPath();
    let to = from;
    let reason = String(detail.reason || "");

    switch (event) {
      case "ROUTE_CHANGE":
        clearTimer();
        resetCounters();
        composerLock?.bumpEpoch?.("route_change");
        state.autoActivateAttempted = false;
        state.pendingNextTurnActivate = false;
        state.isEditorComposing = false;
        state.lastEditorInputAt = 0;
        to = isPathDeactivated(path) ? FSM_STATES.DEACTIVATED : FSM_STATES.IDLE;
        reason = reason || "route_change";
        break;
      case "USER_DEACTIVATE":
        clearTimer();
        resetCounters(false);
        state.autoActivateAttempted = true;
        endWaterfallCycle("user_deactivated");
        to = FSM_STATES.DEACTIVATED;
        reason = reason || "user_deactivate";
        break;
      case "MANUAL_ACTIVATE":
        clearTimer();
        resetCounters();
        if (!automationGuard?.hasActiveCycle?.()) startWaterfallCycle(path, "manual_activate");
        to = FSM_STATES.ACTIVATING;
        reason = reason || "manual_activate";
        break;
      case "WINDOW_LOAD":
        clearTimer();
        if (currentState === FSM_STATES.WAITING_PAGE_READY) state.autoActivateAttempted = false;
        to = isPathDeactivated(path) ? FSM_STATES.DEACTIVATED : FSM_STATES.IDLE;
        reason = reason || "window_load";
        break;
      case "MODEL_LOCK_SETTLED":
        if (currentState === FSM_STATES.WAITING_MODEL_LOCK || detail.didSwitch) {
          clearTimer();
          if (!state.activatingConnector && !isPathDeactivated(path)) state.autoActivateAttempted = false;
          to = isPathDeactivated(path) ? FSM_STATES.DEACTIVATED : FSM_STATES.IDLE;
        }
        reason = reason || (detail.didSwitch ? "model_switched" : "model_lock_settled");
        break;
      case "TURN_SENT":
        clearTimer();
        resetCounters(false);
        composerLock?.bumpEpoch?.("turn_sent", { cooldownMs: 350 });
        state.autoActivateAttempted = true;
        endWaterfallCycle("turn_sent");
        to = FSM_STATES.IDLE;
        reason = reason || "turn_sent";
        break;
      case "EDITOR_CLEARED_AFTER_SEND":
        state.pendingNextTurnActivate = false;
        state.autoActivateAttempted = false;
        resetCounters();
        to = isPathDeactivated(path) ? FSM_STATES.DEACTIVATED : FSM_STATES.IDLE;
        reason = reason || "editor_cleared";
        break;
      case "PENDING_TURN_TIMEOUT":
        state.pendingNextTurnActivate = false;
        if (detail.resetAttempt) {
          state.autoActivateAttempted = false;
          resetCounters();
        }
        to = isPathDeactivated(path) ? FSM_STATES.DEACTIVATED : FSM_STATES.IDLE;
        reason = reason || "pending_turn_timeout";
        break;
      case "ACTIVATE_RESULT": {
        const resOutcome = handleActivateResult(detail.res, detail);
        to = resOutcome.to;
        reason = resOutcome.reason;
        break;
      }
      case "TICK_GATE":
        to = detail.targetState || from;
        break;
      default:
        break;
    }

    currentState = to;
    if (event !== "TICK_GATE" || from !== to || detail.forceLog) {
      pushTransition(from, event, to, reason, path);
    }
    return currentState;
  }

  function onRouteChange(prevPath, curPath) {
    const prevActivated = typeof deps.isConnectorActiveNow === "function" ? deps.isConnectorActiveNow() : false;
    hasNavigatedRoute = true;
    state.projectMismatchPrompt = null;
    const nowTs = Date.now();
    const isFreshFromHome = isHomeUrlPath(prevPath) && !isHomeUrlPath(curPath) && isAutoActivateChatPath(curPath);
    const homeRedirect = isFreshFromHome && state.pendingHomeSendAt > 0 && nowTs - state.pendingHomeSendAt < 10 * 60 * 1000;
    let inheritedAct = false;
    let inheritedDeact = false;
    let inheritedProj = false;

    if (homeRedirect && !state.pendingHomeDeactivatedTransferAt) {
      state.recentHomeRedirectPath = curPath;
      state.recentHomeRedirectAt = nowTs;
    } else {
      state.recentHomeRedirectPath = "";
      state.recentHomeRedirectAt = 0;
    }

    if (homeRedirect && state.pendingHomeActivatedAt > 0 && nowTs - state.pendingHomeActivatedAt < 10 * 60 * 1000 && !chat?.isChatPathDeactivated?.(curPath)) {
      markChatPathActivated?.(curPath);
      inheritedAct = true;
      state.pendingHomeActivatedAt = 0;
      state.pendingHomeSendAt = 0;
    } else if (isFreshFromHome && state.pendingHomeDeactivatedTransferAt > 0 && nowTs - state.pendingHomeDeactivatedTransferAt < 10 * 60 * 1000) {
      chat?.markChatPathDeactivated?.(curPath);
      inheritedDeact = true;
      state.pendingHomeDeactivatedTransferAt = 0;
      state.pendingHomeSendAt = 0;
      state.userDeactivatedHome = false;
    } else if (!isHomeUrlPath(curPath) || !isHomeUrlPath(prevPath) || nowTs - state.turnSendAt > 10000) {
      state.pendingHomeActivatedAt = 0;
      state.pendingHomeSendAt = 0;
      state.pendingHomeDeactivatedTransferAt = 0;
      state.userDeactivatedHome = false;
      if (isHomeUrlPath(curPath)) {
        state.pendingHomeProjectId = "";
        state.pendingHomeProjectTransferAt = 0;
        state.pendingHomeSessionToken = "";
        state.pendingHomeSessionTransferAt = 0;
      }
    }

    const pendingHomeToken = state.pendingHomeSessionToken;
    if (isFreshFromHome && pendingHomeToken && state.pendingHomeSessionTransferAt > 0 && nowTs - state.pendingHomeSessionTransferAt < 10 * 60 * 1000) {
      const normNew = chat?.getNormalizedSessionPath?.(curPath) || chat?.normalizeDeactivatedChatPath?.(curPath);
      state.pendingHomeSessionToken = "";
      state.pendingHomeSessionTransferAt = 0;
      if (normNew) {
        const activeCid = chat?.getActiveSessionConnectionId?.(state.dashboard) || state.selectedConnectionId || "";
        if (!state.sessionTickets || typeof state.sessionTickets !== "object") state.sessionTickets = {};
        if (!state.sessionTicketInjected || typeof state.sessionTicketInjected !== "object") state.sessionTicketInjected = {};
        state.sessionTickets[normNew] = { token: pendingHomeToken, mode: "inherit", revision: 1, cid: activeCid };
        state.sessionTicketInjected[normNew] = pendingHomeToken;
        chat?.bindPendingHomeSessionTicket?.(pendingHomeToken, curPath);
      }
    } else if (!isHomeUrlPath(curPath) && pendingHomeToken) {
      state.pendingHomeSessionToken = "";
      state.pendingHomeSessionTransferAt = 0;
    }

    if (isFreshFromHome && state.pendingHomeProjectId && state.pendingHomeProjectTransferAt > 0 && nowTs - state.pendingHomeProjectTransferAt < 10 * 60 * 1000) {
      const inheritedPid = state.pendingHomeProjectId;
      const normNew = chat?.normalizeDeactivatedChatPath?.(curPath);
      chat?.bindProjectToChatPath?.(curPath, inheritedPid);
      inheritedProj = true;
      if (normNew) state.chatProjectInjected[normNew] = inheritedPid;
      state.selectedProjectId = inheritedPid;
      state.pendingHomeProjectId = "";
      state.pendingHomeProjectTransferAt = 0;
      syncPolicySelection?.(true);
      renderAll?.();
    } else if (chat?.applyBoundProjectForCurrentPath?.()) {
      renderAll?.();
    }

    transition("ROUTE_CHANGE", { path: curPath, reason: homeRedirect ? "home_redirect" : "nav" });
    if (isAutoActivateChatPath(curPath)) {
      startWaterfallCycle(curPath, homeRedirect ? "home_redirect" : "route_change");
    } else {
      endWaterfallCycle("route_away");
      cycleOpenedForEpoch = false;
    }
    const nextActivated = syncConnectorActiveState?.(false, { fromNavigation: true, prevPath });
    if (nextActivated !== prevActivated) renderBottom?.(true);
    appendWebTrace?.("nav_redirect", {
      from: redactGeminiPath(prevPath),
      to: redactGeminiPath(curPath),
      homeRedirect,
      inheritedAct,
      inheritedDeact,
      inheritedProj,
    });
    deps.onFeatureRouteChange?.(prevPath, curPath, { homeRedirect });
  }

  function onDomTick(curPath = currentPath(), cachedFound = null, options = null) {
    if (isDestroyed()) return;
    const pill = cachedFound?.pill || getCachedPill?.() || null;

    if (state.pendingNextTurnActivate) {
      const elapsed = Date.now() - (state.turnSendAt || 0);
      const homeSendAge = state.pendingHomeSendAt > 0 ? Date.now() - state.pendingHomeSendAt : Infinity;
      const waitingHomeRedirect =
        isHomeUrlPath(curPath) &&
        (homeSendAge < PENDING_NEXT_TURN_TIMEOUT_MS || (Boolean(isPageGenerating?.()) && homeSendAge < 60000));
      const editorAfterSend = elapsed > 350 && !waitingHomeRedirect ? findComposerEditor(doc, pill) : null;
      const isEmptyNoChip = (ed) =>
        Boolean(ed && ed.isConnected && !hasConnectorMentionInEditor(ed, effectiveConnectorName()) && isEditorEmptyForAutoActivate(ed));
      if (isEmptyNoChip(editorAfterSend)) {
        syncConnectorActiveState?.(false, { fromSend: true });
        transition("EDITOR_CLEARED_AFTER_SEND", { path: curPath });
        if (isAutoActivateChatPath(curPath)) startWaterfallCycle(curPath, "next_turn");
      } else if (elapsed > PENDING_NEXT_TURN_TIMEOUT_MS && !waitingHomeRedirect) {
        const canReset = isEmptyNoChip(editorAfterSend || findComposerEditor(doc, pill));
        transition("PENDING_TURN_TIMEOUT", { path: curPath, resetAttempt: canReset });
        if (canReset && isAutoActivateChatPath(curPath)) startWaterfallCycle(curPath, "pending_turn_timeout");
      }
    }

    if (transport?.mode !== "extension" || !isAutoActivateChatPath(curPath) || state.autoActivateAttempted || state.activatingConnector) {
      return;
    }
    if (!cycleOpenedForEpoch) startWaterfallCycle(curPath, "initial_load");

    const blockReason = evaluateBlock(curPath, () => findComposerEditor(doc, pill));
    if (blockReason) {
      const logged = logGateSkip(curPath, blockReason);
      noteGateBlocked(blockReason);
      if (TERMINAL_BLOCK_REASONS.has(blockReason)) endWaterfallCycle(blockReason);
      const targetState = BLOCK_STATE_MAP[blockReason];
      const spec = (blockReason === "page_loading" || blockReason === "ui_menu_open" || blockReason === "user_typing")
        ? TRANSIENT_BACKOFF[blockReason]
        : null;
      if (spec && !timerId && deferAttempt < spec.maxDefers) {
        transition("TICK_GATE", { targetState, reason: blockReason, path: curPath, forceLog: logged });
        deferAttempt += 1;
        scheduleAttempt(spec.delayMs);
      } else if (targetState) {
        transition("TICK_GATE", { targetState, reason: blockReason, path: curPath, forceLog: logged });
      }
      return;
    }

    lastAutoSkipKey = "";
    flushGateWait();
    state.autoActivateAttempted = true;
    const isBlankHome = isHomeUrlPath(curPath) && !hasVisibleChatTurn(doc);
    const initialDelayMs = options?.immediate ? 20 : isBlankHome ? 120 : 260;
    transition("TICK_GATE", { targetState: FSM_STATES.ACTIVATING, reason: "scheduled", path: curPath });
    scheduleAttempt(initialDelayMs);
  }

  return {
    transition,
    onRouteChange,
    onDomTick,
    onWindowLoad: () => {
      if (isDestroyed()) return;
      const curPath = currentPath();
      if (currentState === FSM_STATES.WAITING_PAGE_READY && !isPageLoading()) {
        transition("WINDOW_LOAD", { path: curPath });
        onDomTick(curPath, null);
      }
    },
    onModelLockSettled: (didSwitch = false) => {
      if (isDestroyed()) return;
      const curPath = currentPath();
      transition("MODEL_LOCK_SETTLED", { path: curPath, didSwitch: Boolean(didSwitch) });
      if (!state.autoActivateAttempted && !state.activatingConnector) onDomTick(curPath, null, { immediate: true });
    },
    onVisibilityVisible: () => {
      if (isDestroyed() || isTabHidden()) return;
      const curPath = currentPath();
      if (!state.autoActivateAttempted && !state.activatingConnector) onDomTick(curPath, null, { immediate: true });
    },
    onTurnSent: () => transition("TURN_SENT", { path: currentPath() }),
    onUserDeactivated: (reason = "user_deactivate") => transition("USER_DEACTIVATE", { path: currentPath(), reason }),
    onManualActivate: () => transition("MANUAL_ACTIVATE", { path: currentPath() }),
    onActivateResult: (res, detail = {}) => transition("ACTIVATE_RESULT", { res, ...detail }),
    clearTimer,
    getState: () => currentState,
    getDebugSnapshot: () => ({
      state: currentState, runAttempt, deferAttempt, pendingNextTurn: Boolean(state.pendingNextTurnActivate), transitions: transitions.slice(),
    }),
    destroy: clearTimer,
  };
}
