// Gemini 网页模型与思考等级探测器 +「全会话」自动锁定与防官方切走控制器
// - 首次未缓存或点「读取模型」时，静默读取模型列表与「思考等级」子菜单选项并写入 chrome.storage.local；
// - 开启锁定开关后，在空白首页、新会话、历史会话以及每轮回复结束后均自动比对并按需切回目标模型与思考等级；
// - 仅使用标准 .click()（绝不留悬空 pointerdown，避免触发元素周期表长按弹窗）；
// - 一旦用户在当前会话手动切换过模型/思考等级，则当前会话不再强行干预；
// - 若目标模型因限流/额度紧张在菜单中不可选，则本轮暂停重试并弹一次轻提示，等下轮发消息或切会话再试。

import {
  isHomeUrlPath,
  hasVisibleChatTurn,
  isVisibleRect,
  findComposerPill,
  findModesInfo,
  detectSelectedChatMode,
  buttonCleanText,
} from "./dom_helpers.js";
import { createAutomationGuard } from "./automation_guard.js";
import {
  normalizeChatModeTarget,
  safeInstantClick,
  safeTapClick,
  sendEscape,
  doesModelMatch,
  findModelOptionMatch,
  findModelMenuButton,
  readCurrentModelFromButton,
  readCurrentThinkingFromButton,
  findAllOpenModelMenuPanels,
  findOpenModelMenuPanel,
  extractModelOptionsFromPanel,
  findThinkingTriggerInPanel,
  extractThinkingOptionsFromPanel,
} from "./model_menu_dom.js";

export {
  doesModelMatch,
  findModelOptionMatch,
  findModelMenuButton,
  readCurrentModelFromButton,
  readCurrentThinkingFromButton,
  findAllOpenModelMenuPanels,
  findOpenModelMenuPanel,
  extractModelOptionsFromPanel,
};

export function createModelLockController(ctx) {
  const { doc, transport, state } = ctx;

  let config = {
    enabled: false,
    target: "",
    availableModels: [],
    currentModel: "",
    thinkingTarget: "",
    availableThinkingLevels: [],
    currentThinkingLevel: "",
    chatModeTarget: "",
  };
  let configReady = typeof transport.getModelLockConfig !== "function";
  let unsubStorage = null;

  let busy = false;
  let hasProbedThisLoad = false;
  let initialSeenAt = 0;
  let homeEpochEnteredAt = 0;
  let routeEnteredAt = 0;
  let lastRoutePath = location.pathname || "/";
  let checkedThisHomeEpoch = false;
  let checkedThinkingThisRoute = false;
  let autoCheckAttempts = 0;
  let lastAutoCheckAt = 0;
  let userManuallyPickedModel = false;
  const manualOverridePaths = new Set();
  let pausedUntilNextTurn = false;
  let lastTurnSentAt = 0;
  let checkedChatModeThisHomeEpoch = false;
  let chatModeAttempts = 0;
  let lastChatModeAttemptAt = 0;
  let userManuallyPickedChatMode = false;
  let chatModeVerifyTimer = null;
  let switchedChatModeThisEpoch = false;
  let prevHadVisibleChatTurn = false;
  let destroyed = false;
  const verifiedThinking = { chatMode: "", modelKey: "", thinkingTarget: "", verifiedAt: 0 };
  const invalidateThinkingCache = () => {
    verifiedThinking.verifiedAt = 0;
  };
  const guard = ctx.automationGuard || createAutomationGuard();

  function markManualOverrideForPath(path) {
    const clean = String(path || "").trim();
    if (!clean || isHomeUrlPath(clean)) return;
    manualOverridePaths.add(clean);
    while (manualOverridePaths.size > 60) {
      manualOverridePaths.delete(manualOverridePaths.values().next().value);
    }
  }

  function isManuallyOverridden(curPath, onBlankHome) {
    if (onBlankHome) return userManuallyPickedModel;
    if (isHomeUrlPath(curPath)) return userManuallyPickedModel;
    return manualOverridePaths.has(curPath);
  }

  function isPageGenerating() {
    if (typeof ctx.mcpActivity?.isGeminiGenerating === "function") {
      return Boolean(ctx.mcpActivity.isGeminiGenerating());
    }
    for (const sel of [
      'button[aria-label*="Stop" i]',
      'button[aria-label*="停止"]',
      'model-response[aria-busy="true"]',
      '[data-test-id="model-response"][aria-busy="true"]',
      '[data-test-id="model-response"][data-turn-status="streaming"]',
    ]) {
      const node = doc.querySelector?.(sel);
      if (node && isVisibleRect(node.getBoundingClientRect?.(), 8, 8)) return true;
    }
    return false;
  }

  function isUserTypingOrComposing() {
    if (state.isEditorComposing) return true;
    if (typeof ctx.isUserTypingInComposer === "function" && ctx.isUserTypingInComposer(1200)) {
      return true;
    }
    return false;
  }

  function readCurrentChatMode() {
    const pillRect = findComposerPill(doc)?.pill?.getBoundingClientRect?.() || null;
    const modes = findModesInfo(doc, pillRect);
    if (!modes?.chatBtn || !modes?.taskBtn) return "";
    return detectSelectedChatMode(modes.chatBtn, modes.taskBtn, modes.container);
  }

  function syncModelLockPending(onBlankHome = null, now = Date.now(), didSwitch = false) {
    const curPath = location.pathname || "/";
    const blankHome =
      onBlankHome !== null ? Boolean(onBlankHome) : isHomeUrlPath(curPath) && !hasVisibleChatTurn(doc);
    const pageStillLoading = Boolean(doc.readyState && doc.readyState !== "complete");
    const budgetMs = pageStillLoading ? 12000 : 5000;
    const withinBudget = !homeEpochEnteredAt || now - homeEpochEnteredAt < budgetMs;
    const chatModePending = Boolean(
      config.chatModeTarget && !checkedChatModeThisHomeEpoch && !userManuallyPickedChatMode
    );
    const modelOrThinkingPending = Boolean(
      config.enabled && (config.target || config.thinkingTarget) && !checkedThisHomeEpoch && !userManuallyPickedModel
    );
    const nextPending = Boolean(
      !destroyed && blankHome && withinBudget && (!configReady || chatModePending || modelOrThinkingPending)
    );
    const prevPending = Boolean(state.modelLockPending);
    state.modelLockPending = nextPending;
    if (!destroyed && !nextPending && !guard.isAutomated() && !state.probingModel && !state.activatingConnector && (prevPending || didSwitch)) {
      if (didSwitch && blankHome && !ctx.isConnectorActiveNow?.() && !state.userDeactivatedHome) {
        state.autoActivateAttempted = false;
      }
      ctx.activationFsm?.onModelLockSettled?.(didSwitch);
      if (!state.autoActivateAttempted) ctx.layout?.syncAnchors?.(false);
    }
    return nextPending;
  }
  syncModelLockPending(null, Date.now());

  function syncStringField(key, setterName, val) {
    const cleaned = String(val || "").trim();
    if (!cleaned || cleaned === config[key]) return;
    config[key] = cleaned;
    if (typeof transport[setterName] === "function") {
      Promise.resolve(transport[setterName](cleaned)).catch(() => {});
    }
  }

  function syncListField(key, setterName, list) {
    const clean = [];
    const seen = new Set();
    for (const n of list || []) {
      const s = String(n || "").trim();
      if (!s) continue;
      const k = s.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      clean.push(s);
    }
    if (clean.length === 0) return;
    if (JSON.stringify(config[key]) === JSON.stringify(clean)) return;
    config[key] = clean;
    if (typeof transport[setterName] === "function") {
      Promise.resolve(transport[setterName](clean)).catch(() => {});
    }
  }

  function applyConfigPatch(src) {
    if (!src || typeof src !== "object") return;
    if (Object.prototype.hasOwnProperty.call(src, "enabled")) config.enabled = Boolean(src.enabled);
    for (const k of ["target", "currentModel", "thinkingTarget", "currentThinkingLevel"]) {
      if (Object.prototype.hasOwnProperty.call(src, k)) config[k] = String(src[k] || "").trim();
    }
    for (const k of ["availableModels", "availableThinkingLevels"]) {
      if (Object.prototype.hasOwnProperty.call(src, k) && Array.isArray(src[k])) config[k] = src[k];
    }
    if (Object.prototype.hasOwnProperty.call(src, "chatModeTarget")) {
      config.chatModeTarget = normalizeChatModeTarget(src.chatModeTarget);
    }
  }

  if (typeof transport.getModelLockConfig === "function") {
    Promise.resolve(transport.getModelLockConfig())
      .then((res) => {
        if (destroyed) return;
        applyConfigPatch(res);
        configReady = true;
        onRouteOrDomTick();
      })
      .catch(() => {
        configReady = true;
      });
  }

  if (typeof transport.onModelLockConfigChange === "function") {
    unsubStorage = transport.onModelLockConfigChange((next) => {
      if (destroyed || !next || typeof next !== "object") return;
      const prevEnabled = config.enabled;
      const prevTarget = config.target;
      const prevThinkingTarget = config.thinkingTarget;
      const prevChatModeTarget = config.chatModeTarget;
      applyConfigPatch(next);
      if (
        config.enabled !== prevEnabled ||
        config.target !== prevTarget ||
        config.thinkingTarget !== prevThinkingTarget ||
        config.chatModeTarget !== prevChatModeTarget
      ) {
        invalidateThinkingCache();
      }
      const chatModeChanged = Boolean(config.chatModeTarget && config.chatModeTarget !== prevChatModeTarget);
      const modelLockChanged = Boolean(
        (config.enabled && !prevEnabled) ||
          (config.enabled && (config.target !== prevTarget || config.thinkingTarget !== prevThinkingTarget))
      );
      if (chatModeChanged || modelLockChanged) {
        const curPath = location.pathname || "/";
        const blankHomeNow = isHomeUrlPath(curPath) && !hasVisibleChatTurn(doc);
        if (blankHomeNow && chatModeChanged) {
          checkedChatModeThisHomeEpoch = false;
          chatModeAttempts = 0;
          lastChatModeAttemptAt = 0;
          userManuallyPickedChatMode = false;
        }
        if (modelLockChanged) {
          manualOverridePaths.delete(curPath);
          if (!isManuallyOverridden(curPath, blankHomeNow)) {
            checkedThisHomeEpoch = false;
            checkedThinkingThisRoute = false;
            pausedUntilNextTurn = false;
            autoCheckAttempts = 0;
            lastAutoCheckAt = 0;
          }
        }
        if (blankHomeNow || modelLockChanged) {
          onRouteOrDomTick();
        }
      }
    });
  }

  function hasAnyForeignOverlayOpen(btn) {
    const openMenu = doc.querySelector(
      '.cdk-overlay-container [role="menu"], .cdk-overlay-container [role="listbox"], .cdk-overlay-container .mat-mdc-menu-panel'
    );
    if (!openMenu) return false;
    const modelPanel = findOpenModelMenuPanel(doc, btn);
    if (modelPanel && (openMenu === modelPanel || modelPanel.contains(openMenu) || openMenu.contains(modelPanel))) {
      return false;
    }
    return true;
  }

  async function closeModelMenuSilently(btn) {
    sendEscape(doc);
    const deadline = Date.now() + 200;
    while (Date.now() < deadline) {
      if (!findOpenModelMenuPanel(doc, btn) && btn?.getAttribute?.("aria-expanded") !== "true") {
        return;
      }
      await new Promise((r) => setTimeout(r, 16));
    }
    if (findOpenModelMenuPanel(doc, btn) || btn?.getAttribute?.("aria-expanded") === "true") {
      const backdrop = doc.querySelector(".cdk-overlay-backdrop");
      if (backdrop) backdrop.click?.();
      else safeInstantClick(btn);
      await new Promise((r) => setTimeout(r, 40));
    }
  }

  async function trySwitchPeriodicToListView(panel) {
    if (!panel) return false;
    const isPeriodic =
      panel.classList?.contains("periodic-compact") ||
      Boolean(panel.querySelector?.(".periodic-compact-container"));
    if (!isPeriodic) return false;
    for (const b of panel.querySelectorAll?.("button, [role='button']") ?? []) {
      const txt = (b.innerText || b.textContent || b.getAttribute?.("aria-label") || "").replace(/\s+/g, " ").trim();
      if (/^(?:list\s*view|列表视图)$/i.test(txt)) {
        safeInstantClick(b);
        return true;
      }
    }
    return false;
  }

  async function waitForMainMenuOptions(btn) {
    safeInstantClick(btn);
    let options = [];
    let clickedListView = false;
    const deadline1 = Date.now() + 420;
    while (Date.now() < deadline1) {
      if (destroyed) break;
      const panel = findOpenModelMenuPanel(doc, btn);
      if (panel) {
        if (!clickedListView && (await trySwitchPeriodicToListView(panel))) {
          clickedListView = true;
          await new Promise((r) => setTimeout(r, 60));
          continue;
        }
        options = extractModelOptionsFromPanel(panel);
        if (options.length > 0) return { panel, options };
      }
      await new Promise((r) => setTimeout(r, 20));
    }

    if (!findOpenModelMenuPanel(doc, btn)) {
      safeTapClick(btn);
      const deadline2 = Date.now() + 650;
      while (Date.now() < deadline2) {
        if (destroyed) break;
        const panel = findOpenModelMenuPanel(doc, btn);
        if (panel) {
          if (!clickedListView && (await trySwitchPeriodicToListView(panel))) {
            clickedListView = true;
            await new Promise((r) => setTimeout(r, 60));
            continue;
          }
          options = extractModelOptionsFromPanel(panel);
          if (options.length > 0) return { panel, options };
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    return { panel: findOpenModelMenuPanel(doc, btn), options };
  }

  async function openThinkingSubmenuAndCollect(btn, thinkingTriggerEl, prevModelSig, mainPanel = null) {
    safeInstantClick(thinkingTriggerEl);
    const startedAt = Date.now();
    const deadline = startedAt + 650;
    let didHoverFallback = false;
    while (Date.now() < deadline) {
      if (destroyed) break;
      const panelsNow = findAllOpenModelMenuPanels(doc, btn, thinkingTriggerEl);
      // 优先检查新弹出的独立子菜单面板（非主菜单），再检查原地替换的嵌套面板
      const ordered = [
        ...panelsNow.filter((p) => mainPanel && p !== mainPanel),
        ...panelsNow.filter((p) => !mainPanel || p === mainPanel),
      ];
      for (const panelNow of ordered) {
        const isSeparatePanel = Boolean(mainPanel && panelNow !== mainPanel);
        const hasNestedBar = Boolean(panelNow.querySelector?.(".nested-mode-title-bar"));
        // 若仍停留在主菜单且「思考等级」入口还在，说明飞出式子菜单尚未弹出/切换，不能误把主菜单当子菜单
        if (!isSeparatePanel && !hasNestedBar && findThinkingTriggerInPanel(panelNow)) {
          continue;
        }
        const subOpts = extractThinkingOptionsFromPanel(panelNow);
        const subSig = subOpts.map((o) => o.name).join("|");
        if (subOpts.length > 0 && (isSeparatePanel || hasNestedBar || (subSig && subSig !== prevModelSig))) {
          return { panel: panelNow, options: subOpts };
        }
      }
      if (!didHoverFallback && Date.now() - startedAt >= 220) {
        didHoverFallback = true;
        try {
          const opts = { bubbles: true, cancelable: false, composed: true };
          if (typeof globalThis.PointerEvent === "function") {
            thinkingTriggerEl?.dispatchEvent?.(new globalThis.PointerEvent("pointerenter", opts));
          }
          if (typeof globalThis.MouseEvent === "function") {
            thinkingTriggerEl?.dispatchEvent?.(new globalThis.MouseEvent("mouseenter", opts));
          }
        } catch {}
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    return { panel: null, options: [] };
  }

  const baseMenuRes = (ok = false, curM = config.currentModel, curT = config.currentThinkingLevel, extra = {}) => ({
    ok,
    availableModels: config.availableModels,
    currentModel: curM,
    availableThinkingLevels: config.availableThinkingLevels,
    currentThinkingLevel: curT,
    ...extra,
  });

  async function waitPanelClosed(btn, ms = 320) {
    const closeDeadline = Date.now() + ms;
    while (Date.now() < closeDeadline) {
      if (!findOpenModelMenuPanel(doc, btn)) break;
      await new Promise((r) => setTimeout(r, 16));
    }
  }

  function runMenuAction({ switchToTarget = "", switchThinkingTarget = "", probeThinking = false } = {}) {
    return guard.runAutomated("model_lock", async () => {
      if (busy || destroyed || state.activatingConnector) return baseMenuRes(false);
      const btn = findModelMenuButton(doc);
      if (!btn) return baseMenuRes(false);

      const currentBefore = readCurrentModelFromButton(btn);
      if (currentBefore) syncStringField("currentModel", "setCurrentModel", currentBefore);
      const thinkingBtnBefore = readCurrentThinkingFromButton(btn);
      if (thinkingBtnBefore) syncStringField("currentThinkingLevel", "setCurrentThinkingLevel", thinkingBtnBefore);

      if (hasAnyForeignOverlayOpen(btn)) {
        return baseMenuRes(false, currentBefore || config.currentModel, thinkingBtnBefore || config.currentThinkingLevel);
      }

      const alreadyOpenPanel = findOpenModelMenuPanel(doc, btn);
      if (alreadyOpenPanel) {
        const opts = extractModelOptionsFromPanel(alreadyOpenPanel);
        if (opts.length > 0) syncListField("availableModels", "setAvailableModels", opts.map((o) => o.name));
        return baseMenuRes(true, currentBefore || config.currentModel, thinkingBtnBefore || config.currentThinkingLevel, {
          openedMenu: false,
        });
      }

      busy = true;
      state.probingModel = true;
      const rootEl = doc.documentElement;
      const prevFocus = doc.activeElement;
      let suppressed = false;

      try {
        if (rootEl?.setAttribute) {
          rootEl.setAttribute("data-gb-probing-model", "1");
          suppressed = true;
        }

        let { panel, options } = await waitForMainMenuOptions(btn);
        const openedMenu = Boolean(panel);
        if (options.length > 0) {
          syncListField("availableModels", "setAvailableModels", options.map((o) => o.name));
        }

        const wantModel = String(switchToTarget || "").trim();
        const matchTarget = wantModel || config.target;
        const matchedHit = matchTarget && options.length > 0 ? findModelOptionMatch(options, matchTarget) : null;
        if (matchedHit?.viaFallback) {
          syncStringField("target", "setModelLockTarget", matchedHit.option.name);
        }
        let switchedModel = false;
        let targetUnavailable = false;
        if (wantModel && options.length > 0 && !doesModelMatch(currentBefore, matchedHit?.option?.name || wantModel)) {
          if (matchedHit?.option?.el) {
            safeInstantClick(matchedHit.option.el);
            switchedModel = true;
            await waitPanelClosed(btn);
            await new Promise((r) => setTimeout(r, 110));
            const currentAfter = readCurrentModelFromButton(btn);
            if (currentAfter) syncStringField("currentModel", "setCurrentModel", currentAfter);
          } else {
            targetUnavailable = true;
          }
        }

        const wantThinking = String(switchThinkingTarget || "").trim();
        const shouldVisitThinking = Boolean(
          (!targetUnavailable && wantThinking) || probeThinking || config.availableThinkingLevels.length === 0
        );
        let switchedThinking = false;
        let thinkingSatisfied = !wantThinking;
        let thinkingUnavailable = false;
        let seenThinkingOptions = [];

        if (shouldVisitThinking && !destroyed) {
          if (!findOpenModelMenuPanel(doc, btn)) {
            const reopened = await waitForMainMenuOptions(btn);
            panel = reopened.panel;
            if (reopened.options.length > 0) options = reopened.options;
          }
          const thinkingTrigger = findThinkingTriggerInPanel(panel);
          if (thinkingTrigger) {
            if (thinkingTrigger.currentValue) {
              syncStringField("currentThinkingLevel", "setCurrentThinkingLevel", thinkingTrigger.currentValue);
              if (wantThinking && doesModelMatch(thinkingTrigger.currentValue, wantThinking)) {
                thinkingSatisfied = true;
              }
            }
            const needEnterSubmenu =
              probeThinking ||
              config.availableThinkingLevels.length === 0 ||
              (wantThinking && (!thinkingTrigger.currentValue || !doesModelMatch(thinkingTrigger.currentValue, wantThinking)));

            if (needEnterSubmenu) {
              const mainSig = options.map((o) => o.name).join("|");
              const sub = await openThinkingSubmenuAndCollect(btn, thinkingTrigger.el, mainSig, panel);
              if (sub.options.length > 0) {
                seenThinkingOptions = sub.options.map((o) => o.name).slice(0, 8);
                syncListField("availableThinkingLevels", "setAvailableThinkingLevels", sub.options.map((o) => o.name));
                const selOpt = sub.options.find((o) => o.selected);
                if (selOpt) {
                  syncStringField("currentThinkingLevel", "setCurrentThinkingLevel", selOpt.name);
                  if (wantThinking && doesModelMatch(selOpt.name, wantThinking)) {
                    thinkingSatisfied = true;
                  }
                }
                if (wantThinking && !doesModelMatch(selOpt?.name || "", wantThinking)) {
                  const matchedLevel = findModelOptionMatch(sub.options, wantThinking)?.option || null;
                  if (matchedLevel?.el) {
                    safeInstantClick(matchedLevel.el);
                    switchedThinking = true;
                    thinkingSatisfied = true;
                    syncStringField("currentThinkingLevel", "setCurrentThinkingLevel", matchedLevel.name);
                    await waitPanelClosed(btn);
                  } else {
                    thinkingUnavailable = true;
                  }
                }
              }
            }
          }
        }

        if (findOpenModelMenuPanel(doc, btn) || btn.getAttribute("aria-expanded") === "true") {
          await closeModelMenuSilently(btn);
        }

        const finalBtnThinking = readCurrentThinkingFromButton(btn);
        if (finalBtnThinking) {
          syncStringField("currentThinkingLevel", "setCurrentThinkingLevel", finalBtnThinking);
          if (wantThinking && doesModelMatch(finalBtnThinking, wantThinking)) {
            thinkingSatisfied = true;
          }
        }

        if (
          prevFocus &&
          prevFocus.isConnected &&
          prevFocus !== doc.body &&
          !btn.contains(prevFocus) &&
          typeof prevFocus.focus === "function"
        ) {
          try {
            prevFocus.focus({ preventScroll: true });
          } catch {}
        }

        return baseMenuRes(
          options.length > 0,
          readCurrentModelFromButton(btn) || config.currentModel,
          finalBtnThinking || config.currentThinkingLevel,
          {
            openedMenu,
            switched: switchedModel || switchedThinking,
            thinkingSatisfied,
            targetUnavailable,
            thinkingUnavailable,
            seenOptions: targetUnavailable
              ? options.map((o) => o.name).slice(0, 8)
              : thinkingUnavailable
                ? seenThinkingOptions
                : [],
          }
        );
      } finally {
        if (suppressed && rootEl?.removeAttribute) {
          rootEl.removeAttribute("data-gb-probing-model");
        }
        busy = false;
        state.probingModel = false;
      }
    });
  }

  const onPageClickCapture = (event) => {
    if (destroyed || busy || state.probingModel || state.activatingConnector || !guard.isGenuineUserEvent(event)) return;
    const rawTarget = event.target;
    const target = typeof rawTarget?.closest === "function" ? rawTarget : rawTarget?.parentElement;
    if (!target || typeof target.closest !== "function") return;
    const clickedChatModeBtn = target.closest('button, [role="tab"], [role="button"], [role="radio"]');
    if (clickedChatModeBtn && !clickedChatModeBtn.hasAttribute?.("data-gb-bridge-mode-btn")) {
      const btnText = buttonCleanText(clickedChatModeBtn);
      const btnAria = (clickedChatModeBtn.getAttribute?.("aria-label") || "").trim();
      if (/^(chat|对话|task|任务)$/i.test(btnText) || /^(chat|对话|task|任务)$/i.test(btnAria)) {
        const pillRect = findComposerPill(doc)?.pill?.getBoundingClientRect?.() || null;
        const modes = findModesInfo(doc, pillRect);
        if (
          modes &&
          (clickedChatModeBtn === modes.chatBtn ||
            clickedChatModeBtn === modes.taskBtn ||
            modes.container?.contains?.(clickedChatModeBtn))
        ) {
          userManuallyPickedChatMode = true;
          invalidateThinkingCache();
          return;
        }
      }
    }
    if (
      target.closest('button[data-test-id="bard-mode-menu-button"], bard-mode-switcher button.input-area-switch') ||
      target.closest(".gds-mode-switch-menu, .bard-mode-list-button")
    ) {
      const curPath = location.pathname || "/";
      if (isHomeUrlPath(curPath)) {
        userManuallyPickedModel = true;
      } else {
        markManualOverrideForPath(curPath);
      }
      pausedUntilNextTurn = false;
      invalidateThinkingCache();
      setTimeout(() => {
        if (destroyed || busy) return;
        const btn = findModelMenuButton(doc);
        const cur = readCurrentModelFromButton(btn);
        if (cur) syncStringField("currentModel", "setCurrentModel", cur);
        const curThinking = readCurrentThinkingFromButton(btn);
        if (curThinking) syncStringField("currentThinkingLevel", "setCurrentThinkingLevel", curThinking);
        const panel = findOpenModelMenuPanel(doc, btn);
        if (panel) {
          if (panel.querySelector?.(".nested-mode-title-bar")) {
            const subOpts = extractThinkingOptionsFromPanel(panel);
            if (subOpts.length > 0) {
              syncListField("availableThinkingLevels", "setAvailableThinkingLevels", subOpts.map((o) => o.name));
              const sel = subOpts.find((o) => o.selected);
              if (sel) syncStringField("currentThinkingLevel", "setCurrentThinkingLevel", sel.name);
            }
          } else {
            const opts = extractModelOptionsFromPanel(panel);
            if (opts.length > 0) syncListField("availableModels", "setAvailableModels", opts.map((o) => o.name));
            const trig = findThinkingTriggerInPanel(panel);
            if (trig?.currentValue) {
              syncStringField("currentThinkingLevel", "setCurrentThinkingLevel", trig.currentValue);
            }
          }
        }
      }, 140);
    }
  };
  doc.addEventListener("click", onPageClickCapture, true);

  function dispatchAutoSwitch({
    switchToTarget = "",
    switchThinkingTarget = "",
    probeThinking = false,
    onBlankHome = true,
    curModelBefore = "",
  }) {
    autoCheckAttempts += 1;
    lastAutoCheckAt = Date.now();
    const startedAt = lastAutoCheckAt;
    const reqPath = location.pathname || "/";
    if (switchToTarget) {
      invalidateThinkingCache();
    }
    runMenuAction({ switchToTarget, switchThinkingTarget, probeThinking }).then((res) => {
      if (destroyed) return;
      const nowPath = location.pathname || "/";
      const nowBlankHome = isHomeUrlPath(nowPath) && !hasVisibleChatTurn(doc);
      if (nowPath !== reqPath || isManuallyOverridden(nowPath, nowBlankHome)) return;

      const modelOk = !config.target || doesModelMatch(res?.currentModel || "", config.target);
      const thinkingOk =
        !config.thinkingTarget ||
        Boolean(res?.thinkingSatisfied) ||
        doesModelMatch(res?.currentThinkingLevel || "", config.thinkingTarget);
      if (res?.ok && thinkingOk && config.thinkingTarget) {
        const confirmedModel = String(res.currentModel || "").replace(/\s+/g, " ").trim().toLowerCase();
        if (confirmedModel) {
          verifiedThinking.chatMode = readCurrentChatMode();
          verifiedThinking.modelKey = confirmedModel;
          verifiedThinking.thinkingTarget = config.thinkingTarget.replace(/\s+/g, " ").trim().toLowerCase();
          verifiedThinking.verifiedAt = Date.now();
        }
      }

      const maxAttempts = onBlankHome ? 3 : 2;
      if (res?.ok && modelOk && thinkingOk) {
        autoCheckAttempts = 0;
        pausedUntilNextTurn = false;
        checkedThinkingThisRoute = true;
        if (onBlankHome) checkedThisHomeEpoch = true;
        if (res?.switched && !onBlankHome) {
          ctx.appendWebTrace?.("model_lock_recover", {
            from: curModelBefore || "",
            to: res.currentModel || "",
            thinking: res.currentThinkingLevel || "",
            inChat: true,
          });
        }
      } else if (res?.targetUnavailable || res?.thinkingUnavailable) {
        pausedUntilNextTurn = true;
        checkedThinkingThisRoute = true;
        if (onBlankHome) checkedThisHomeEpoch = true;
        const unavailableLabel = res?.targetUnavailable ? config.target : config.thinkingTarget;
        ctx.appendWebTrace?.("model_lock_unavailable", {
          target: unavailableLabel || "",
          current: res?.currentModel || "",
          inChat: !onBlankHome,
          seenOptions: Array.isArray(res?.seenOptions) ? res.seenOptions.slice(0, 8) : [],
        });
        if (res?.targetUnavailable && config.target) {
          ctx.showToast?.(`目标模型「${config.target}」当前暂不可选（可能已改名、限流或额度紧张），本轮已暂停自动切回`, "info");
        } else if (res?.thinkingUnavailable && config.thinkingTarget) {
          ctx.showToast?.(`思考等级「${config.thinkingTarget}」当前暂不可选，本轮已暂停自动切换`, "info");
        }
      } else if (autoCheckAttempts >= maxAttempts) {
        pausedUntilNextTurn = true;
        checkedThinkingThisRoute = true;
        if (onBlankHome) checkedThisHomeEpoch = true;
        if (!modelOk && config.target) {
          ctx.appendWebTrace?.("model_lock_exhausted", {
            target: config.target,
            current: res?.currentModel || "",
            inChat: !onBlankHome,
          });
          ctx.showToast?.(`未能切回目标模型「${config.target}」，本轮已暂停自动重试`, "info");
        }
      }

      guard.markStage?.("modelLock", Date.now() - startedAt, {
        openedMenu: Boolean(res?.openedMenu),
        cacheHit: false,
        switched: Boolean(res?.switched),
      });
      syncModelLockPending(null, Date.now(), Boolean(res?.switched));
    });
  }

  function resetHomeEpochState() {
    checkedThisHomeEpoch = false;
    checkedThinkingThisRoute = false;
    pausedUntilNextTurn = false;
    homeEpochEnteredAt = Date.now();
    routeEnteredAt = homeEpochEnteredAt;
    autoCheckAttempts = 0;
    lastAutoCheckAt = 0;
    userManuallyPickedModel = false;
    checkedChatModeThisHomeEpoch = false;
    chatModeAttempts = 0;
    lastChatModeAttemptAt = 0;
    userManuallyPickedChatMode = false;
    switchedChatModeThisEpoch = false;
    clearTimeout(chatModeVerifyTimer);
    chatModeVerifyTimer = null;
    syncModelLockPending(true, homeEpochEnteredAt);
  }

  function resetChatRouteState(now = Date.now()) {
    checkedThinkingThisRoute = false;
    pausedUntilNextTurn = false;
    routeEnteredAt = now;
    autoCheckAttempts = 0;
    lastAutoCheckAt = 0;
  }

  function trySwitchChatModeOnBlankHome(now) {
    if (!config.chatModeTarget || checkedChatModeThisHomeEpoch || userManuallyPickedChatMode) {
      return false;
    }
    if (lastChatModeAttemptAt && now - lastChatModeAttemptAt < 400) {
      return false;
    }
    const pillRect = findComposerPill(doc)?.pill?.getBoundingClientRect?.() || null;
    const modes = findModesInfo(doc, pillRect);
    if (!modes?.chatBtn || !modes?.taskBtn) {
      return false;
    }
    const curChatMode = detectSelectedChatMode(modes.chatBtn, modes.taskBtn, modes.container);
    if (curChatMode === config.chatModeTarget) {
      checkedChatModeThisHomeEpoch = true;
      guard.markStage?.("chatMode", 0, { clicked: false, from: curChatMode, to: config.chatModeTarget });
      return false;
    }

    const targetBtn = config.chatModeTarget === "task" ? modes.taskBtn : modes.chatBtn;
    const hadChipBefore = Boolean(ctx.isConnectorActiveNow?.());
    lastChatModeAttemptAt = now;
    chatModeAttempts += 1;
    switchedChatModeThisEpoch = true;
    invalidateThinkingCache();
    guard.runAutomated("chat_mode", () => {
      if (chatModeAttempts >= 2 && curChatMode) safeTapClick(targetBtn);
      else safeInstantClick(targetBtn);
    });
    ctx.appendWebTrace?.("chat_mode_switch", {
      target: config.chatModeTarget,
      from: curChatMode || "unknown",
      attempt: chatModeAttempts,
    });

    clearTimeout(chatModeVerifyTimer);
    chatModeVerifyTimer = setTimeout(() => {
      chatModeVerifyTimer = null;
      if (destroyed) return;
      const livePillRect = findComposerPill(doc)?.pill?.getBoundingClientRect?.() || null;
      const liveModes = findModesInfo(doc, livePillRect);
      const afterMode = liveModes?.chatBtn && liveModes?.taskBtn
        ? detectSelectedChatMode(liveModes.chatBtn, liveModes.taskBtn, liveModes.container)
        : "";
      if (afterMode === config.chatModeTarget || !curChatMode || chatModeAttempts >= 2) {
        checkedChatModeThisHomeEpoch = true;
      }
      guard.markStage?.("chatMode", Date.now() - lastChatModeAttemptAt, {
        clicked: true,
        from: curChatMode || "",
        to: afterMode || config.chatModeTarget,
      });
      syncModelLockPending(true, Date.now(), afterMode === config.chatModeTarget);
      if (hadChipBefore && !ctx.isConnectorActiveNow?.() && !state.userDeactivatedHome) {
        state.autoActivateAttempted = false;
        ctx.layout?.syncAnchors?.(true);
      } else {
        ctx.layout?.syncAnchors?.(false);
      }
      onRouteOrDomTick();
    }, 160);
    return true;
  }

  function onRouteOrDomTick() {
    if (destroyed || busy || !configReady) return;
    const now = Date.now();
    const curPath = location.pathname || "/";
    const curHasVisibleChatTurn = hasVisibleChatTurn(doc);
    if (curPath !== lastRoutePath) {
      const prevPath = lastRoutePath;
      lastRoutePath = curPath;
      if (isHomeUrlPath(curPath)) {
        resetHomeEpochState();
      } else {
        const recentHomeSend =
          (lastTurnSentAt > 0 && now - lastTurnSentAt < 15000) ||
          (state.pendingHomeSendAt > 0 && now - state.pendingHomeSendAt < 15000);
        if (isHomeUrlPath(prevPath) && userManuallyPickedModel && (recentHomeSend || prevHadVisibleChatTurn)) {
          markManualOverrideForPath(curPath);
        }
        resetChatRouteState(now);
      }
    } else if (isHomeUrlPath(curPath) && prevHadVisibleChatTurn && !curHasVisibleChatTurn) {
      resetHomeEpochState();
    }
    prevHadVisibleChatTurn = curHasVisibleChatTurn;

    if (!initialSeenAt) initialSeenAt = now;
    if (!homeEpochEnteredAt) homeEpochEnteredAt = initialSeenAt;
    if (!routeEnteredAt) routeEnteredAt = initialSeenAt;
    const onBlankHome = isHomeUrlPath(curPath) && !curHasVisibleChatTurn;
    syncModelLockPending(onBlankHome, now);
    if (
      now - initialSeenAt < 180 ||
      (onBlankHome && now - homeEpochEnteredAt < 180) ||
      (!onBlankHome && now - routeEnteredAt < 220) ||
      state.activatingConnector
    ) {
      return;
    }

    if (onBlankHome && trySwitchChatModeOnBlankHome(now)) {
      return;
    }

    const btn = findModelMenuButton(doc);
    if (!btn) return;

    const curModel = readCurrentModelFromButton(btn);
    if (curModel) syncStringField("currentModel", "setCurrentModel", curModel);
    const curThinkingBtn = readCurrentThinkingFromButton(btn);
    if (curThinkingBtn) syncStringField("currentThinkingLevel", "setCurrentThinkingLevel", curThinkingBtn);

    const manuallyOverridden = isManuallyOverridden(curPath, onBlankHome);
    const inChatBusy =
      !onBlankHome &&
      (isPageGenerating() || isUserTypingOrComposing() || (lastTurnSentAt > 0 && now - lastTurnSentAt < 1200));

    const canLockNow = Boolean(
      config.enabled &&
        !manuallyOverridden &&
        !pausedUntilNextTurn &&
        (onBlankHome ? !checkedThisHomeEpoch : !inChatBusy)
    );
    const needSwitchModel = Boolean(
      canLockNow && config.target && curModel && !doesModelMatch(curModel, config.target)
    );
    const thinkingCacheHit = Boolean(
      config.enabled &&
        config.thinkingTarget &&
        !needSwitchModel &&
        !curThinkingBtn &&
        verifiedThinking.verifiedAt > 0 &&
        doesModelMatch(curModel, verifiedThinking.modelKey) &&
        doesModelMatch(config.thinkingTarget, verifiedThinking.thinkingTarget) &&
        (!onBlankHome || (readCurrentChatMode() === verifiedThinking.chatMode && !switchedChatModeThisEpoch))
    );
    const needSwitchThinking = Boolean(
      canLockNow &&
        config.thinkingTarget &&
        !thinkingCacheHit &&
        (needSwitchModel ||
          (curThinkingBtn
            ? !doesModelMatch(curThinkingBtn, config.thinkingTarget)
            : onBlankHome || !checkedThinkingThisRoute))
    );

    if (!hasProbedThisLoad) {
      hasProbedThisLoad = true;
      if (needSwitchModel || needSwitchThinking) {
        dispatchAutoSwitch({
          switchToTarget: needSwitchModel ? config.target : "",
          switchThinkingTarget: needSwitchThinking ? config.thinkingTarget : "",
          probeThinking: config.availableThinkingLevels.length === 0,
          onBlankHome,
          curModelBefore: curModel,
        });
        return;
      }
      if (config.availableModels.length === 0 || config.availableThinkingLevels.length === 0) {
        const active = doc.activeElement;
        const userTyping = Boolean(
          active &&
            (active.isContentEditable || active.tagName === "TEXTAREA" || active.tagName === "INPUT") &&
            String(active.textContent || active.value || "").trim().length > 0
        );
        if (!userTyping && !inChatBusy) {
          runMenuAction({ probeThinking: config.availableThinkingLevels.length === 0 });
        }
      }
      if (
        canLockNow &&
        (!config.target || (curModel && doesModelMatch(curModel, config.target))) &&
        (!config.thinkingTarget || thinkingCacheHit || (curThinkingBtn && doesModelMatch(curThinkingBtn, config.thinkingTarget)))
      ) {
        if (onBlankHome) checkedThisHomeEpoch = true;
        checkedThinkingThisRoute = true;
        guard.markStage?.("modelLock", 0, { openedMenu: false, cacheHit: thinkingCacheHit, switched: false });
      }
      syncModelLockPending(onBlankHome);
      return;
    }

    if (canLockNow) {
      if (needSwitchModel || needSwitchThinking) {
        if (lastAutoCheckAt && now - lastAutoCheckAt < 800) return;
        dispatchAutoSwitch({
          switchToTarget: needSwitchModel ? config.target : "",
          switchThinkingTarget: needSwitchThinking ? config.thinkingTarget : "",
          onBlankHome,
          curModelBefore: curModel,
        });
      } else if (
        (config.target || config.thinkingTarget) &&
        (!config.target || (curModel && doesModelMatch(curModel, config.target)))
      ) {
        if (onBlankHome) checkedThisHomeEpoch = true;
        checkedThinkingThisRoute = true;
        guard.markStage?.("modelLock", 0, { openedMenu: false, cacheHit: thinkingCacheHit, switched: false });
      }
    }
    syncModelLockPending(onBlankHome);
  }

  return {
    onRouteOrDomTick,
    onTurnSent: () => {
      lastTurnSentAt = Date.now();
      pausedUntilNextTurn = false;
      autoCheckAttempts = 0;
    },
    getConfig: () => ({ ...config }),
    probeModels: async (force = false) => {
      if (force) {
        hasProbedThisLoad = true;
        invalidateThinkingCache();
      }
      return runMenuAction({ probeThinking: true });
    },
    destroy: () => {
      destroyed = true;
      state.modelLockPending = false;
      clearTimeout(chatModeVerifyTimer);
      chatModeVerifyTimer = null;
      unsubStorage?.();
      doc.removeEventListener("click", onPageClickCapture, true);
      doc.documentElement?.removeAttribute?.("data-gb-probing-model");
    },
  };
}
