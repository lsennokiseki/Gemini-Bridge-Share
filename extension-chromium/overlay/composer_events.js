import { findComposerPill, isEditableElement, isHomeUrlPath } from "./dom_helpers.js";
import {
  findComposerEditor,
  getEditorPlainText,
  hasConnectorMentionInEditor,
  isEditorEmptyForAutoActivate,
} from "./connector.js";

export function createComposerEventsController(ctx) {
  const { doc, topHost, bottomHost, state } = ctx;

  let replayingSendClick = false;
  let autoSendTimer = null;
  let lastHandledSendEvent = null;
  let lastCompositionAt = 0;
  let attached = false;
  const clearCompositionState = () => {
    state.isEditorComposing = false;
    lastCompositionAt = 0;
  };
  const isAutomatedAction = () =>
    Boolean(ctx.automationGuard?.isAutomated?.() || state.activatingConnector || state.probingModel);
  const isGenuineUserEvent = (ev) => !isAutomatedAction() && ev?.isTrusted !== false;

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
      // 发送瞬间先同步草稿芯片状态（绕开 MutationObserver 260ms 防抖延迟）
      ctx.syncConnectorActiveState(true);
    }
    const targetName = ctx.effectiveConnectorName();
    const hasMention = Boolean(editor && targetName && hasConnectorMentionInEditor(editor, targetName));
    const curDeactivated = isHome ? state.userDeactivatedHome : ctx.chat.isChatPathDeactivated(curPathNow);

    if (
      !options?.skipMismatchCheck &&
      editor &&
      !curDeactivated &&
      (hasMention || ctx.isConnectorActiveNow()) &&
      state.dashboard?.projects?.length > 1
    ) {
      const currentPid =
        state.selectedProjectId ||
        (isHome ? ctx.chat.getHomeProjectId() : ctx.chat.getBoundProjectForPath(curPathNow)) ||
        (state.dashboard.projects.find((p) => p.isDefault) ?? state.dashboard.projects[0])?.id ||
        "";
      const mismatch = ctx.chat.detectProjectMismatch?.(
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
        ctx.appendWebTrace?.("project_mismatch_guard", {
          current: currentPid,
          matched: mismatch.matchedProjects.map((p) => p.id),
          reason: mismatch.reason,
        });
        ctx.renderAll();
        return { injected: false, blockedByMismatch: true };
      }
    }

    state.projectMismatchPrompt = null;
    clearCompositionState();
    let injected = false;
    if (editor) {
      injected = Boolean(ctx.chat.maybeInjectProjectTagBeforeSend(editor));
    }
    let deactivatedNew = false;
    if (isHome) {
      if (state.userDeactivatedHome && !hasMention) {
        state.pendingHomeActivatedAt = 0;
        state.pendingHomeSendAt = 0;
        state.pendingHomeDeactivatedTransferAt = Date.now();
        deactivatedNew = true;
      } else {
        const nowSend = Date.now();
        state.userDeactivatedHome = false;
        state.pendingHomeDeactivatedTransferAt = 0;
        state.pendingHomeSendAt = nowSend;
        state.pendingHomeActivatedAt = nowSend;
        state.recentHomeRedirectPath = "";
        state.recentHomeRedirectAt = 0;
      }
    }
    state.pendingNextTurnActivate = true;
    state.turnSendAt = Date.now();
    ctx.recordWebConsentTurn?.(curPathNow, state.turnSendAt);
    ctx.activationFsm?.onTurnSent?.();
    ctx.modelLock?.onTurnSent?.();
    ctx.appendWebTrace?.("send_intent", {
      hasMention,
      isHome,
      injected,
      deactivatedNew,
    });
    ctx.featureRegistry?.emit?.("onUserSend", {
      path: curPathNow,
      isHome,
      hasMention,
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
      ctx.layout.getCachedFound()?.pill ||
      findComposerPill(doc)?.pill ||
      null;
    const curEditor =
      (savedEditor && savedEditor.isConnected ? savedEditor : null) ||
      findComposerEditor(doc, curPill);
    if (!curEditor) {
      ctx.renderAll();
      return;
    }
    prepareSendIntent(curEditor, null, { skipMismatchCheck: true, pill: curPill });
    ctx.renderAll();
    clearTimeout(autoSendTimer);
    autoSendTimer = setTimeout(() => {
      autoSendTimer = null;
      if (ctx.isDestroyed()) return;
      const latestPill = ctx.layout.getCachedFound()?.pill || curPill || findComposerPill(doc)?.pill || null;
      const latestEditor = findComposerEditor(doc, latestPill) || curEditor;
      if (!latestEditor || isEditorEmptyForAutoActivate(latestEditor)) return;
      const targetBtn = findSendButton(latestPill);
      if (!targetBtn) {
        ctx.showToast("已确认项目，请按回车或点击发送", "ok");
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
      ctx.renderAll();
      return;
    }
    const prompt = state.projectMismatchPrompt;
    const curPathNow = location.pathname || "/";
    state.selectedProjectId = targetProjectId;
    ctx.chat.setHomeProjectId(targetProjectId);
    if (!isHomeUrlPath(curPathNow)) {
      ctx.chat.bindProjectToChatPath(curPathNow, targetProjectId, { resetInjected: true });
    }
    ctx.syncPolicySelection(true);
    state.projectMismatchPrompt = null;
    replaySendAfterMismatch(prompt?.pill || null, prompt?.editor || null);
  }

  function confirmProjectMismatchKeepCurrent() {
    const prompt = state.projectMismatchPrompt;
    state.projectMismatchPrompt = null;
    replaySendAfterMismatch(prompt?.pill || null, prompt?.editor || null);
  }

  function isEventInsideComposer(event) {
    const pill = ctx.layout.getCachedFound()?.pill || findComposerPill(doc)?.pill || null;
    const editor = findComposerEditor(doc, pill);
    if (!editor) return false;
    const path = event?.composedPath?.() ?? (event?.target ? [event.target] : []);
    return path.some(
      (n) => n === editor || (editor.contains && typeof Node !== "undefined" && n instanceof Node && editor.contains(n))
    );
  }

  function isUserTypingInComposer(windowMs = 900) {
    if (state.isEditorComposing) {
      const now = Date.now();
      const pill = ctx.layout.getCachedFound()?.pill || findComposerPill(doc)?.pill || null;
      const editor = findComposerEditor(doc, pill);
      const editorAlive = Boolean(editor && editor.isConnected !== false);
      const activeEl = doc.activeElement;
      const hasActiveElProp = activeEl !== undefined;
      const editorFocused =
        editorAlive &&
        (!hasActiveElProp || Boolean(activeEl && (activeEl === editor || editor.contains?.(activeEl))));
      const editorEmpty = Boolean(editorAlive && isEditorEmptyForAutoActivate(editor));
      const idleMs =
        lastCompositionAt > 0
          ? now - lastCompositionAt
          : state.lastEditorInputAt > 0
            ? now - state.lastEditorInputAt
            : Infinity;
      if (!editorFocused || (editorEmpty && idleMs > 1500) || idleMs > 12000) {
        clearCompositionState();
      } else {
        return true;
      }
    } else {
      lastCompositionAt = 0;
    }
    if (!state.lastEditorInputAt) return false;
    return Date.now() - state.lastEditorInputAt < windowMs;
  }

  function isPopupMenuTriggerEl(elNode) {
    if (!(elNode instanceof Element)) return false;
    if (elNode.closest("a[href]")) return false;
    if (isSendButtonEl(elNode)) return false;
    const hasPopup = elNode.getAttribute("aria-haspopup");
    if (hasPopup === "menu" || hasPopup === "true" || hasPopup === "listbox") return true;
    const label = `${elNode.getAttribute("aria-label") || ""} ${elNode.getAttribute("title") || ""} ${elNode.getAttribute("data-tooltip") || ""}`;
    return /(?:More options|更多操作|更多选项)/i.test(label);
  }

  const onEditorInputCapture = (event) => {
    if (!isGenuineUserEvent(event)) return;
    if (isEventInsideComposer(event)) {
      state.lastEditorInputAt = Date.now();
      if ((event.type === "input" && event.isComposing === false) || event.type === "paste") {
        clearCompositionState();
      }
    }
  };

  const onCompositionStart = (event) => {
    if (!isGenuineUserEvent(event)) return;
    if (isEventInsideComposer(event)) {
      const now = Date.now();
      state.isEditorComposing = true;
      lastCompositionAt = now;
      state.lastEditorInputAt = now;
    }
  };

  const onCompositionUpdate = (event) => {
    if (!isGenuineUserEvent(event)) return;
    if (isEventInsideComposer(event)) {
      const now = Date.now();
      state.isEditorComposing = true;
      lastCompositionAt = now;
      state.lastEditorInputAt = now;
    }
  };

  const onCompositionEnd = (event) => {
    if (isAutomatedAction()) return;
    const wasComposing = Boolean(state.isEditorComposing);
    clearCompositionState();
    if (event?.isTrusted !== false && isEventInsideComposer(event)) {
      state.lastEditorInputAt = Date.now();
    }
    if (wasComposing && !state.autoActivateAttempted && !state.activatingConnector) {
      ctx.layout?.syncAnchors?.(false);
    }
  };

  const onFocusOut = (event) => {
    if (!state.isEditorComposing) return;
    const pill = ctx.layout.getCachedFound()?.pill || findComposerPill(doc)?.pill || null;
    const editor = findComposerEditor(doc, pill);
    const rel = event?.relatedTarget;
    if (rel && editor && (rel === editor || editor.contains?.(rel))) return;
    if (!editor || editor.isConnected === false || isEventInsideComposer(event)) {
      clearCompositionState();
      if (!state.autoActivateAttempted && !state.activatingConnector) {
        ctx.layout?.syncAnchors?.(false);
      }
    }
  };

  const isExternalPopupMenuOpen = () => {
    if (
      doc.querySelector(
        ".cdk-overlay-container [role='menu'], .cdk-overlay-container [role='listbox'], .cdk-overlay-container mat-option"
      )
    ) {
      return true;
    }
    for (const menuEl of doc.querySelectorAll('[role="menu"], [role="listbox"]')) {
      if (menuEl.closest?.('[data-gemini-bridge-host], [aria-hidden="true"], [hidden], [inert]')) continue;
      const rect = menuEl.getBoundingClientRect?.();
      if (rect && (rect.width === 0 || rect.height === 0)) continue;
      const st = typeof getComputedStyle === "function" ? getComputedStyle(menuEl) : null;
      if (st && (st.display === "none" || st.visibility === "hidden")) continue;
      return true;
    }
    return false;
  };

  const onCaptureKeyDown = (event) => {
    if (isGenuineUserEvent(event) && isEventInsideComposer(event)) {
      if (event.isComposing || event.key === "Process") {
        const now = Date.now();
        state.isEditorComposing = true;
        lastCompositionAt = now;
        state.lastEditorInputAt = now;
      } else {
        clearCompositionState();
        if (
          event.key !== "Shift" &&
          event.key !== "Control" &&
          event.key !== "Alt" &&
          event.key !== "Meta" &&
          event.key !== "Escape" &&
          event.key !== "Tab"
        ) {
          state.lastEditorInputAt = Date.now();
        }
      }
    }
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const path = event.composedPath?.() ?? [event.target];
      const pill = ctx.layout.getCachedFound()?.pill || findComposerPill(doc)?.pill || null;
      const editor = findComposerEditor(doc, pill);
      if (editor && path.some((n) => n === editor || (editor.contains && n instanceof Node && editor.contains(n)))) {
        const overlayMenuOpen = isExternalPopupMenuOpen();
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
    const pill = clickedBtn ? ctx.layout.getCachedFound()?.pill || findComposerPill(doc)?.pill || null : null;
    if (!clickedBtn || !pill?.contains(clickedBtn) || !isSendButtonEl(clickedBtn)) return;
    const editor = findComposerEditor(doc, pill);
    if (!editor) return;
    const res = prepareSendIntent(editor, event, { pill, trigger: "click" });
    if (res.blockedByMismatch) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    if (!res.injected) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    clearTimeout(autoSendTimer);
    autoSendTimer = setTimeout(() => {
      autoSendTimer = null;
      if (ctx.isDestroyed()) return;
      const curPill = ctx.layout.getCachedFound()?.pill || pill;
      const curEditor = findComposerEditor(doc, curPill);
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

  const onKeyDown = (event) => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const path = event.composedPath?.() ?? [event.target];
      const editor = findComposerEditor(doc, ctx.layout.getCachedFound()?.pill || null);
      if (editor && path.some((n) => n === editor || (editor.contains && n instanceof Node && editor.contains(n)))) {
        const overlayMenuOpen = isExternalPopupMenuOpen();
        if (!overlayMenuOpen && !isEditorEmptyForAutoActivate(editor)) {
          markSendIntent(editor, event);
        }
      }
      ctx.layout.scheduleTrack(620, true);
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const path = event.composedPath?.() ?? [event.target];
    if (path.some(isEditableElement)) return;
    if (event.key === "Escape") {
      if (state.allowMenuItemId) {
        state.allowMenuItemId = null;
        ctx.renderTop();
      } else if (state.quickProjMenuOpen) {
        state.quickProjMenuOpen = false;
        ctx.renderAll();
      } else if (state.usageMenuOpen) {
        state.usageMenuOpen = false;
        ctx.renderAll();
      } else if (state.projectMenuOpen) {
        state.projectMenuOpen = false;
        ctx.renderTop();
      } else if (state.workspaceAddForm) {
        if (!state.workspaceAddForm.submitting) {
          state.workspaceAddForm = null;
          ctx.renderAll();
        }
      } else if (state.riskConfirm) {
        state.riskConfirm = null;
        ctx.renderTop();
      } else if (state.connectorPicker) {
        state.connectorPicker = null;
        ctx.renderAll();
      } else if (state.projectMismatchPrompt) {
        state.projectMismatchPrompt = null;
        ctx.renderAll();
      } else if (state.drawerTab) {
        ctx.closeDrawerWithSmoothIsland();
      } else if (state.islandExpanded) {
        ctx.clearIslandHoverTimer();
        ctx.setIslandExpanded?.(false);
      }
    }
  };

  const onPageClick = (event) => {
    const target = event.target;
    if (target === topHost || target === bottomHost || topHost.contains(target) || bottomHost.contains(target)) {
      return;
    }
    ctx.onPageHide?.();
    const clickedBtn = !replayingSendClick && target instanceof Element ? target.closest("button") : null;
    const pill = clickedBtn ? ctx.layout.getCachedFound()?.pill || findComposerPill(doc)?.pill || null : null;
    if (clickedBtn && pill?.contains(clickedBtn) && isSendButtonEl(clickedBtn)) {
      const editor = findComposerEditor(doc, pill);
      if (editor) markSendIntent(editor, event);
    }
    if (state.allowMenuItemId || state.projectMenuOpen || state.quickProjMenuOpen || state.usageMenuOpen) {
      state.allowMenuItemId = null;
      state.projectMenuOpen = false;
      state.quickProjMenuOpen = false;
      state.usageMenuOpen = false;
      ctx.renderAll();
    }
    if (state.islandExpanded && !state.drawerTab) {
      ctx.clearIslandHoverTimer();
      ctx.setIslandExpanded?.(false);
    }
    const menuTrigger =
      isGenuineUserEvent(event) &&
      !state.modelLockPending &&
      target instanceof Element
        ? target.closest("[aria-haspopup='menu'], [aria-haspopup='true'], [aria-haspopup='listbox'], button, [role='button']")
        : null;
    if (menuTrigger && isPopupMenuTriggerEl(menuTrigger)) {
      state.lastUiMenuClickAt = Date.now();
    } else if (
      clickedBtn ||
      (target instanceof Element && target.closest("a, button, [role='button'], [role='menuitem'], [role='listitem']"))
    ) {
      ctx.layout.scheduleTrack(620, true);
    }
  };

  function attach() {
    if (attached) return;
    attached = true;
    doc.addEventListener("keydown", onCaptureKeyDown, true);
    doc.addEventListener("click", onCaptureClick, true);
    doc.addEventListener("input", onEditorInputCapture, true);
    doc.addEventListener("beforeinput", onEditorInputCapture, true);
    doc.addEventListener("paste", onEditorInputCapture, true);
    doc.addEventListener("compositionstart", onCompositionStart, true);
    doc.addEventListener("compositionupdate", onCompositionUpdate, true);
    doc.addEventListener("compositionend", onCompositionEnd, true);
    doc.addEventListener("focusout", onFocusOut, true);
    doc.addEventListener("keydown", onKeyDown);
    doc.addEventListener("click", onPageClick, true);
  }

  function detach() {
    if (!attached) return;
    attached = false;
    doc.removeEventListener("keydown", onCaptureKeyDown, true);
    doc.removeEventListener("click", onCaptureClick, true);
    doc.removeEventListener("input", onEditorInputCapture, true);
    doc.removeEventListener("beforeinput", onEditorInputCapture, true);
    doc.removeEventListener("paste", onEditorInputCapture, true);
    doc.removeEventListener("compositionstart", onCompositionStart, true);
    doc.removeEventListener("compositionupdate", onCompositionUpdate, true);
    doc.removeEventListener("compositionend", onCompositionEnd, true);
    doc.removeEventListener("focusout", onFocusOut, true);
    doc.removeEventListener("keydown", onKeyDown);
    doc.removeEventListener("click", onPageClick, true);
    clearTimeout(autoSendTimer);
    autoSendTimer = null;
  }

  return {
    attach,
    detach,
    isUserTypingInComposer,
    prepareSendIntent,
    confirmProjectMismatchSwitch,
    confirmProjectMismatchKeepCurrent,
    destroy: detach,
  };
}
