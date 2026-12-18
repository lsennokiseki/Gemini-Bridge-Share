// Gemini 网页模型与思考等级菜单 DOM 解析与点击辅助函数（纯工具模块）
import { isVisibleRect } from "./dom_helpers.js";

export function normalizeChatModeTarget(value) {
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

export function safeInstantClick(elNode) {
  if (!elNode) return;
  elNode.click?.();
}

export function safeTapClick(elNode) {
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

export function sendEscape(doc) {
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

export function findThinkingTriggerInPanel(panel) {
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

export function extractThinkingOptionsFromPanel(panel) {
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
