import { findComposerPill, isEditableElement, isHomeUrlPath } from "./dom_helpers.js";
import { createEditorAdapter } from "./editor_adapter.js";

export function createComposerEventsController(ctx) {
  const { doc, topHost, bottomHost, state } = ctx;
  const adapter = ctx.editorAdapter || createEditorAdapter({ doc });
  const lock = ctx.composerLock || null;

  let replayingSendClick = false;
  let replayingSendKey = false;
  let autoSendTimer = null;
  let lastHandledSendEvent = null;
  let lastCompositionAt = 0;
  let attached = false;

  const getPill = () => ctx.layout?.getCachedFound?.()?.pill || findComposerPill(doc)?.pill || null;
  const getEditor = (pill = getPill()) => adapter.findEditor(pill);
  const clearCompositionState = () => { state.isEditorComposing = false; lastCompositionAt = 0; };
  const isAutomatedAction = () => Boolean(ctx.automationGuard?.isAutomated?.() || state.activatingConnector || state.probingModel);
  const isGenuineUserEvent = (ev) => !isAutomatedAction() && ev?.isTrusted !== false;
  const isSendButtonEl = (btn) => adapter.isSendButtonEl(btn);
  const findSendButton = (pill) => adapter.findSendButton(pill);

  function checkProjectMismatch(editor, pill = null) {
    const curPathNow = location.pathname || "/";
    const isHome = isHomeUrlPath(curPathNow);
    const targetName = ctx.effectiveConnectorName();
    const hasMention = Boolean(editor && targetName && adapter.hasMentionChip(editor, targetName));
    const curDeactivated = isHome ? state.userDeactivatedHome : ctx.chat.isChatPathDeactivated(curPathNow);
    if (!editor || curDeactivated || (!hasMention && !ctx.isConnectorActiveNow()) || !(state.dashboard?.projects?.length > 1)) return null;
    const currentPid =
      state.selectedProjectId ||
      (isHome ? ctx.chat.getHomeProjectId() : ctx.chat.getBoundProjectForPath(curPathNow)) ||
      (state.dashboard.projects.find((p) => p.isDefault) ?? state.dashboard.projects[0])?.id || "";
    const mismatch = ctx.chat.detectProjectMismatch?.(adapter.getPlainText(editor), currentPid, state.dashboard.projects, targetName);
    if (!mismatch?.matchedProjects?.length) return null;
    return { currentProjectId: currentPid, matchedProjectIds: mismatch.matchedProjects.map((p) => p.id), reason: mismatch.reason, matchedTokens: mismatch.matchedTokens, editor, pill };
  }

  function showMismatchPrompt(prompt) {
    state.projectMismatchPrompt = prompt;
    ctx.appendWebTrace?.("project_mismatch_guard", { current: prompt.currentProjectId, matched: prompt.matchedProjectIds, reason: prompt.reason });
    ctx.renderAll();
  }

  function recordSendBookkeeping(editor, sourceEvent, { injected = false, trigger = "", sourcePath = null } = {}) {
    if (sourceEvent) lastHandledSendEvent = sourceEvent;
    const curPathNow = sourcePath || location.pathname || "/";
    const isHome = isHomeUrlPath(curPathNow);
    const targetName = ctx.effectiveConnectorName();
    const hasMention = Boolean(editor && targetName && adapter.hasMentionChip(editor, targetName));
    const curDeactivated = isHome ? state.userDeactivatedHome : ctx.chat.isChatPathDeactivated(curPathNow);
    state.projectMismatchPrompt = null;
    clearCompositionState();
    let deactivatedNew = false;
    if (isHome) {
      if (state.userDeactivatedHome && !hasMention) {
        state.pendingHomeActivatedAt = 0; state.pendingHomeSendAt = 0;
        state.pendingHomeDeactivatedTransferAt = Date.now();
        deactivatedNew = true;
      } else {
        const nowSend = Date.now();
        state.userDeactivatedHome = false; state.pendingHomeDeactivatedTransferAt = 0;
        state.pendingHomeSendAt = nowSend; state.pendingHomeActivatedAt = nowSend;
        state.recentHomeRedirectPath = ""; state.recentHomeRedirectAt = 0;
      }
    }
    state.pendingNextTurnActivate = true;
    state.turnSendAt = Date.now();
    lock?.bumpEpoch?.("turn_sent", { cooldownMs: 350 });
    ctx.recordWebConsentTurn?.(curPathNow, state.turnSendAt);
    ctx.activationFsm?.onTurnSent?.();
    ctx.modelLock?.onTurnSent?.();
    ctx.appendWebTrace?.("send_intent", { hasMention, isHome, injected, deactivatedNew, deactivated: curDeactivated, trigger, proj: state.selectedProjectId || "" });
    ctx.featureRegistry?.emit?.("onUserSend", { path: curPathNow, isHome, hasMention, injected, deactivatedNew });
  }

  const prepareSendIntent = (editor = null, sourceEvent = null, options = {}) => {
    if (sourceEvent && lastHandledSendEvent === sourceEvent) return { injected: false, blockedByMismatch: false };
    if (sourceEvent) lastHandledSendEvent = sourceEvent;
    if (editor) ctx.syncConnectorActiveState(true);
    if (!options?.skipMismatchCheck && editor) {
      const prompt = checkProjectMismatch(editor, options?.pill || null);
      if (prompt) { showMismatchPrompt(prompt); return { injected: false, blockedByMismatch: true }; }
    }
    state.projectMismatchPrompt = null;
    clearCompositionState();
    const injected = !options?.skipTagInject && editor ? Boolean(ctx.chat.maybeInjectProjectTagBeforeSend(editor)) : false;
    recordSendBookkeeping(editor, sourceEvent, { injected, trigger: options?.trigger || "" });
    return { injected, blockedByMismatch: false };
  };

  function triggerSendReplay(pill, editor, preferredBtn = null, allowEnterFallback = false) {
    const res = adapter.triggerSend({
      pillEl: pill,
      editor,
      preferredBtn,
      allowEnterFallback,
      onBeforeReplay: (via) => { if (via === "click") replayingSendClick = true; else replayingSendKey = true; },
      onAfterReplay: (via) => { if (via === "click") replayingSendClick = false; else replayingSendKey = false; },
    });
    if (res.sent) ctx.layout?.scheduleTrack?.(620, true);
    return res;
  }

  async function runPreemptedSendPipeline({ pill, editor, preferredBtn, allowEnterFallback, sourceEvent, trigger, sourcePath }) {
    const acq = await lock.acquireWithPreempt("send_pipeline", { reason: "send_preempt" });
    if (!acq.acquired) return;
    try {
      if ((location.pathname || "/") !== sourcePath || acq.lease.signal.aborted) return;
      const curPill = getPill() || (pill?.isConnected ? pill : null);
      const curEditor = getEditor(curPill) || (editor?.isConnected ? editor : null);
      if (acq.timedOutWait) {
        doc.documentElement?.removeAttribute?.("data-gb-activating-mention");
        if (curEditor) {
          const orphanInfo = state.activeAutoMountInsertInfo;
          if (orphanInfo?.insertedText) await adapter.revertPrefix(curEditor, orphanInfo, { waitMs: 36 });
          else if (/^@+$/.test(adapter.stripZeroWidth(adapter.getPlainText(curEditor)).trim())) {
            await adapter.revertPrefix(curEditor, { insertedText: "@", queryPrefix: "@", position: "start" }, { waitMs: 36 });
          }
        }
        state.activeAutoMountInsertInfo = null;
      }
      if (!curEditor || adapter.isEmpty(curEditor)) return;
      if ((location.pathname || "/") !== sourcePath || acq.lease.signal.aborted) return;
      ctx.syncConnectorActiveState(true);
      const prompt = checkProjectMismatch(curEditor, curPill);
      if (prompt) { showMismatchPrompt(prompt); return; }
      let injected = false;
      if (typeof ctx.chat?.needsProjectTagBeforeSend === "function") {
        const plan = ctx.chat.needsProjectTagBeforeSend(curEditor);
        if (plan?.needed) {
          recordSendBookkeeping(curEditor, sourceEvent, { injected: true, trigger, sourcePath });
          const tagRes = await ctx.chat.injectProjectTagAsync(curEditor, { plan, signal: acq.lease.signal });
          injected = Boolean(tagRes?.ok && !tagRes?.skipped);
          if (acq.lease.signal.aborted || (location.pathname || "/") !== sourcePath) return;
          triggerSendReplay(curPill, curEditor, preferredBtn, allowEnterFallback);
          return;
        }
      } else {
        injected = Boolean(ctx.chat?.maybeInjectProjectTagBeforeSend?.(curEditor));
      }
      recordSendBookkeeping(curEditor, sourceEvent, { injected, trigger, sourcePath });
      triggerSendReplay(curPill, curEditor, preferredBtn, allowEnterFallback);
    } finally {
      acq.lease.release();
    }
  }

  async function runDirectTagSendPipeline({ pill, editor, plan, preferredBtn, allowEnterFallback, sourceEvent, trigger, sourcePath }) {
    const acq = lock ? lock.tryAcquireSync("send_pipeline") : { acquired: true, lease: null };
    if (!acq.acquired) return;
    try {
      // 同步按发起路由记账（防止 await 期间 SPA 快速跳转导致 homeRedirect / consent turn 归属错乱）
      recordSendBookkeeping(editor, sourceEvent, { injected: true, trigger, sourcePath });
      await ctx.chat.injectProjectTagAsync(editor, { plan, signal: acq.lease?.signal });
      if (acq.lease?.signal?.aborted || (location.pathname || "/") !== sourcePath) return;
      const curPill = getPill() || (pill?.isConnected ? pill : null);
      const curEditor = getEditor(curPill) || (editor?.isConnected ? editor : null);
      if (curEditor && !adapter.isEmpty(curEditor)) triggerSendReplay(curPill, curEditor, preferredBtn, allowEnterFallback);
    } finally {
      acq.lease?.release();
    }
  }

  function scheduleReplaySend(savedPill = null, savedEditor = null, preferredBtn = null, allowEnterFallback = false, delayMs = 30) {
    clearTimeout(autoSendTimer);
    autoSendTimer = setTimeout(() => {
      autoSendTimer = null;
      if (ctx.isDestroyed()) return;
      const curPill = getPill() || (savedPill?.isConnected ? savedPill : null);
      const curEditor = getEditor(curPill) || (savedEditor?.isConnected ? savedEditor : null);
      if (!curEditor || adapter.isEmpty(curEditor)) return;
      const pendingTag = state.lastInjectedTagInfo;
      if (pendingTag && typeof ctx.chat?.hasProjectOrSessionTag === "function") {
        const landed = ctx.chat.hasProjectOrSessionTag(adapter.getPlainText(curEditor));
        if (!landed && Array.isArray(pendingTag.methodsRemaining) && pendingTag.methodsRemaining.length > 0) {
          const nextMethod = pendingTag.methodsRemaining.shift();
          pendingTag.lastMethod = nextMethod;
          ctx.chat.applyTagInsertMethod?.(curEditor, pendingTag.insertText, nextMethod);
          scheduleReplaySend(curPill, curEditor, preferredBtn, allowEnterFallback, 50);
          return;
        }
        if (landed && pendingTag.lastMethod) state.workingTagMethod = pendingTag.lastMethod;
        ctx.appendWebTrace?.("tag_insert_result", { ok: landed, method: pendingTag.lastMethod || "", textLen: adapter.getPlainText(curEditor).length });
        state.lastInjectedTagInfo = null;
      }
      triggerSendReplay(curPill, curEditor, preferredBtn, allowEnterFallback);
    }, delayMs);
  }

  function replaySendAfterMismatch(savedPill = null, savedEditor = null) {
    const curPill = savedPill?.isConnected ? savedPill : getPill();
    const curEditor = savedEditor?.isConnected ? savedEditor : getEditor(curPill);
    const sourcePath = location.pathname || "/";
    if (!curEditor) { ctx.renderAll(); return; }
    if (typeof ctx.chat?.injectProjectTagAsync === "function" && typeof ctx.chat?.needsProjectTagBeforeSend === "function") {
      const plan = ctx.chat.needsProjectTagBeforeSend(curEditor);
      if (plan?.needed) {
        const start = () => runDirectTagSendPipeline({ pill: curPill, editor: curEditor, plan, preferredBtn: null, allowEnterFallback: false, sourceEvent: null, trigger: "mismatch_confirm", sourcePath });
        if (lock?.isLocked?.()) {
          lock.acquireWithPreempt("send_pipeline", { reason: "send_preempt" }).then((acq) => {
            if (!acq.acquired) return;
            recordSendBookkeeping(curEditor, null, { injected: true, trigger: "mismatch_confirm", sourcePath });
            ctx.chat.injectProjectTagAsync(curEditor, { plan, signal: acq.lease.signal }).then(() => {
              ctx.renderAll();
              if (acq.lease.signal.aborted || (location.pathname || "/") !== sourcePath) return;
              if (!adapter.isEmpty(curEditor) && findSendButton(curPill)) triggerSendReplay(curPill, curEditor, null, false);
            }).finally(() => acq.lease.release());
          });
        } else {
          start().then(() => ctx.renderAll());
        }
        return;
      }
    }
    prepareSendIntent(curEditor, null, { skipMismatchCheck: true, pill: curPill });
    ctx.renderAll();
    clearTimeout(autoSendTimer);
    autoSendTimer = setTimeout(() => {
      autoSendTimer = null;
      if (ctx.isDestroyed()) return;
      const latestPill = getPill() || curPill, latestEditor = getEditor(latestPill) || curEditor;
      if (!latestEditor || adapter.isEmpty(latestEditor)) return;
      if (!findSendButton(latestPill)) { ctx.showToast("已确认项目，请按回车或点击发送", "ok"); return; }
      triggerSendReplay(latestPill, latestEditor, null, false);
    }, 24);
  }

  function confirmProjectMismatchSwitch(targetProjectId) {
    const dash = state.dashboard;
    if (!dash || !Array.isArray(dash.projects) || !dash.projects.some((p) => p.id === targetProjectId)) {
      state.projectMismatchPrompt = null; ctx.renderAll(); return;
    }
    const prompt = state.projectMismatchPrompt, curPathNow = location.pathname || "/";
    state.selectedProjectId = targetProjectId;
    ctx.chat.setHomeProjectId(targetProjectId);
    if (!isHomeUrlPath(curPathNow)) ctx.chat.bindProjectToChatPath(curPathNow, targetProjectId, { resetInjected: true });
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
    const editor = getEditor();
    if (!editor) return false;
    return (event?.composedPath?.() ?? (event?.target ? [event.target] : []))
      .some((n) => n === editor || (editor.contains && typeof Node !== "undefined" && n instanceof Node && editor.contains(n)));
  }

  function isUserTypingInComposer(windowMs = 900) {
    if (state.isEditorComposing) {
      const now = Date.now(), editor = getEditor(), alive = Boolean(editor && editor.isConnected !== false);
      const activeEl = doc.activeElement;
      const focused = alive && (activeEl === undefined || Boolean(activeEl && (activeEl === editor || editor.contains?.(activeEl))));
      const idleMs = lastCompositionAt > 0 ? now - lastCompositionAt : state.lastEditorInputAt > 0 ? now - state.lastEditorInputAt : Infinity;
      if (!focused || (alive && adapter.isEmpty(editor) && idleMs > 1500) || idleMs > 12000) clearCompositionState();
      else return true;
    } else lastCompositionAt = 0;
    return Boolean(state.lastEditorInputAt && Date.now() - state.lastEditorInputAt < windowMs);
  }

  const isMenuElVisible = (menuEl) => {
    if (!menuEl || menuEl.isConnected === false || menuEl.closest?.('[data-gemini-bridge-host], [aria-hidden="true"], [hidden], [inert]')) return false;
    const rect = menuEl.getBoundingClientRect?.();
    if (rect && typeof window !== "undefined" && window.innerWidth > 0 && (rect.width === 0 || rect.height === 0)) return false;
    const st = typeof getComputedStyle === "function" ? getComputedStyle(menuEl) : null;
    return !(st && (st.display === "none" || st.visibility === "hidden" || st.opacity === "0"));
  };
  const isExternalPopupMenuOpen = () => {
    for (const el of doc.querySelectorAll(".cdk-overlay-container [role='menu'], .cdk-overlay-container [role='listbox'], .cdk-overlay-container mat-option, [role='menu'], [role='listbox']")) {
      if (isMenuElVisible(el)) return true;
    }
    return false;
  };

  function handleSendDecision(event, { pill, editor, preferredBtn, allowEnterFallback, trigger }) {
    if (event && lastHandledSendEvent === event) return;
    const sourcePath = location.pathname || "/";
    // 4. send_pipeline 持锁（连敲 Enter / 连点发送）防重复发送
    if (lock?.getHolder?.() === "send_pipeline" || autoSendTimer) {
      event.preventDefault?.(); event.stopImmediatePropagation?.(); return;
    }
    // 5. 【分支 A】锁被 auto_mount / manual_* 持有：同步拦住 + 异步抢占清理 + 注入/重放
    if (lock?.isLocked?.()) {
      event.preventDefault?.(); event.stopImmediatePropagation?.();
      lastHandledSendEvent = event;
      const cleanBody = adapter.stripZeroWidth(adapter.getPlainText(editor)).replace(/^@+/, "").trim();
      if (isHomeUrlPath(sourcePath) && state.userDeactivatedHome && cleanBody && !adapter.hasMentionChip(editor, ctx.effectiveConnectorName())) {
        state.pendingHomeActivatedAt = 0; state.pendingHomeSendAt = 0;
        state.pendingHomeDeactivatedTransferAt = Date.now();
      }
      runPreemptedSendPipeline({ pill, editor, preferredBtn, allowEnterFallback, sourceEvent: event, trigger, sourcePath });
      return;
    }
    // 6. 【分支 B】锁空闲（常态零延迟主路径）
    ctx.syncConnectorActiveState(true);
    const mismatch = checkProjectMismatch(editor, pill);
    if (mismatch) {
      event.preventDefault?.(); event.stopImmediatePropagation?.();
      lastHandledSendEvent = event;
      showMismatchPrompt(mismatch); // 不持锁，避免用户思考超时
      return;
    }
    if (typeof ctx.chat?.needsProjectTagBeforeSend === "function") {
      const plan = ctx.chat.needsProjectTagBeforeSend(editor);
      if (plan?.syncedTicket && plan.norm) state.sessionTicketInjected[plan.norm] = plan.syncedTicket;
      if (!plan?.needed) {
        // 无需注入：不调 preventDefault，0ms 零拦截直通原生发送
        recordSendBookkeeping(editor, event, { injected: false, trigger, sourcePath });
        return;
      }
      event.preventDefault?.(); event.stopImmediatePropagation?.();
      lastHandledSendEvent = event;
      runDirectTagSendPipeline({ pill, editor, plan, preferredBtn, allowEnterFallback, sourceEvent: event, trigger, sourcePath });
      return;
    }
    // 兼容旧式单测桩（无 needsProjectTagBeforeSend）
    const res = prepareSendIntent(editor, event, { pill, trigger, skipMismatchCheck: true });
    if (res.injected) {
      event.preventDefault?.(); event.stopImmediatePropagation?.();
      scheduleReplaySend(pill, editor, preferredBtn, allowEnterFallback, state.lastInjectedTagInfo ? 50 : 30);
    }
  }

  const onEditorInputCapture = (event) => {
    if (!isGenuineUserEvent(event) || !isEventInsideComposer(event)) return;
    state.lastEditorInputAt = Date.now();
    if ((event.type === "input" && event.isComposing === false) || event.type === "paste") clearCompositionState();
  };
  const onCompositionMark = (event) => {
    if (!isGenuineUserEvent(event) || !isEventInsideComposer(event)) return;
    const now = Date.now(); state.isEditorComposing = true; lastCompositionAt = now; state.lastEditorInputAt = now;
  };
  const onCompositionEnd = (event) => {
    if (isAutomatedAction()) return;
    const was = Boolean(state.isEditorComposing); clearCompositionState();
    if (event?.isTrusted !== false && isEventInsideComposer(event)) state.lastEditorInputAt = Date.now();
    if (was && !state.autoActivateAttempted && !state.activatingConnector) ctx.layout?.syncAnchors?.(false);
  };
  const onFocusOut = (event) => {
    if (!state.isEditorComposing) return;
    const editor = getEditor(), rel = event?.relatedTarget;
    if (rel && editor && (rel === editor || editor.contains?.(rel))) return;
    if (!editor || editor.isConnected === false || isEventInsideComposer(event)) {
      clearCompositionState();
      if (!state.autoActivateAttempted && !state.activatingConnector) ctx.layout?.syncAnchors?.(false);
    }
  };

  const onCaptureKeyDown = (event) => {
    if (replayingSendKey) return;
    const inside = isEventInsideComposer(event);
    // 2. IME 合成态直接放行（零干预）
    if (event.isComposing || event.key === "Process") {
      if (isGenuineUserEvent(event) && inside) { const now = Date.now(); state.isEditorComposing = true; lastCompositionAt = now; state.lastEditorInputAt = now; }
      return;
    }
    if (event.key !== "Enter") {
      if (isGenuineUserEvent(event) && inside) {
        clearCompositionState();
        if (!["Shift", "Control", "Alt", "Meta", "Escape", "Tab"].includes(event.key)) state.lastEditorInputAt = Date.now();
      }
      return;
    }
    if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || state.isEditorComposing) return;
    const pill = getPill(), editor = getEditor(pill);
    if (!editor || !(event.composedPath?.() ?? [event.target]).some((n) => n === editor || (editor.contains && n instanceof Node && editor.contains(n)))) return;
    // 3. 外部弹层检测：仅当 holder !== "auto_mount" 时放行；auto_mount 隐身打开的 @ 菜单继续向下抢占
    if (isExternalPopupMenuOpen() && lock?.getHolder?.() !== "auto_mount") return;
    if (adapter.isEmpty(editor) && !findSendButton(pill) && lock?.getHolder?.() !== "auto_mount") return;
    handleSendDecision(event, { pill, editor, preferredBtn: null, allowEnterFallback: true, trigger: "keydown" });
  };

  const onCaptureClick = (event) => {
    if (replayingSendClick || event.button !== 0) return;
    const clickedBtn = event.target instanceof Element ? event.target.closest("button") : null;
    const pill = clickedBtn ? getPill() : null;
    if (!clickedBtn || !pill?.contains(clickedBtn) || !isSendButtonEl(clickedBtn)) return;
    const editor = getEditor(pill);
    if (!editor) return;
    handleSendDecision(event, { pill, editor, preferredBtn: clickedBtn, allowEnterFallback: false, trigger: "click" });
  };

  const onKeyDown = (event) => {
    if (replayingSendKey) return;
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const editor = getEditor();
      if (editor && (event.composedPath?.() ?? [event.target]).some((n) => n === editor || (editor.contains && n instanceof Node && editor.contains(n)))) {
        if (!isExternalPopupMenuOpen() && !adapter.isEmpty(editor) && lastHandledSendEvent !== event) prepareSendIntent(editor, event);
      }
      ctx.layout.scheduleTrack(620, true);
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.key !== "Escape") return;
    if ((event.composedPath?.() ?? [event.target]).some(isEditableElement)) return;
    if (state.allowMenuItemId) { state.allowMenuItemId = null; ctx.renderTop(); }
    else if (state.quickProjMenuOpen) { state.quickProjMenuOpen = false; ctx.renderAll(); }
    else if (state.usageMenuOpen) { state.usageMenuOpen = false; ctx.renderAll(); }
    else if (state.projectMenuOpen) { state.projectMenuOpen = false; ctx.renderTop(); }
    else if (state.workspaceAddForm) { if (!state.workspaceAddForm.submitting) { state.workspaceAddForm = null; ctx.renderAll(); } }
    else if (state.riskConfirm) { state.riskConfirm = null; ctx.renderTop(); }
    else if (state.connectorPicker) { state.connectorPicker = null; ctx.renderAll(); }
    else if (state.projectMismatchPrompt) { state.projectMismatchPrompt = null; ctx.renderAll(); }
    else if (state.drawerTab) ctx.closeDrawerWithSmoothIsland();
    else if (state.islandExpanded) { ctx.clearIslandHoverTimer(); ctx.setIslandExpanded?.(false); }
  };

  const onPageClick = (event) => {
    const target = event.target;
    if (target === topHost || target === bottomHost || topHost.contains(target) || bottomHost.contains(target)) return;
    ctx.onPageHide?.();
    const clickedBtn = !replayingSendClick && target instanceof Element ? target.closest("button") : null;
    const pill = clickedBtn ? getPill() : null;
    if (clickedBtn && pill?.contains(clickedBtn) && isSendButtonEl(clickedBtn) && lastHandledSendEvent !== event) {
      const editor = getEditor(pill); if (editor) prepareSendIntent(editor, event);
    }
    if (state.allowMenuItemId || state.projectMenuOpen || state.quickProjMenuOpen || state.usageMenuOpen) {
      state.allowMenuItemId = null; state.projectMenuOpen = false; state.quickProjMenuOpen = false; state.usageMenuOpen = false; ctx.renderAll();
    }
    if (state.islandExpanded && !state.drawerTab) { ctx.clearIslandHoverTimer(); ctx.setIslandExpanded?.(false); }
    const menuTrigger = isGenuineUserEvent(event) && !state.modelLockPending && target instanceof Element
      ? target.closest("[aria-haspopup='menu'], [aria-haspopup='true'], [aria-haspopup='listbox'], button, [role='button']") : null;
    if (menuTrigger && !menuTrigger.closest("a[href]") && !isSendButtonEl(menuTrigger)) {
      const hasPopup = menuTrigger.getAttribute("aria-haspopup");
      const label = `${menuTrigger.getAttribute("aria-label") || ""} ${menuTrigger.getAttribute("title") || ""} ${menuTrigger.getAttribute("data-tooltip") || ""}`;
      if (hasPopup === "menu" || hasPopup === "true" || hasPopup === "listbox" || /(?:More options|更多操作|更多选项)/i.test(label)) {
        state.lastUiMenuClickAt = Date.now();
        return;
      }
    }
    if (clickedBtn || (target instanceof Element && target.closest("a, button, [role='button'], [role='menuitem'], [role='listitem']"))) {
      ctx.layout.scheduleTrack(620, true);
    }
  };

  const listeners = [
    ["keydown", onCaptureKeyDown, true], ["click", onCaptureClick, true],
    ["input", onEditorInputCapture, true], ["beforeinput", onEditorInputCapture, true], ["paste", onEditorInputCapture, true],
    ["compositionstart", onCompositionMark, true], ["compositionupdate", onCompositionMark, true],
    ["compositionend", onCompositionEnd, true], ["focusout", onFocusOut, true],
    ["keydown", onKeyDown, false], ["click", onPageClick, true],
  ];
  function attach() { if (attached) return; attached = true; for (const [t, f, c] of listeners) doc.addEventListener(t, f, c); }
  function detach() { if (!attached) return; attached = false; for (const [t, f, c] of listeners) doc.removeEventListener(t, f, c); clearTimeout(autoSendTimer); autoSendTimer = null; }

  return { attach, detach, isUserTypingInComposer, prepareSendIntent, confirmProjectMismatchSwitch, confirmProjectMismatchKeepCurrent, destroy: detach };
}
