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
  const curNoSpace = cur.replace(/\s+/g, "");
  const tgtNoSpace = tgt.replace(/\s+/g, "");
  if (curNoSpace && curNoSpace === tgtNoSpace) return true;
  const escapedCur = cur.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`(?:^|[\\s·(（/])${escapedCur}(?:$|[\\s·)）])`, "i").test(tgt)) {
    return true;
  }
  if (cur.length >= 2 && (tgt.startsWith(`${cur} `) || tgt.startsWith(`${cur}·`) || tgt.startsWith(`${cur} ·`))) {
    return true;
  }
  return false;
}

const GENERIC_TAIL_TOKENS = new Set([
  "high",
  "low",
  "medium",
  "minimal",
  "max",
  "min",
  "mini",
  "xhigh",
  "auto",
  "default",
  "model",
  "mode",
  "level",
  "new",
  "beta",
  "preview",
]);

export function findModelOptionMatch(
  options,
  targetModel,
  getName = (o) => (typeof o === "string" ? o : o?.name || "")
) {
  const t = String(targetModel || "").replace(/\s+/g, " ").trim();
  if (!t || !Array.isArray(options) || options.length === 0) return null;
  const low = t.toLowerCase();
  const exact = options.find((o) => String(getName(o) || "").replace(/\s+/g, " ").trim().toLowerCase() === low);
  if (exact) return { option: exact, viaFallback: false };
  const direct =
    options.find((o) => doesModelMatch(getName(o), t)) || options.find((o) => doesModelMatch(t, getName(o)));
  if (direct) return { option: direct, viaFallback: false };
  const tail = t.match(/\b([A-Za-z][A-Za-z0-9.-]{2,})\s*$/);
  const token = tail ? tail[1].toLowerCase() : "";
  if (!token || GENERIC_TAIL_TOKENS.has(token)) return null;
  const esc = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tokenRe = new RegExp(`(?:^|[\\s·(（/])${esc}(?:$|[\\s·)）])`, "i");
  const hits = options.filter((o) => tokenRe.test(String(getName(o) || "").replace(/\s+/g, " ").trim()));
  return hits.length === 1 ? { option: hits[0], viaFallback: true } : null;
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

const ICON_LIGATURE_SET = new Set([
  "check",
  "check_small",
  "check_circle",
  "done",
  "lock",
  "lock_outline",
  "chevron_right",
  "keyboard_arrow_right",
  "keyboard_arrow_down",
  "arrow_right",
  "arrow_forward_ios",
  "navigate_next",
  "spark",
  "auto_awesome",
]);
const ICON_LIGATURE_EDGE_RE =
  /^(?:(?:check_small|check_circle|check|done|lock_outline|lock|chevron_right|keyboard_arrow_right|keyboard_arrow_down|arrow_right|arrow_forward_ios|navigate_next)\s*)+/i;
const ICON_LIGATURE_TRAIL_RE =
  /(?:\s*(?:chevron_right|keyboard_arrow_right|keyboard_arrow_down|arrow_right|arrow_forward_ios|navigate_next|lock_outline|lock))+$/i;
const THINKING_SUFFIX_RE = /\s+(低|中|高|极高|low|medium|high|minimal|max|xhigh)$/i;
const BADGE_ONLY_RE = /^(?:新|new|beta|preview|测试版)$/i;
const MODEL_CODENAME_RE = /^[A-Za-z0-9][A-Za-z0-9 .+-]{1,20}$/;

function stripIconLigatures(text) {
  return String(text || "")
    .replace(ICON_LIGATURE_EDGE_RE, "")
    .replace(ICON_LIGATURE_TRAIL_RE, "")
    .replace(/\s+/g, " ")
    .trim();
}

function joinElementTextWithSpaces(root) {
  if (!root) return "";
  if (!root.childNodes || root.childNodes.length === 0) return String(root.textContent || "");
  const parts = [];
  const walk = (n) => {
    if (!n) return;
    if (n.nodeType === 3) { const t = String(n.nodeValue ?? "").trim(); if (t) parts.push(t); return; }
    for (const ch of n.childNodes || []) walk(ch);
  };
  walk(root);
  return parts.length > 0 ? parts.join(" ") : String(root.textContent || "");
}

function parseButtonModelAndThinking(btn) {
  if (!btn) return { model: "", thinking: "" };
  const primary = btn.querySelector?.(".picker-primary-text")?.textContent?.replace(/\s+/g, " ").trim() || "";
  const secondary = btn.querySelector?.(".picker-secondary-text")?.textContent?.replace(/\s+/g, " ").trim() || "";
  if (primary) return { model: primary, thinking: secondary };

  const pillContainer = btn.querySelector?.('[data-test-id="logo-pill-label-container"]');
  if (pillContainer) {
    const clone = pillContainer.cloneNode(true);
    for (const icon of clone.querySelectorAll?.("gem-icon, mat-icon, svg, .picker-secondary-text") ?? []) {
      icon.remove();
    }
    const txt = stripIconLigatures(joinElementTextWithSpaces(clone));
    if (txt) return { model: txt, thinking: secondary };
  }

  const aria = (btn.getAttribute?.("aria-label") || "").trim();
  for (const re of [
    /已选模型[：:]\s*(.+)$/,
    /当前模式为[“"]([^”"]+)[”"]/,
    /current\s+mode\s+is\s+[“"]?([^”"]+)[”"]?/i,
    /selected\s+model[：:]\s*(.+)$/i,
  ]) {
    const m = aria.match(re);
    if (m?.[1]) {
      const cleaned = stripIconLigatures(m[1].replace(/[“”"]/g, ""));
      const tm = cleaned.match(THINKING_SUFFIX_RE);
      return tm ? { model: cleaned.slice(0, tm.index).trim(), thinking: tm[1].trim() } : { model: cleaned, thinking: secondary };
    }
  }

  const liveTxt = stripIconLigatures(btn.innerText || btn.textContent || "");
  if (liveTxt && liveTxt.length <= 40) {
    const tm = liveTxt.match(THINKING_SUFFIX_RE);
    return tm ? { model: liveTxt.slice(0, tm.index).trim(), thinking: tm[1].trim() } : { model: liveTxt, thinking: secondary };
  }
  return { model: "", thinking: secondary };
}

export function readCurrentModelFromButton(btn) {
  return parseButtonModelAndThinking(btn).model;
}

export function readCurrentThinkingFromButton(btn) {
  return parseButtonModelAndThinking(btn).thinking;
}

function isPanelVisible(panel) {
  if (!panel || !panel.isConnected) return false;
  if (panel.getAttribute?.("aria-hidden") === "true" || panel.hidden) return false;
  if (panel.closest?.('[aria-hidden="true"], [hidden], [inert]')) return false;
  const cs = typeof getComputedStyle === "function" ? getComputedStyle(panel) : null;
  if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) return false;
  const rect = panel.getBoundingClientRect?.();
  if (rect && typeof window !== "undefined" && window.innerWidth > 0 && (rect.width < 40 || rect.height < 20)) {
    return false;
  }
  return true;
}

export function findAllOpenModelMenuPanels(doc, btn = null, extraTriggerEl = null) {
  const seen = new Set();
  const panels = [];
  const pushIfVisible = (panel) => {
    if (!panel || seen.has(panel) || !isPanelVisible(panel)) return;
    seen.add(panel);
    panels.push(panel);
  };
  const pushControlledPanels = (elNode) => {
    if (!elNode?.getAttribute) return;
    for (const attr of ["aria-controls", "aria-owns"]) {
      const raw = elNode.getAttribute(attr) || "";
      for (const id of raw.split(/\s+/).filter(Boolean)) {
        pushIfVisible(doc.getElementById?.(id));
      }
    }
  };

  pushControlledPanels(extraTriggerEl);
  pushControlledPanels(btn);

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

function extractCleanLines(itemEl) {
  if (!itemEl) return [];
  // 优先读取 live DOM 的 innerText（保留多行换行，避免 cloneNode 脱离文档后文字粘连）
  let raw = String(itemEl.innerText ?? "");
  if (!raw.includes("\n")) {
    const clone = itemEl.cloneNode(true);
    for (const junk of clone.querySelectorAll?.(
      "gem-icon, mat-icon, svg, i, [aria-hidden='true'], .mode-desc, .gem-menu-item-sublabel, .gem-menu-item-trailing-value, .gem-menu-item-badge, .mat-mdc-button-touch-target, .mat-ripple, .mat-focus-indicator, [class*='google-symbols'], [class*='material-symbols'], [class*='material-icons']"
    ) ?? []) {
      junk.remove();
    }
    raw = String(clone.innerText || clone.textContent || "");
  }
  const lines = [];
  for (const part of raw.split(/\r?\n/)) {
    const cleaned = stripIconLigatures(part);
    if (!cleaned || ICON_LIGATURE_SET.has(cleaned.toLowerCase()) || BADGE_ONLY_RE.test(cleaned)) continue;
    lines.push(cleaned);
  }
  return lines;
}

function extractOptionName(itemEl, { includeModelCodename = false } = {}) {
  if (!itemEl) return "";
  const titleNode = itemEl.querySelector?.(".mode-title, .gem-menu-item-label, .picker-primary-text");
  if (titleNode) {
    const cloneTitle = titleNode.cloneNode(true);
    for (const junk of cloneTitle.querySelectorAll?.(
      "gem-icon, mat-icon, svg, i, [aria-hidden='true'], .gem-menu-item-badge, [class*='google-symbols'], [class*='material-symbols'], [class*='material-icons']"
    ) ?? []) {
      junk.remove();
    }
    const clean = stripIconLigatures(joinElementTextWithSpaces(cloneTitle));
    if (clean && !ICON_LIGATURE_SET.has(clean.toLowerCase())) return clean;
  }

  const lines = extractCleanLines(itemEl);
  if (lines.length === 0) return "";
  const first = lines[0].replace(/\s+(?:新|new|beta|preview)$/i, "").trim() || lines[0];
  if (includeModelCodename && lines.length >= 2) {
    const second = lines[1];
    if (MODEL_CODENAME_RE.test(second) && !first.toLowerCase().includes(second.toLowerCase())) {
      return `${first} ${second}`;
    }
  }
  return first;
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
    const name = extractOptionName(item, { includeModelCodename: true });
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
    ".mode-check, .luminous-check-icon, mat-icon[fonticon='check'], mat-icon[fonticon='check_small'], gem-icon[fonticonname='check'], gem-icon[fonticonname='check_small'], mat-icon[data-mat-icon-name='check'], mat-icon[data-mat-icon-name='check_small']"
  );
  if (checkNode) {
    const cs = typeof getComputedStyle === "function" ? getComputedStyle(checkNode) : null;
    if (!cs || (cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0")) {
      return true;
    }
  }
  for (const icon of item.querySelectorAll?.("gem-icon, mat-icon, i, [class*='symbol'], [class*='icon'], [aria-hidden='true']") ?? []) {
    const t = (icon.textContent || "").trim().toLowerCase();
    if (t === "check" || t === "check_small" || t === "check_circle") {
      const cs = typeof getComputedStyle === "function" ? getComputedStyle(icon) : null;
      if (!cs || (cs.display !== "none" && cs.visibility !== "hidden" && cs.opacity !== "0")) return true;
    }
  }
  // 兼容 React + StyleX 混淆类名（无 google-symbols / aria-hidden），live innerText 会自动忽略 display:none 元素
  if (/(?:^|[\s\n])(?:check_small|check_circle)(?=[\s\n\u4e00-\u9fff]|$)/i.test(String(item.innerText || ""))) return true;
  return false;
}

export function extractThinkingOptionsFromPanel(panel) {
  const seenNames = new Set();
  const options = [];
  for (const item of querySelectableItemsInPanel(panel)) {
    // 排除主菜单里的子菜单触发项（例如 detached clone 文本拼接成「思考等级 低」而漏过 IGNORED_MENU_LABELS）
    if (isSubmenuTriggerItem(item)) continue;
    const name = extractOptionName(item);
    if (!name || IGNORED_MENU_LABELS.has(name.toLowerCase())) continue;
    if (/^(?:思考等级|thinking\s*level)/i.test(name)) continue;
    const key = name.toLowerCase();
    if (seenNames.has(key)) continue;
    seenNames.add(key);
    options.push({ name, el: item, selected: isOptionItemSelected(item) });
  }
  return options;
}
