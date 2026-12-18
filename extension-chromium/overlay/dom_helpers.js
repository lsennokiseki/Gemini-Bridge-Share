import { findPromptEditor } from "./editor_adapter.js";

export function sanitizeCommandPrefixes(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    const cleaned = item.trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

export function supportsCommandPolicy(dash, rawPolicy = null) {
  return Boolean(
    dash?.capabilities?.command ||
      (rawPolicy && typeof rawPolicy === "object" && Object.prototype.hasOwnProperty.call(rawPolicy, "command"))
  );
}

export function defaultPolicy(connectionId, project, installedPlugins = [], withCommand = false) {
  const tasks = {};
  for (const t of project?.tasks ?? []) tasks[t] = "deny";
  const plugins = {};
  for (const pl of installedPlugins) {
    if (pl?.permissionKey) plugins[pl.permissionKey] = "deny";
  }
  const base = {
    connectionId,
    read: "deny",
    write: "deny",
    delete: "deny",
    push: "deny",
    power: "deny",
    tasks,
    plugins,
  };
  if (withCommand) {
    base.command = "deny";
    base.commandAllowPrefixes = [];
  }
  return base;
}

export function normalizePolicy(raw, connectionId, project, installedPlugins = [], withCommand = false) {
  const includeCommand = withCommand || Boolean(raw && Object.prototype.hasOwnProperty.call(raw, "command"));
  const base = defaultPolicy(connectionId, project, installedPlugins, includeCommand);
  if (!raw) return base;
  const pick = (v) => (v === "allow" || v === "ask" || v === "deny" ? v : "deny");
  const allowed = new Set(project?.tasks ?? []);
  const tasks = { ...base.tasks };
  if (raw.tasks && typeof raw.tasks === "object") {
    for (const [k, v] of Object.entries(raw.tasks)) {
      if (allowed.has(k)) tasks[k] = pick(v);
    }
  }
  const allowedPlugins = new Set(installedPlugins.map((pl) => pl?.permissionKey).filter(Boolean));
  const plugins = { ...base.plugins };
  if (raw.plugins && typeof raw.plugins === "object") {
    for (const [k, v] of Object.entries(raw.plugins)) {
      if (allowedPlugins.has(k)) plugins[k] = pick(v);
    }
  }
  const normalized = {
    connectionId: raw.connectionId || connectionId,
    read: pick(raw.read),
    write: pick(raw.write),
    delete: pick(raw.delete),
    push: pick(raw.push),
    power: pick(raw.power),
    tasks,
    plugins,
  };
  if (includeCommand) {
    normalized.command = pick(raw.command);
    normalized.commandAllowPrefixes = sanitizeCommandPrefixes(raw.commandAllowPrefixes);
  }
  return normalized;
}

// 审批模式：读取放行，其余均需确认
// 完全放开（自动放行）：全部核心、命令行、任务与已装插件权限均 allow（并同步联动自动跳过网页自带确认小卡）
export function buildPresetPolicy(mode, connectionId, project, installedPlugins = [], withCommand = false) {
  const val = mode === "auto" ? "allow" : "ask";
  const tasks = {};
  for (const t of project?.tasks ?? []) tasks[t] = val;
  const plugins = {};
  for (const pl of installedPlugins) {
    if (pl?.permissionKey) plugins[pl.permissionKey] = val;
  }
  const policy = {
    connectionId,
    read: "allow",
    write: val,
    delete: val,
    push: val,
    power: val,
    tasks,
    plugins,
  };
  if (withCommand) {
    policy.command = val;
    policy.commandAllowPrefixes = [];
  }
  return policy;
}

export function summarizeDiff(diffText) {
  const lines = diffText.split("\n");
  let add = 0;
  let del = 0;
  for (const l of lines) {
    if (l.startsWith("+") && !l.startsWith("+++")) add += 1;
    else if (l.startsWith("-") && !l.startsWith("---")) del += 1;
  }
  return { total: lines.length, add, del };
}

export function isEditableElement(node) {
  if (!node || !(node instanceof HTMLElement)) return false;
  const tag = node.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (node.isContentEditable) return true;
  return false;
}

export function isVisibleRect(rect, minW = 24, minH = 16) {
  return Boolean(
    rect &&
      rect.width >= minW &&
      rect.height >= minH &&
      rect.bottom > 0 &&
      rect.top < window.innerHeight &&
      rect.right > 0 &&
      rect.left < window.innerWidth
  );
}

export function buttonCleanText(node) {
  if (!node) return "";
  const raw = (node.innerText || node.textContent || "").replace(/\s+/g, " ").trim();
  if (raw) return raw;
  return (node.getAttribute?.("aria-label") || "").trim();
}

export function findComposerPill(rootDoc) {
  const explicit = rootDoc.querySelector("[data-gemini-bridge-composer]");
  if (explicit) return { pill: explicit, explicit: true };

  const prompt = findPromptEditor(rootDoc);
  const preferLowest = !/^\/(?:u\/\d+\/)?(?:app\/?)?$/.test(location.pathname || "/");
  const maxW = Math.min(window.innerWidth * 0.94, 1000);
  for (const sel of ["input-area-v2", ".text-input-field"]) {
    let best = null, bestBottom = -Infinity;
    for (const found of rootDoc.querySelectorAll(sel)) {
      const rect = found.getBoundingClientRect();
      if (!isVisibleRect(rect, 220, 34) || rect.width > maxW) continue;
      if (prompt) { if (found.contains?.(prompt)) return { pill: found, explicit: false }; continue; }
      if (!preferLowest) return { pill: found, explicit: false };
      if (rect.bottom > bestBottom) { bestBottom = rect.bottom; best = found; }
    }
    if (best) return { pill: best, explicit: false };
  }

  // 兜底：从真实可编辑输入框往上找最紧凑的输入胶囊外框（止于 input-container 之前）
  const fallbackBoxes = [...rootDoc.querySelectorAll('rich-textarea, [contenteditable="true"][role="textbox"], textarea')];
  const boxes = prompt ? [prompt, ...fallbackBoxes] : fallbackBoxes;
  for (const box of boxes) {
    const aria = (box.getAttribute("aria-label") || "").toLowerCase();
    if (aria.includes("搜索") || aria.includes("search")) continue;
    const r = box.getBoundingClientRect();
    if (!isVisibleRect(r, 150, 20)) continue;
    let best = box;
    let cur = box.parentElement;
    for (let depth = 0; depth < 6 && cur && cur !== rootDoc.body; depth++) {
      const tag = cur.tagName.toLowerCase();
      if (tag === "input-container" || cur.classList?.contains("input-area-container")) break;
      const cr = cur.getBoundingClientRect();
      if (cr.width > Math.min(window.innerWidth * 0.92, 980) || cr.height > 260) break;
      if (cr.width >= 220 && cr.height >= 34) best = cur;
      cur = cur.parentElement;
    }
    return { pill: best, explicit: false };
  }
  return null;
}

export function findModesInfo(rootDoc, pillRect) {
  const explicit = rootDoc.querySelector("[data-gemini-bridge-modes]");
  if (explicit) {
    const btns = [...explicit.querySelectorAll("button")].filter((b) => !b.hasAttribute("data-gb-bridge-mode-btn"));
    const chatBtn = btns.find((b) => /^(chat|对话)$/i.test(buttonCleanText(b))) || null;
    const taskBtn = btns.find((b) => /^(task|任务)$/i.test(buttonCleanText(b))) || null;
    const refBtn = taskBtn || btns[btns.length - 1] || null;
    return { container: explicit, insertAfter: refBtn, refBtn, chatBtn, taskBtn };
  }

  const candidates = [...rootDoc.querySelectorAll('button, [role="tab"], [role="button"], [role="radio"]')];
  const chatBtns = [];
  const taskBtns = [];
  for (const b of candidates) {
    if (b.hasAttribute("data-gb-bridge-mode-btn")) continue;
    if (b.closest?.("[data-gemini-bridge-host]") || b.closest?.('nav, aside, [role="navigation"]')) continue;
    if (b.disabled || b.getAttribute?.("aria-disabled") === "true") continue;
    const rect = b.getBoundingClientRect();
    if (!isVisibleRect(rect, 24, 18)) continue;
    if (pillRect && (rect.top < pillRect.bottom - 16 || rect.top > pillRect.bottom + 180)) continue;
    const text = buttonCleanText(b);
    const aria = (b.getAttribute("aria-label") || "").trim();
    if (/^(chat|对话)$/i.test(text) || /^(chat|对话)$/i.test(aria)) chatBtns.push({ el: b, rect });
    else if (/^(task|任务)$/i.test(text) || /^(task|任务)$/i.test(aria)) taskBtns.push({ el: b, rect });
  }

  for (const c of chatBtns) {
    for (const t of taskBtns) {
      if (Math.abs(c.rect.top - t.rect.top) > 28) continue;
      if (Math.abs(c.rect.left - t.rect.left) > 320) continue;
      // 向上查找包含两者的最小公共祖先（兼容 Angular 给每个按钮包 wrapper 的场景）
      const ancestors = [];
      let p = c.el.parentElement;
      for (let i = 0; i < 4 && p && p !== rootDoc.body; i++) {
        ancestors.push(p);
        p = p.parentElement;
      }
      let cur = t.el;
      while (cur && cur !== rootDoc.body) {
        if (ancestors.includes(cur.parentElement)) {
          return { container: cur.parentElement, insertAfter: cur, refBtn: t.el, chatBtn: c.el, taskBtn: t.el };
        }
        cur = cur.parentElement;
      }
    }
  }
  return null;
}

function collectExclusiveModeNodes(btn, sibling, container = null) {
  const nodes = [];
  let cur = btn;
  for (let depth = 0; depth < 3 && cur; depth++) {
    if (cur === container || cur.tagName === "BODY" || cur.tagName === "HTML") break;
    if (sibling && cur !== btn && cur.contains?.(sibling)) break;
    nodes.push(cur);
    cur = cur.parentElement;
  }
  return nodes;
}

function hasSelectedModeAttr(nodes) {
  for (const node of nodes) {
    if (!node) continue;
    if (
      node.getAttribute?.("aria-pressed") === "true" ||
      node.getAttribute?.("aria-selected") === "true" ||
      node.getAttribute?.("aria-checked") === "true" ||
      node.getAttribute?.("data-selected") === "true" ||
      node.hasAttribute?.("selected") ||
      node.hasAttribute?.("checked")
    ) {
      return true;
    }
  }
  return false;
}

function hasSelectedModeClass(nodes) {
  for (const node of nodes) {
    if (!node) continue;
    const rawCls =
      typeof node.className === "string"
        ? node.className
        : String(node.getAttribute?.("class") || "");
    if (!rawCls) continue;
    for (const token of rawCls.split(/\s+/)) {
      if (
        /^(?:selected|is-selected|active|is-active|checked|is-checked|current)$/i.test(token) ||
        /(?:^|[-_])(?:selected|checked)$/i.test(token)
      ) {
        return true;
      }
    }
  }
  return false;
}

function parseCssBgAlpha(bgColor) {
  const s = String(bgColor || "").trim().toLowerCase();
  if (!s || s === "transparent") return 0;
  const rgba = s.match(/^rgba\(\s*\d+\s*,\s*\d+\s*,\s*\d+\s*,\s*([0-9.]+)\s*\)$/);
  if (rgba) return Number(rgba[1]) || 0;
  if (/^rgb\(/.test(s)) return 1;
  const srgb = s.match(/\/\s*([0-9.]+%?)\s*\)$/);
  if (srgb) {
    const raw = srgb[1];
    return raw.endsWith("%") ? (Number(raw.slice(0, -1)) || 0) / 100 : Number(raw) || 0;
  }
  return /^color\(/.test(s) ? 1 : 0;
}

function measurePillVisualStyle(nodes) {
  let maxAlpha = 0;
  let hasShadow = false;
  if (typeof getComputedStyle !== "function") return { maxAlpha, hasShadow };
  for (const node of nodes) {
    if (!node) continue;
    try {
      const cs = getComputedStyle(node);
      if (!cs) continue;
      const alpha = parseCssBgAlpha(cs.backgroundColor);
      if (alpha > maxAlpha) maxAlpha = alpha;
      if (cs.boxShadow && cs.boxShadow !== "none") hasShadow = true;
    } catch {}
  }
  return { maxAlpha, hasShadow };
}

export function detectSelectedChatMode(chatBtn, taskBtn, container = null) {
  if (!chatBtn || !taskBtn) return "";
  const chatNodes = collectExclusiveModeNodes(chatBtn, taskBtn, container);
  const taskNodes = collectExclusiveModeNodes(taskBtn, chatBtn, container);

  const chatAttr = hasSelectedModeAttr(chatNodes);
  const taskAttr = hasSelectedModeAttr(taskNodes);
  if (chatAttr !== taskAttr) return chatAttr ? "chat" : "task";

  const chatCls = hasSelectedModeClass(chatNodes);
  const taskCls = hasSelectedModeClass(taskNodes);
  if (chatCls !== taskCls) return chatCls ? "chat" : "task";

  const chatVis = measurePillVisualStyle(chatNodes);
  const taskVis = measurePillVisualStyle(taskNodes);
  if (chatVis.hasShadow !== taskVis.hasShadow) return chatVis.hasShadow ? "chat" : "task";
  if (Math.abs(chatVis.maxAlpha - taskVis.maxAlpha) >= 0.35) {
    return chatVis.maxAlpha > taskVis.maxAlpha ? "chat" : "task";
  }

  return "";
}

export function detectPageTheme(doc) {
  const parseColor = (node) => {
    if (!node) return null;
    const bg = getComputedStyle(node).backgroundColor || "";
    const m = bg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*[,/]\s*([0-9.]+))?/i);
    if (!m) return null;
    const alpha = m[4] !== undefined ? Number(m[4]) : 1;
    if (Number.isFinite(alpha) && alpha === 0) return null;
    const lum = 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]);
    return lum > 160 ? "light" : "dark";
  };
  return parseColor(doc.body) ?? parseColor(doc.documentElement);
}

export const SHUTTLE_Z = 2147483000;

export function computeSafeZIndex(doc) {
  const overlay = doc.querySelector(".cdk-overlay-container");
  if (overlay) {
    const z = parseInt(getComputedStyle(overlay).zIndex, 10);
    if (Number.isFinite(z) && z > 20) {
      return Math.max(10, z - 8);
    }
  }
  return 992;
}

export const DOCK_HANDOFF_KEY = "gemini_bridge_dock_handoff_v1";

export function saveDockHandoff(rect, isHome) {
  if (!rect || !Number.isFinite(rect.top) || !Number.isFinite(rect.width) || rect.width < 110) return;
  try {
    sessionStorage.setItem(
      DOCK_HANDOFF_KEY,
      JSON.stringify({
        left: Math.round(rect.left),
        top: Math.round(rect.top),
        width: Math.round(rect.width),
        isHome: Boolean(isHome),
        ts: Date.now(),
      })
    );
  } catch {}
}

export function consumeDockHandoff(currentIsHome) {
  try {
    const raw = sessionStorage.getItem(DOCK_HANDOFF_KEY);
    if (!raw) return null;
    sessionStorage.removeItem(DOCK_HANDOFF_KEY);
    const saved = JSON.parse(raw);
    if (!saved || typeof saved !== "object") return null;
    if (Date.now() - Number(saved.ts || 0) > 2500) return null;
    if (Boolean(saved.isHome) === Boolean(currentIsHome)) return null;
    if (!Number.isFinite(saved.left) || !Number.isFinite(saved.top) || !Number.isFinite(saved.width)) return null;
    if (saved.width < 110) return null;
    return { left: saved.left, top: saved.top, width: saved.width, isHome: Boolean(saved.isHome) };
  } catch {
    return null;
  }
}

export function isHomeUrlPath(pathname = location.pathname || "/") {
  return /^\/(?:u\/\d+\/)?(?:app\/?)?$/.test(pathname);
}

export function redactGeminiPath(pathname) {
  if (pathname === null || pathname === undefined || String(pathname).trim() === "") {
    return "/";
  }
  const clean = String(pathname).split(/[?#]/)[0].trim() || "/";
  if (isHomeUrlPath(clean)) return "home";
  if (/^\/(?:u\/\d+\/)?app\/[^/]+/.test(clean)) {
    return clean.replace(/^(\/(?:u\/\d+\/)?app\/)[^/]+/, "$1<redacted>");
  }
  if (/^\/(?:u\/\d+\/)?gem\/[^/]+/.test(clean)) {
    return clean.replace(/^(\/(?:u\/\d+\/)?gem\/)[^/]+/, "$1<redacted>");
  }
  return clean.slice(0, 64);
}

export function isAutoActivateChatPath(pathname = location.pathname || "/") {
  return /^\/(?:u\/\d+\/)?(?:(?:app|agent)(?:\/[^/]+)?\/?)?$/.test(pathname);
}

export function hasVisibleChatTurn(doc) {
  const turns = doc.querySelectorAll('user-query, model-response, [data-test-id="user-query"], [data-test-id="model-response"]');
  if (!turns || turns.length === 0) return false;
  for (const node of turns) {
    if (!node.isConnected) continue;
    const cs = typeof getComputedStyle === "function" ? getComputedStyle(node) : null;
    if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) continue;
    if (typeof node.getBoundingClientRect === "function") {
      const r = node.getBoundingClientRect();
      if (r && (r.width > 0 || r.height > 0)) return true;
      if (!cs) return true;
      continue;
    }
    return true;
  }
  return false;
}

export function isHomePage(doc, modes) {
  if (!isHomeUrlPath(location.pathname || "/")) return false;
  if (modes) return true;
  return !hasVisibleChatTurn(doc);
}

export function estimateMainCenterX(doc, vw) {
  for (const sel of ["bard-sidenav", "side-navigation-v2", "mat-sidenav"]) {
    const nav = doc.querySelector(sel);
    if (!nav) continue;
    const r = nav.getBoundingClientRect();
    if (r.width >= 48 && r.width < vw * 0.45 && r.left <= 8 && r.right > 40) {
      return (r.right + vw) / 2;
    }
  }
  return vw / 2;
}

export function findChatScroller(doc) {
  for (const sel of [
    'infinite-scroller[data-test-id="chat-history-container"]',
    "infinite-scroller.chat-history",
    "chat-window-content infinite-scroller",
  ]) {
    const found = doc.querySelector(sel);
    if (found && found.clientHeight >= 160) return found;
  }
  const root = doc.querySelector("chat-window, main") || doc.body;
  let best = null;
  let bestArea = 0;
  for (const node of root.querySelectorAll("infinite-scroller, [class*='chat-history'], [class*='scroll']")) {
    const r = node.getBoundingClientRect();
    if (r.width < 320 || r.height < 180) continue;
    const oy = getComputedStyle(node).overflowY;
    if (oy !== "auto" && oy !== "scroll") continue;
    const area = r.width * r.height;
    if (area > bestArea) {
      bestArea = area;
      best = node;
    }
  }
  return best;
}

export function findHomeHeadingEl(doc, pillRect) {
  if (!pillRect) return null;
  const headings = doc.querySelectorAll('h1, [role="heading"]');
  let best = null;
  let bestTop = Infinity;
  for (const h of headings) {
    const r = h.getBoundingClientRect();
    if (!isVisibleRect(r, 80, 20)) continue;
    // 欢迎标题位于输入胶囊上方 8~240px 内，且水平与输入胶囊重叠
    if (r.bottom > pillRect.top + 8 || r.top < Math.max(40, pillRect.top - 240)) continue;
    if (r.right < pillRect.left || r.left > pillRect.right) continue;
    if (r.top < bestTop) {
      bestTop = r.top;
      best = h;
    }
  }
  return best;
}


export function pickAutoWebConsentButton(buttons) {
  return buttons?.persistentEl || buttons?.unspecifiedEl || buttons?.onceEl || null;
}

function normalizeConsentSource(text) {
  return String(text ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

export function isBridgeConsentCard(card, allowedNames = []) {
  if (!card) return false;
  const source = normalizeConsentSource(card.source);
  if (!source) return false;
  const allowed = (Array.isArray(allowedNames) ? allowedNames : [allowedNames])
    .map(normalizeConsentSource)
    .filter(Boolean);
  return allowed.length > 0 && allowed.includes(source);
}

export const USER_MESSAGE_SELECTOR =
  'user-query, user-query-content, .user-query-container, .query-text, .msg-user, [data-message-author-role="user"], [data-test-id="user-query"]';
export const MODEL_REPLY_SELECTOR =
  'model-response, message-content, .model-response-text, .msg-model, [data-message-author-role="model"], [data-message-author-role="assistant"], [data-test-id="model-response"]';
const USER_TURN_QUERY = 'user-query, user-query-content, .user-query-container, .query-text, [data-message-author-role="user"], [data-test-id="user-query"], section[aria-label]';
const USER_SECTION_LABEL_RE = /^(?:[你您](?:\s*\(\s*第\s*\d+\s*[轮輪]\s*\))?|You(?:\s*\(\s*Turn\s+\d+\s*\))?)$/i;
export function queryUserTurns(doc) {
  const out = [];
  for (const node of doc?.querySelectorAll?.(USER_TURN_QUERY) || []) {
    if (node.tagName?.toUpperCase?.() === "SECTION" && node.getAttribute?.("data-message-author-role") !== "user" && node.getAttribute?.("data-test-id") !== "user-query") {
      if (!node.closest?.("article") || node.closest?.(MODEL_REPLY_SELECTOR) || !USER_SECTION_LABEL_RE.test(String(node.getAttribute?.("aria-label") || "").normalize("NFKC").trim())) continue;
    }
    if (!out.at(-1)?.contains?.(node)) out.push(node);
  }
  return out;
}

export function isCodeInModelReply(codeEl) {
  if (!codeEl || typeof codeEl.closest !== "function") return false;
  if (codeEl.closest(USER_MESSAGE_SELECTOR)) return false;
  return Boolean(codeEl.closest(MODEL_REPLY_SELECTOR));
}

const POSIX_ROOT_PREFIX_RE =
  /^\/(home|mnt|Users|tmp|var|opt|srv|media|run|workspace|workspaces|projects|data|etc|usr|root|Volumes)\//;
const WINDOWS_ABS_PATH_RE = /^[a-zA-Z]:[\\/][^<>:"|?*\r\n]+$/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:(?:\/\/|mailto:|data:)/i;
const SHELL_META_RE = /[|&;<>`$]/;
const LINE_SUFFIX_RE = /(?::\d+(?:[-:]\d+)?|#L\d+(?:-L?\d+)?)$/;
const REL_FILE_EXT_RE = /\.[a-zA-Z0-9]{1,10}$/;
const KNOWN_ROOT_FILE_RE =
  /^(README|LICENSE|CHANGELOG|Makefile|Dockerfile|Gemfile|Procfile|SKILL)(\.[a-zA-Z0-9]+)?$|^[a-zA-Z0-9._-]+\.(md|txt|json|jsonc|ya?ml|toml|ini|env|sh|ps1|bat|py|js|mjs|cjs|ts|tsx|jsx|css|scss|html|xml|svg|png|jpe?g|webp|gif|mp4|mov|mp3|wav|pdf|gd|tscn|tres|cfg|lock|sql|rs|go|java|c|cpp|h|hpp)$/i;
const REL_DIR_PREFIX_RE =
  /^(?:\.[\\/]|(?:src|docs|backend|frontend|extension|plugins|scripts|skills|tests?|assets|public|components|pages|lib|app|config|dist|out|build|packages|remotion-promo|voiceover)[\\/])/i;
const DOMAIN_LIKE_RE = /^(?:[a-z0-9-]+\.)+(?:com|org|net|io|dev|ai|app|gov|edu|cn|co|me|local|invalid|example)$/i;

export function extractRevealableLocalPath(rawText, { projects = [], hasWorkspace = false } = {}) {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed || trimmed.length > 512) return null;
  if (/[\r\n\t\0]/.test(trimmed)) return null;
  if (URL_SCHEME_RE.test(trimmed)) return null;
  if (SHELL_META_RE.test(trimmed)) return null;
  if (trimmed.startsWith("-") || trimmed.startsWith("//") || trimmed.startsWith("\\\\")) return null;

  const candidate = trimmed.replace(LINE_SUFFIX_RE, "");
  if (!candidate || candidate === "/" || candidate === "." || candidate === "..") return null;

  if (WINDOWS_ABS_PATH_RE.test(candidate)) {
    return candidate;
  }

  if (candidate.startsWith("/")) {
    const projectRoots = (Array.isArray(projects) ? projects : [])
      .map((p) => String(p?.path ?? "").replace(/\/+$/, ""))
      .filter((p) => p.startsWith("/") && p.length > 1);
    if (projectRoots.some((root) => candidate === root || candidate.startsWith(`${root}/`))) {
      return candidate;
    }
    if (POSIX_ROOT_PREFIX_RE.test(candidate)) {
      return candidate;
    }
    if (/^\/[^/\s]+\/[^/\s]+\.[a-zA-Z0-9]{1,10}$/.test(candidate)) {
      return candidate;
    }
    return null;
  }

  if (!hasWorkspace) return null;
  if (candidate.startsWith("../") || candidate.startsWith("..\\") || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(candidate)) {
    return null;
  }
  if (candidate.includes("://") || candidate.includes("()")) return null;

  const hasSep = candidate.includes("/") || candidate.includes("\\");
  if (hasSep) {
    if (/\s{2,}/.test(candidate)) return null;
    const segments = candidate.split(/[\\/]/).filter(Boolean);
    if (segments.length === 0) return null;
    const first = segments[0];
    const last = segments[segments.length - 1];
    if (/\s/.test(first) && !REL_FILE_EXT_RE.test(last)) return null;
    if (REL_FILE_EXT_RE.test(last) || candidate.endsWith("/") || candidate.endsWith("\\") || REL_DIR_PREFIX_RE.test(candidate)) {
      return candidate;
    }
    return null;
  }

  if (!/\s/.test(candidate) && !DOMAIN_LIKE_RE.test(candidate) && KNOWN_ROOT_FILE_RE.test(candidate)) {
    return candidate;
  }
  return null;
}

