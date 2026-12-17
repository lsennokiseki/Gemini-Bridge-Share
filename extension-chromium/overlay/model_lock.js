// Gemini 网页模型与思考等级探测器 +「首页 / 空白新会话」自动切回默认配置控制器
// - 首次未缓存或点「读取模型」时，静默读取模型列表与「思考等级」子菜单选项并写入 chrome.storage.local；
// - 开启锁定开关后，仅在首页或刚进入空白新会话时检查一次：按需切换模型与思考等级；
// - 仅使用标准 .click()（绝不留悬空 pointerdown，避免触发元素周期表长按弹窗）；
// - 一旦用户在该会话手动切换过模型/思考等级，或已在对话中，则绝不再强行干预。

import {
  isHomeUrlPath,
  hasVisibleChatTurn,
  isVisibleRect,
  findComposerPill,
  findModesInfo,
  detectSelectedChatMode,
  buttonCleanText,
} from "./dom_helpers.js";

function normalizeChatModeTarget(value) {
  const clean = String(value ?? "").trim().toLowerCase();
  return clean === "chat" || clean === "task" ? clean : "";
}

const IGNORED_MENU_LABELS = new Set([
  "升级",
  "upgrade",
  "选择模型",
  "choose model",
  "choose your model",
  "模型",
  "models",
  "更多",
  "more",
  "思考等级",
  "thinking level",
  "返回",
  "back",
]);

const SUBMENU_ICON_NAMES = new Set([
  "chevron_right",
  "keyboard_arrow_right",
  "arrow_right",
  "arrow_forward_ios",
  "navigate_next",
]);

function safeInstantClick(elNode) {
  if (!elNode) return;
  elNode.click?.();
}

function safeTapClick(elNode) {
  if (!elNode) return;
  const opts = { bubbles: true, cancelable: true, composed: true };
  try {
    if (typeof globalThis.PointerEvent === "function") {
      elNode.dispatchEvent(new globalThis.PointerEvent("pointerdown", opts));
      elNode.dispatchEvent(new globalThis.PointerEvent("pointerup", opts));
    }
  } catch {}
  try {
    if (typeof globalThis.MouseEvent === "function") {
      elNode.dispatchEvent(new globalThis.MouseEvent("mousedown", opts));
      elNode.dispatchEvent(new globalThis.MouseEvent("mouseup", opts));
    }
  } catch {}
  elNode.click?.();
}

function sendEscape(doc) {
  const Ctor = typeof globalThis.KeyboardEvent === "function" ? globalThis.KeyboardEvent : globalThis.Event;
  if (!Ctor) return;
  let ev;
  try {
    ev = new Ctor("keydown", {
      key: "Escape",
      code: "Escape",
      bubbles: true,
      cancelable: true,
      composed: true,
    });
  } catch {
    ev = new Event("keydown", { bubbles: true, cancelable: true });
  }
  (doc.activeElement || doc.body || doc)?.dispatchEvent?.(ev);
  doc.dispatchEvent?.(ev);
}

export function doesModelMatch(currentModel, targetModel) {
  const cur = String(currentModel || "").replace(/\s+/g, " ").trim().toLowerCase();
  const tgt = String(targetModel || "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!cur || !tgt) return false;
  if (cur === tgt) return true;
  const escapedCur = cur.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`(?:^|[\\s·(（/])${escapedCur}(?:$|[\\s·)）])`, "i").test(tgt)) {
    return true;
  }
  if (cur.length >= 2 && (tgt.startsWith(`${cur} `) || tgt.startsWith(`${cur}·`) || tgt.startsWith(`${cur} ·`))) {
    return true;
  }
  return false;
}

export function findModelMenuButton(doc) {
  const candidates = [
    ...doc.querySelectorAll('button[data-test-id="bard-mode-menu-button"], bard-mode-switcher button.input-area-switch'),
  ];
  const visible = [];
  for (const btn of candidates) {
    if (!btn.isConnected || btn.closest?.("[data-gemini-bridge-host]")) continue;
    if (btn.disabled || btn.getAttribute("aria-disabled") === "true") continue;
    const switcher = btn.closest?.("bard-mode-switcher");
    if (switcher) {
      const cs = typeof getComputedStyle === "function" ? getComputedStyle(switcher) : null;
      if (cs && (cs.display === "none" || cs.visibility === "hidden")) continue;
    }
    const rect = btn.getBoundingClientRect?.();
    if (rect && typeof window !== "undefined" && window.innerWidth > 0 && !isVisibleRect(rect, 20, 16)) {
      continue;
    }
    visible.push({ btn, bottom: rect?.bottom ?? 0 });
  }
  if (visible.length === 0) return null;
  visible.sort((a, b) => b.bottom - a.bottom);
  return visible[0].btn;
}

export function readCurrentModelFromButton(btn) {
  if (!btn) return "";
  const primary = btn.querySelector?.(".picker-primary-text")?.textContent?.replace(/\s+/g, " ").trim();
  if (primary) return primary;

  const pillContainer = btn.querySelector?.('[data-test-id="logo-pill-label-container"]');
  if (pillContainer) {
    const clone = pillContainer.cloneNode(true);
    for (const icon of clone.querySelectorAll?.("gem-icon, mat-icon, svg, .picker-secondary-text") ?? []) {
      icon.remove();
    }
    const txt = (clone.textContent || "").replace(/\s+/g, " ").trim();
    if (txt) return txt;
  }

  const aria = (btn.getAttribute?.("aria-label") || "").trim();
  const zhMatch = aria.match(/当前模式为[“"]([^”"]+)[”"]/);
  if (zhMatch?.[1]) return zhMatch[1].trim();
  const enMatch = aria.match(/current\s+mode\s+is\s+[“"]?([^”"]+)[”"]?/i);
  if (enMatch?.[1]) return enMatch[1].trim();
  return "";
}

export function readCurrentThinkingFromButton(btn) {
  if (!btn) return "";
  return btn.querySelector?.(".picker-secondary-text")?.textContent?.replace(/\s+/g, " ").trim() || "";
}

function isPanelVisible(panel) {
  if (!panel || !panel.isConnected) return false;
  const cs = typeof getComputedStyle === "function" ? getComputedStyle(panel) : null;
  if (cs && (cs.display === "none" || cs.visibility === "hidden")) return false;
  const rect = panel.getBoundingClientRect?.();
  if (rect && typeof window !== "undefined" && window.innerWidth > 0 && (rect.width < 40 || rect.height < 20)) {
    return false;
  }
  return true;
}

export function findAllOpenModelMenuPanels(doc, btn = null) {
  const seen = new Set();
  const panels = [];
  const pushIfVisible = (panel) => {
    if (!panel || seen.has(panel) || !isPanelVisible(panel)) return;
    seen.add(panel);
    panels.push(panel);
  };

  const controlsId = btn?.getAttribute?.("aria-controls");
  if (controlsId) {
    pushIfVisible(doc.getElementById?.(controlsId));
  }

  const selectors = [
    ".cdk-overlay-container .gds-mode-switch-menu",
    ".cdk-overlay-container .mat-mdc-menu-panel",
    ".cdk-overlay-container .popover-menu",
    ".cdk-overlay-container gem-menu",
    ".cdk-overlay-container [role='menu']",
    ".cdk-overlay-container [role='listbox']",
    "bard-mode-switcher gem-popover .gds-mode-switch-menu",
    "bard-mode-switcher gem-popover .popover-menu",
    "bard-mode-switcher gem-popover [role='menu']",
  ];
  for (const sel of selectors) {
    for (const panel of doc.querySelectorAll(sel)) {
      pushIfVisible(panel);
    }
  }
  return panels;
}

export function findOpenModelMenuPanel(doc, btn = null) {
  return findAllOpenModelMenuPanels(doc, btn)[0] || null;
}

function isSubmenuTriggerItem(itemEl) {
  if (!itemEl) return false;
  const hasPopup = itemEl.getAttribute?.("aria-haspopup");
  if (hasPopup === "true" || hasPopup === "menu" || itemEl.hasAttribute?.("gemmenutrigger")) {
    return true;
  }
  for (const icon of itemEl.querySelectorAll?.("gem-icon, mat-icon") ?? []) {
    const iconName = (
      icon.getAttribute?.("fonticonname") ||
      icon.getAttribute?.("fonticon") ||
      icon.getAttribute?.("data-mat-icon-name") ||
      ""
    )
      .trim()
      .toLowerCase();
    if (SUBMENU_ICON_NAMES.has(iconName)) return true;
  }
  return false;
}

function extractOptionName(itemEl) {
  if (!itemEl) return "";
  const titleNode = itemEl.querySelector?.(".mode-title, .gem-menu-item-label, .picker-primary-text");
  if (titleNode) {
    const cloneTitle = titleNode.cloneNode(true);
    for (const junk of cloneTitle.querySelectorAll?.("gem-icon, mat-icon, svg, .gem-menu-item-badge") ?? []) {
      junk.remove();
    }
    const clean = (cloneTitle.textContent || "").replace(/\s+/g, " ").trim();
    if (clean) return clean;
  }

  const clone = itemEl.cloneNode(true);
  for (const junk of clone.querySelectorAll?.(
    "gem-icon, mat-icon, svg, .mode-desc, .gem-menu-item-sublabel, .gem-menu-item-trailing-value, .gem-menu-item-badge, .mat-mdc-button-touch-target, .mat-ripple, .mat-focus-indicator"
  ) ?? []) {
    junk.remove();
  }
  const raw = (clone.innerText || clone.textContent || "").trim();
  if (!raw) return "";
  const firstLine = raw
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .find(Boolean);
  return firstLine || "";
}

function querySelectableItemsInPanel(panel) {
  if (!panel) return [];
  const rawItems = [
    ...panel.querySelectorAll(
      'button.bard-mode-list-button, .bard-mode-list-button, button.mat-mdc-menu-item, [role="menuitem"], [role="menuitemradio"], [role="option"], gem-menu-item'
    ),
  ];
  const out = [];
  for (const item of rawItems) {
    if (!item.isConnected) continue;
    if (
      item.tagName?.toLowerCase() === "gem-menu-item" &&
      item.querySelector?.('button.bard-mode-list-button, button.mat-mdc-menu-item, [role="menuitem"], [role="menuitemradio"]')
    ) {
      continue;
    }
    if (item.closest?.(".nested-mode-title-bar")) continue;
    if (item.disabled || item.getAttribute("aria-disabled") === "true") continue;
    if (item.classList?.contains("upsell-button") || item.closest?.(".upsell-button")) continue;
    if (item.tagName === "A" || item.getAttribute("href") || item.closest?.("a[href]")) continue;

    const rect = item.getBoundingClientRect?.();
    if (rect && typeof window !== "undefined" && window.innerWidth > 0 && !isVisibleRect(rect, 20, 16)) {
      continue;
    }
    out.push(item);
  }
  return out;
}

export function extractModelOptionsFromPanel(panel) {
  const seenNames = new Set();
  const options = [];
  for (const item of querySelectableItemsInPanel(panel)) {
    if (isSubmenuTriggerItem(item)) continue;
    const name = extractOptionName(item);
    if (!name || IGNORED_MENU_LABELS.has(name.toLowerCase())) continue;
    const key = name.toLowerCase();
    if (seenNames.has(key)) continue;
    seenNames.add(key);
    options.push({ name, el: item });
  }
  return options;
}

function findThinkingTriggerInPanel(panel) {
  for (const item of querySelectableItemsInPanel(panel)) {
    const fullTxt = (item.innerText || item.textContent || "").replace(/\s+/g, " ").trim();
    const name = extractOptionName(item);
    if (/^(?:思考等级|thinking\s*level)/i.test(name) || /思考等级|thinking\s*level/i.test(fullTxt)) {
      let trailing =
        item
          .querySelector?.(".gem-menu-item-trailing-value, .gem-menu-item-sublabel, .mode-desc, .picker-secondary-text")
          ?.textContent?.replace(/\s+/g, " ")
          .trim() || "";
      if (!trailing && name && fullTxt.length > name.length) {
        const rest = fullTxt
          .slice(fullTxt.toLowerCase().indexOf(name.toLowerCase()) + name.length)
          .replace(/\b(?:chevron_right|keyboard_arrow_right|arrow_right|arrow_forward_ios|navigate_next)\b/gi, "")
          .replace(/\s+/g, " ")
          .trim();
        if (rest && rest.length <= 24) trailing = rest;
      }
      return { el: item, currentValue: trailing };
    }
  }
  return null;
}

function isOptionItemSelected(item) {
  if (!item) return false;
  if (item.getAttribute("aria-checked") === "true" || item.getAttribute("aria-selected") === "true") return true;
  if (item.classList?.contains("is-selected")) return true;
  const checkNode = item.querySelector?.(
    ".mode-check, .luminous-check-icon, mat-icon[fonticon='check'], gem-icon[fonticonname='check'], mat-icon[data-mat-icon-name='check']"
  );
  if (checkNode) {
    const cs = typeof getComputedStyle === "function" ? getComputedStyle(checkNode) : null;
    if (!cs || (cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0")) {
      return true;
    }
  }
  return false;
}

function extractThinkingOptionsFromPanel(panel) {
  const seenNames = new Set();
  const options = [];
  for (const item of querySelectableItemsInPanel(panel)) {
    const name = extractOptionName(item);
    if (!name || IGNORED_MENU_LABELS.has(name.toLowerCase())) continue;
    const key = name.toLowerCase();
    if (seenNames.has(key)) continue;
    seenNames.add(key);
    options.push({ name, el: item, selected: isOptionItemSelected(item) });
  }
  return options;
}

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
  let lastRoutePath = location.pathname || "/";
  let checkedThisHomeEpoch = false;
  let autoCheckAttempts = 0;
  let lastAutoCheckAt = 0;
  let userManuallyPickedModel = false;
  let checkedChatModeThisHomeEpoch = false;
  let chatModeAttempts = 0;
  let lastChatModeAttemptAt = 0;
  let userManuallyPickedChatMode = false;
  let switchingChatMode = false;
  let chatModeVerifyTimer = null;
  let prevHadVisibleChatTurn = false;
  let destroyed = false;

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
    if (!destroyed && !nextPending && !state.probingModel && !state.activatingConnector && (prevPending || didSwitch)) {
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

  if (typeof transport.getModelLockConfig === "function") {
    Promise.resolve(transport.getModelLockConfig())
      .then((res) => {
        if (destroyed) return;
        if (res && typeof res === "object") {
          config.enabled = Boolean(res.enabled);
          config.target = String(res.target || "").trim();
          config.availableModels = Array.isArray(res.availableModels) ? res.availableModels : [];
          config.currentModel = String(res.currentModel || "").trim();
          config.thinkingTarget = String(res.thinkingTarget || "").trim();
          config.availableThinkingLevels = Array.isArray(res.availableThinkingLevels) ? res.availableThinkingLevels : [];
          config.currentThinkingLevel = String(res.currentThinkingLevel || "").trim();
          config.chatModeTarget = normalizeChatModeTarget(res.chatModeTarget);
        }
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
      if (Object.prototype.hasOwnProperty.call(next, "enabled")) {
        config.enabled = Boolean(next.enabled);
      }
      if (Object.prototype.hasOwnProperty.call(next, "target")) {
        config.target = String(next.target || "").trim();
      }
      if (Object.prototype.hasOwnProperty.call(next, "availableModels") && Array.isArray(next.availableModels)) {
        config.availableModels = next.availableModels;
      }
      if (Object.prototype.hasOwnProperty.call(next, "currentModel")) {
        config.currentModel = String(next.currentModel || "").trim();
      }
      if (Object.prototype.hasOwnProperty.call(next, "thinkingTarget")) {
        config.thinkingTarget = String(next.thinkingTarget || "").trim();
      }
      if (
        Object.prototype.hasOwnProperty.call(next, "availableThinkingLevels") &&
        Array.isArray(next.availableThinkingLevels)
      ) {
        config.availableThinkingLevels = next.availableThinkingLevels;
      }
      if (Object.prototype.hasOwnProperty.call(next, "currentThinkingLevel")) {
        config.currentThinkingLevel = String(next.currentThinkingLevel || "").trim();
      }
      if (Object.prototype.hasOwnProperty.call(next, "chatModeTarget")) {
        config.chatModeTarget = normalizeChatModeTarget(next.chatModeTarget);
      }
      const chatModeChanged = Boolean(config.chatModeTarget && config.chatModeTarget !== prevChatModeTarget);
      const modelLockChanged = Boolean(
        (config.enabled && !prevEnabled) ||
          (config.enabled && (config.target !== prevTarget || config.thinkingTarget !== prevThinkingTarget))
      );
      if (chatModeChanged || modelLockChanged) {
        const curPath = location.pathname || "/";
        if (isHomeUrlPath(curPath) && !hasVisibleChatTurn(doc)) {
          if (chatModeChanged) {
            checkedChatModeThisHomeEpoch = false;
            chatModeAttempts = 0;
            lastChatModeAttemptAt = 0;
            userManuallyPickedChatMode = false;
          }
          if (modelLockChanged && !userManuallyPickedModel) {
            checkedThisHomeEpoch = false;
            autoCheckAttempts = 0;
            lastAutoCheckAt = 0;
          }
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
    const deadline = Date.now() + 650;
    while (Date.now() < deadline) {
      if (destroyed) break;
      const panelsNow = findAllOpenModelMenuPanels(doc, btn);
      // 优先检查新弹出的独立子菜单面板（非主菜单），再检查原地替换的嵌套面板
      const ordered = [
        ...panelsNow.filter((p) => mainPanel && p !== mainPanel),
        ...panelsNow.filter((p) => !mainPanel || p === mainPanel),
      ];
      for (const panelNow of ordered) {
        const hasNestedBar = Boolean(panelNow.querySelector?.(".nested-mode-title-bar"));
        const subOpts = extractThinkingOptionsFromPanel(panelNow);
        const subSig = subOpts.map((o) => o.name).join("|");
        const isSeparatePanel = Boolean(mainPanel && panelNow !== mainPanel);
        if (subOpts.length > 0 && (isSeparatePanel || hasNestedBar || (subSig && subSig !== prevModelSig))) {
          return { panel: panelNow, options: subOpts };
        }
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    return { panel: null, options: [] };
  }

  async function runMenuAction({ switchToTarget = "", switchThinkingTarget = "", probeThinking = false } = {}) {
    if (busy || destroyed || state.activatingConnector) {
      return {
        ok: false,
        availableModels: config.availableModels,
        currentModel: config.currentModel,
        availableThinkingLevels: config.availableThinkingLevels,
        currentThinkingLevel: config.currentThinkingLevel,
      };
    }
    const btn = findModelMenuButton(doc);
    if (!btn) {
      return {
        ok: false,
        availableModels: config.availableModels,
        currentModel: config.currentModel,
        availableThinkingLevels: config.availableThinkingLevels,
        currentThinkingLevel: config.currentThinkingLevel,
      };
    }

    const currentBefore = readCurrentModelFromButton(btn);
    if (currentBefore) syncStringField("currentModel", "setCurrentModel", currentBefore);
    const thinkingBtnBefore = readCurrentThinkingFromButton(btn);
    if (thinkingBtnBefore) syncStringField("currentThinkingLevel", "setCurrentThinkingLevel", thinkingBtnBefore);

    if (hasAnyForeignOverlayOpen(btn)) {
      return {
        ok: false,
        availableModels: config.availableModels,
        currentModel: currentBefore || config.currentModel,
        availableThinkingLevels: config.availableThinkingLevels,
        currentThinkingLevel: thinkingBtnBefore || config.currentThinkingLevel,
      };
    }

    const alreadyOpenPanel = findOpenModelMenuPanel(doc, btn);
    if (alreadyOpenPanel) {
      const opts = extractModelOptionsFromPanel(alreadyOpenPanel);
      if (opts.length > 0) {
        syncListField("availableModels", "setAvailableModels", opts.map((o) => o.name));
      }
      return {
        ok: true,
        availableModels: config.availableModels,
        currentModel: currentBefore || config.currentModel,
        availableThinkingLevels: config.availableThinkingLevels,
        currentThinkingLevel: thinkingBtnBefore || config.currentThinkingLevel,
      };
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
      if (options.length > 0) {
        syncListField("availableModels", "setAvailableModels", options.map((o) => o.name));
      }

      const wantModel = String(switchToTarget || "").trim();
      let switchedModel = false;
      if (wantModel && options.length > 0 && !doesModelMatch(currentBefore, wantModel)) {
        const wantLower = wantModel.toLowerCase();
        const matched =
          options.find((o) => o.name.toLowerCase() === wantLower) ||
          options.find((o) => doesModelMatch(o.name, wantModel)) ||
          options.find((o) => doesModelMatch(wantModel, o.name)) ||
          null;
        if (matched?.el) {
          safeInstantClick(matched.el);
          switchedModel = true;
          const closeDeadline = Date.now() + 320;
          while (Date.now() < closeDeadline) {
            if (!findOpenModelMenuPanel(doc, btn)) break;
            await new Promise((r) => setTimeout(r, 16));
          }
          await new Promise((r) => setTimeout(r, 110));
          const currentAfter = readCurrentModelFromButton(btn);
          if (currentAfter) syncStringField("currentModel", "setCurrentModel", currentAfter);
        }
      }

      const wantThinking = String(switchThinkingTarget || "").trim();
      const shouldVisitThinking = Boolean(
        wantThinking || probeThinking || config.availableThinkingLevels.length === 0
      );
      let switchedThinking = false;
      let thinkingSatisfied = !wantThinking;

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
              syncListField("availableThinkingLevels", "setAvailableThinkingLevels", sub.options.map((o) => o.name));
              const selOpt = sub.options.find((o) => o.selected);
              if (selOpt) {
                syncStringField("currentThinkingLevel", "setCurrentThinkingLevel", selOpt.name);
                if (wantThinking && doesModelMatch(selOpt.name, wantThinking)) {
                  thinkingSatisfied = true;
                }
              }
              if (wantThinking && !doesModelMatch(selOpt?.name || "", wantThinking)) {
                const matchedLevel =
                  sub.options.find((o) => o.name.toLowerCase() === wantThinking.toLowerCase()) ||
                  sub.options.find((o) => doesModelMatch(o.name, wantThinking)) ||
                  sub.options.find((o) => doesModelMatch(wantThinking, o.name)) ||
                  null;
                if (matchedLevel?.el) {
                  safeInstantClick(matchedLevel.el);
                  switchedThinking = true;
                  thinkingSatisfied = true;
                  syncStringField("currentThinkingLevel", "setCurrentThinkingLevel", matchedLevel.name);
                  const closeDeadline = Date.now() + 320;
                  while (Date.now() < closeDeadline) {
                    if (!findOpenModelMenuPanel(doc, btn)) break;
                    await new Promise((r) => setTimeout(r, 16));
                  }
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

      return {
        ok: options.length > 0,
        switched: switchedModel || switchedThinking,
        thinkingSatisfied,
        availableModels: config.availableModels,
        currentModel: readCurrentModelFromButton(btn) || config.currentModel,
        availableThinkingLevels: config.availableThinkingLevels,
        currentThinkingLevel: finalBtnThinking || config.currentThinkingLevel,
      };
    } finally {
      if (suppressed && rootEl?.removeAttribute) {
        rootEl.removeAttribute("data-gb-probing-model");
      }
      busy = false;
      state.probingModel = false;
      if (!destroyed && isHomeUrlPath(location.pathname || "/") && !state.activatingConnector && !state.autoActivateAttempted) {
        setTimeout(() => {
          if (!destroyed && !state.probingModel) {
            ctx.layout?.syncAnchors?.(false);
          }
        }, 20);
      }
    }
  }

  const onPageClickCapture = (event) => {
    if (busy || switchingChatMode || destroyed) return;
    const rawTarget = event.target;
    const target = typeof rawTarget?.closest === "function" ? rawTarget : rawTarget?.parentElement;
    if (!target || typeof target.closest !== "function") return;
    const clickedChatModeBtn = target.closest('button, [role="tab"], [role="button"], [role="radio"]');
    if (clickedChatModeBtn && !clickedChatModeBtn.hasAttribute?.("data-gb-bridge-mode-btn")) {
      const btnText = buttonCleanText(clickedChatModeBtn);
      const btnAria = (clickedChatModeBtn.getAttribute?.("aria-label") || "").trim();
      if (
        /^(chat|对话|task|任务)$/i.test(btnText) ||
        /^(chat|对话|task|任务)$/i.test(btnAria)
      ) {
        const pillRect = findComposerPill(doc)?.pill?.getBoundingClientRect?.() || null;
        const modes = findModesInfo(doc, pillRect);
        if (
          modes &&
          (clickedChatModeBtn === modes.chatBtn ||
            clickedChatModeBtn === modes.taskBtn ||
            modes.container?.contains?.(clickedChatModeBtn))
        ) {
          userManuallyPickedChatMode = true;
          return;
        }
      }
    }
    if (
      target.closest('button[data-test-id="bard-mode-menu-button"], bard-mode-switcher button.input-area-switch') ||
      target.closest(".gds-mode-switch-menu, .bard-mode-list-button")
    ) {
      userManuallyPickedModel = true;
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

  function dispatchAutoSwitch({ switchToTarget = "", switchThinkingTarget = "", probeThinking = false }) {
    autoCheckAttempts += 1;
    lastAutoCheckAt = Date.now();
    runMenuAction({
      switchToTarget,
      switchThinkingTarget,
      probeThinking,
    }).then((res) => {
      if (destroyed || userManuallyPickedModel) return;
      const modelOk = !config.target || doesModelMatch(res?.currentModel || "", config.target);
      const thinkingOk =
        !config.thinkingTarget ||
        Boolean(res?.thinkingSatisfied) ||
        doesModelMatch(res?.currentThinkingLevel || "", config.thinkingTarget);
      if ((res?.ok && modelOk && thinkingOk) || autoCheckAttempts >= 3) {
        checkedThisHomeEpoch = true;
      }
      syncModelLockPending(null, Date.now(), Boolean(res?.switched));
    });
  }

  function resetHomeEpochState() {
    checkedThisHomeEpoch = false;
    homeEpochEnteredAt = Date.now();
    autoCheckAttempts = 0;
    lastAutoCheckAt = 0;
    userManuallyPickedModel = false;
    checkedChatModeThisHomeEpoch = false;
    chatModeAttempts = 0;
    lastChatModeAttemptAt = 0;
    userManuallyPickedChatMode = false;
    clearTimeout(chatModeVerifyTimer);
    chatModeVerifyTimer = null;
    syncModelLockPending(true, homeEpochEnteredAt);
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
      return false;
    }

    const targetBtn = config.chatModeTarget === "task" ? modes.taskBtn : modes.chatBtn;
    const hadChipBefore = Boolean(ctx.isConnectorActiveNow?.());
    lastChatModeAttemptAt = now;
    chatModeAttempts += 1;
    switchingChatMode = true;
    try {
      if (chatModeAttempts >= 2 && curChatMode) {
        safeTapClick(targetBtn);
      } else {
        safeInstantClick(targetBtn);
      }
    } finally {
      switchingChatMode = false;
    }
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
      syncModelLockPending(true, Date.now(), afterMode === config.chatModeTarget);
      if (afterMode === config.chatModeTarget) ctx.activationFsm?.onModelLockSettled?.(true);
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
    const curPath = location.pathname || "/";
    const curHasVisibleChatTurn = hasVisibleChatTurn(doc);
    if (curPath !== lastRoutePath) {
      lastRoutePath = curPath;
      if (isHomeUrlPath(curPath)) {
        resetHomeEpochState();
      }
    } else if (isHomeUrlPath(curPath) && prevHadVisibleChatTurn && !curHasVisibleChatTurn) {
      resetHomeEpochState();
    }
    prevHadVisibleChatTurn = curHasVisibleChatTurn;

    const now = Date.now();
    if (!initialSeenAt) initialSeenAt = now;
    if (!homeEpochEnteredAt) homeEpochEnteredAt = initialSeenAt;
    const onBlankHome = isHomeUrlPath(curPath) && !curHasVisibleChatTurn;
    syncModelLockPending(onBlankHome, now);
    if (now - initialSeenAt < 450 || now - homeEpochEnteredAt < 450 || state.activatingConnector) return;

    if (onBlankHome && trySwitchChatModeOnBlankHome(now)) {
      return;
    }

    const btn = findModelMenuButton(doc);
    if (!btn) return;

    const curModel = readCurrentModelFromButton(btn);
    if (curModel) syncStringField("currentModel", "setCurrentModel", curModel);
    const curThinkingBtn = readCurrentThinkingFromButton(btn);
    if (curThinkingBtn) syncStringField("currentThinkingLevel", "setCurrentThinkingLevel", curThinkingBtn);
    const needSwitchModel = Boolean(
      onBlankHome &&
        config.enabled &&
        config.target &&
        !checkedThisHomeEpoch &&
        !userManuallyPickedModel &&
        !doesModelMatch(curModel, config.target)
    );
    const needSwitchThinking = Boolean(
      onBlankHome &&
        config.enabled &&
        config.thinkingTarget &&
        !checkedThisHomeEpoch &&
        !userManuallyPickedModel &&
        (!curThinkingBtn || !doesModelMatch(curThinkingBtn, config.thinkingTarget))
    );

    if (!hasProbedThisLoad) {
      hasProbedThisLoad = true;
      if (needSwitchModel || needSwitchThinking) {
        dispatchAutoSwitch({
          switchToTarget: needSwitchModel ? config.target : "",
          switchThinkingTarget: needSwitchThinking ? config.thinkingTarget : "",
          probeThinking: config.availableThinkingLevels.length === 0,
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
        if (!userTyping) {
          runMenuAction({ probeThinking: config.availableThinkingLevels.length === 0 });
        }
      }
      if (
        onBlankHome &&
        config.enabled &&
        (!config.target || doesModelMatch(curModel, config.target)) &&
        (!config.thinkingTarget || (curThinkingBtn && doesModelMatch(curThinkingBtn, config.thinkingTarget)))
      ) {
        checkedThisHomeEpoch = true;
      }
      syncModelLockPending(onBlankHome);
      return;
    }

    if (onBlankHome && config.enabled && !checkedThisHomeEpoch && !userManuallyPickedModel) {
      if (needSwitchModel || needSwitchThinking) {
        if (lastAutoCheckAt && now - lastAutoCheckAt < 800) return;
        dispatchAutoSwitch({
          switchToTarget: needSwitchModel ? config.target : "",
          switchThinkingTarget: needSwitchThinking ? config.thinkingTarget : "",
        });
      } else if (config.target || config.thinkingTarget) {
        checkedThisHomeEpoch = true;
      }
    }
    syncModelLockPending(onBlankHome);
  }

  return {
    onRouteOrDomTick,
    getConfig: () => ({ ...config }),
    probeModels: async (force = false) => {
      if (force) hasProbedThisLoad = true;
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
