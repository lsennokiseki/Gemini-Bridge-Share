export const BUILTIN_GEMINI_APPS = new Set([
  "google keep",
  "google tasks",
  "google drive",
  "google 云端硬盘",
  "google calendar",
  "google 日历",
  "google contacts",
  "contacts",
  "联系人",
  "google photos",
  "google 相册",
  "gemini notebook",
  "notebook",
  "gmail",
  "google docs",
  "google 文档",
  "google sheets",
  "google 表格",
  "google slides",
  "google 幻灯片",
  "google workspace",
  "workspace",
  "google maps",
  "google 地图",
  "google flights",
  "google 机票",
  "google hotels",
  "google 酒店",
  "youtube",
  "youtube music",
  "verify ai",
  "spotify",
  "whatsapp",
  "messages",
  "phone",
  "utilities",
  "openstax",
  "github",
  "google 商家资料",
  "google business profile",
]);

export function normalizeConnectorName(value) {
  return String(value ?? "")
    .replace(/[\u200b-\u200d\ufeff]/g, "")
    .replace(/^@+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function isSkillFooterText(text) {
  const s = String(text ?? "").trim().toLowerCase();
  return (
    s === "skill" ||
    s === "skills" ||
    s === "技能" ||
    s === "gems" ||
    /^查看所有\s*(skill|技能|gem)/.test(s) ||
    /^查看全部/.test(s) ||
    /^浏览.*(skill|技能|gem)/.test(s) ||
    /^管理.*(skill|技能|gem)/.test(s) ||
    /^探索.*(skill|技能|gem)/.test(s) ||
    /^更多.*(skill|技能|gem)/.test(s) ||
    /^view all\s*(skills?|gems?)/.test(s) ||
    /^see all\s*(skills?|gems?)/.test(s) ||
    /^manage\s*(skills?|gems?)/.test(s) ||
    /^explore\s*(skills?|gems?)/.test(s)
  );
}

export function isSkillHeaderText(text) {
  const s = String(text ?? "").trim().toLowerCase();
  return /^(?:skills?|gems?|技能|我的\s*skills?|我的技能)$/.test(s);
}

export function isAppHeaderText(text) {
  const s = String(text ?? "").trim().toLowerCase();
  return /^(?:关联应用|已关联的应用|应用|connected\s*apps?|apps?|extensions?)$/.test(s);
}

export function isAppFooterText(text) {
  const s = String(text ?? "").trim().toLowerCase();
  return (
    /^查看所有关联应用/.test(s) ||
    /^查看所有应用/.test(s) ||
    /^管理.*应用/.test(s) ||
    /^view all\s*(connected\s*)?(apps|extensions)/.test(s) ||
    /^see all\s*(connected\s*)?(apps|extensions)/.test(s) ||
    /^manage\s*(connected\s*)?(apps|extensions)/.test(s)
  );
}

export function isAttachmentMenuText(text) {
  const s = String(text ?? "").trim().toLowerCase();
  return (
    /^上传(?:文件|图片|照片|视频|音频)(?:$|[.。,，\s])/.test(s) ||
    /^从(?:google\s*)?云端硬盘添加(?:$|[.。,，\s])/.test(s) ||
    /^导入代码(?:$|[.。,，\s])/.test(s) ||
    /^upload\s+(?:files?|images?|photos?)(?:$|[.。,，\s])/.test(s) ||
    /^add\s+from\s+(?:google\s+)?drive(?:$|[.。,，\s])/.test(s) ||
    /^import\s+code(?:$|[.。,，\s])/.test(s)
  );
}

export function parseMentionMenuItem(elNode) {
  if (!elNode) return null;
  const aria = (elNode.getAttribute?.("aria-label") || "").trim();
  const rawInner = (elNode.innerText ?? elNode.textContent ?? "").trim();
  const rawText = rawInner || aria;
  if (!rawText) return null;

  const isSkillFooter = isSkillFooterText(rawText) || isSkillFooterText(aria);
  const isAppFooter = isAppFooterText(rawText) || isAppFooterText(aria);

  let titleText = "";
  const titleNode = elNode.querySelector?.(
    '[class*="title"], [class*="name"], [data-test-id*="title"], [data-test-id*="name"], strong, h3, h4'
  );
  if (titleNode) titleText = normalizeConnectorName(titleNode.textContent || "");
  if (!titleText) {
    const firstLine = (rawInner || aria)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find(Boolean) || "";
    const commaIdx = firstLine.search(/[,，]/);
    titleText = normalizeConnectorName(commaIdx > 0 ? firstLine.slice(0, commaIdx) : firstLine);
  }
  if (!titleText) return null;

  const isAttachment =
    isAttachmentMenuText(rawText) ||
    isAttachmentMenuText(aria) ||
    isAttachmentMenuText(titleText);

  const isNavLink =
    elNode.tagName === "A" ||
    Boolean(elNode.getAttribute?.("href")) ||
    Boolean(elNode.closest?.("a[href]")) ||
    Boolean(elNode.querySelector?.("a[href]"));

  return {
    el: elNode,
    name: titleText,
    rawText,
    isSkillFooter,
    isAppFooter,
    isAttachment,
    isFooterNav: isSkillFooter || isAppFooter || isNavLink || isAttachment,
  };
}

export function isElementVisibleForMention(elNode) {
  if (!elNode || !elNode.isConnected) return false;
  if (elNode.closest?.("[data-gemini-bridge-host]")) return false;
  if (elNode.getAttribute?.("aria-hidden") === "true" || elNode.hidden) return false;
  if (elNode.closest?.('[aria-hidden="true"], [hidden], [inert]')) return false;
  const style = typeof getComputedStyle === "function" ? getComputedStyle(elNode) : null;
  if (style && (style.display === "none" || style.visibility === "hidden")) return false;
  const rect = elNode.getBoundingClientRect?.();
  if (rect && (rect.width === 0 || rect.height === 0)) {
    if (typeof window !== "undefined" && window.innerWidth > 0 && !elNode.hasAttribute?.("data-gb-test-visible")) {
      return false;
    }
  }
  return true;
}

function querySelectorAllDeep(root, selector) {
  const out = [];
  const visit = (node) => {
    if (!node || typeof node.querySelectorAll !== "function") return;
    for (const found of node.querySelectorAll(selector)) out.push(found);
    for (const child of node.querySelectorAll("*")) {
      if (child.shadowRoot && !child.hasAttribute?.("data-gemini-bridge-host")) visit(child.shadowRoot);
    }
  };
  visit(root);
  return out;
}

export function extractConnectorMenuCandidates(doc, { allowDocFallback = true } = {}) {
  const overlayRoot = doc.querySelector?.(".cdk-overlay-container") || doc;
  const isNotFormChoice = (n) =>
    !n.closest?.('nav, aside, [role="navigation"], [role="radiogroup"]') &&
    !n.querySelector?.('input[type="radio"], input[type="checkbox"], [role="radio"], [role="checkbox"]');
  let rawNodes = [...overlayRoot.querySelectorAll('[role="menuitem"], [role="option"]')]
    .filter(isNotFormChoice)
    .filter(isElementVisibleForMention);
  if (rawNodes.length === 0 && overlayRoot !== doc && allowDocFallback) {
    rawNodes = [...doc.querySelectorAll('[role="menuitem"], [role="option"]')]
      .filter(isNotFormChoice)
      .filter(isElementVisibleForMention);
  }
  if (rawNodes.length === 0) {
    rawNodes = querySelectorAllDeep(overlayRoot, '[role="menuitem"], [role="option"]')
      .filter(isNotFormChoice)
      .filter(isElementVisibleForMention);
  }
  const parsed = rawNodes.map(parseMentionMenuItem).filter(Boolean);
  if (parsed.length === 0) {
    return { all: [], apps: [], customApps: [], skills: [], hasFooterAnchor: false, hasSectionHeader: false };
  }

  const headerNodes = [];
  const menuContainer =
    rawNodes[0]?.closest?.('.cdk-overlay-pane, [role="menu"], [role="listbox"], mat-action-list') || overlayRoot;
  if (menuContainer && typeof menuContainer.querySelectorAll === "function") {
    for (const candidate of menuContainer.querySelectorAll("*")) {
      if (!candidate || !candidate.isConnected) continue;
      if (candidate.closest?.('[data-gemini-bridge-host], [role="menuitem"], [role="option"]')) continue;
      if (candidate.querySelector?.('[role="menuitem"], [role="option"]')) continue;
      if (!isElementVisibleForMention(candidate)) continue;
      const txt = String(candidate.innerText ?? candidate.textContent ?? "").replace(/\s+/g, " ").trim();
      if (!txt || txt.length > 32) continue;
      if (isSkillHeaderText(txt)) headerNodes.push({ el: candidate, section: "skill" });
      else if (isAppHeaderText(txt)) headerNodes.push({ el: candidate, section: "app" });
    }
  }

  const resolveHeaderSection = (itemEl) => {
    if (!itemEl) return "";
    const groupEl = itemEl.closest?.('[role="group"]');
    if (groupEl) {
      const groupLabel = (groupEl.getAttribute?.("aria-label") || "").trim();
      if (isSkillHeaderText(groupLabel)) return "skill";
      if (isAppHeaderText(groupLabel)) return "app";
    }
    if (headerNodes.length > 0 && typeof itemEl.compareDocumentPosition === "function") {
      let matchedSection = "";
      for (const h of headerNodes) {
        if ((h.el.compareDocumentPosition(itemEl) & 4) !== 0) matchedSection = h.section;
      }
      if (matchedSection) return matchedSection;
    }
    const parent = itemEl.parentElement;
    if (parent && Array.isArray(parent.children)) {
      let matchedSection = "";
      for (const ch of parent.children) {
        if (ch === itemEl) break;
        const txt = String(ch.innerText ?? ch.textContent ?? "").replace(/\s+/g, " ").trim();
        if (isSkillHeaderText(txt)) matchedSection = "skill";
        else if (isAppHeaderText(txt)) matchedSection = "app";
      }
      if (matchedSection) return matchedSection;
    }
    return "";
  };

  const skillFooterIdx = parsed.findIndex((p) => p.isSkillFooter);
  const appFooterIdx = parsed.findIndex((p) => p.isAppFooter);
  const hasFooterAnchor = skillFooterIdx >= 0 || appFooterIdx >= 0;

  const items = [];
  let hasSectionHeader = false;
  for (let i = 0; i < parsed.length; i++) {
    const p = parsed[i];
    if (p.isFooterNav) continue;
    let section = "app";
    if (skillFooterIdx >= 0 && i < skillFooterIdx) section = "skill";
    else if (appFooterIdx >= 0 && i > appFooterIdx) section = "other";
    else {
      const hdrSec = resolveHeaderSection(p.el);
      if (hdrSec) {
        section = hdrSec;
        hasSectionHeader = true;
      }
    }
    items.push({ ...p, section });
  }

  const apps = items.filter((it) => it.section === "app");
  const skills = items.filter((it) => it.section === "skill");
  const customApps = apps.filter((it) => !BUILTIN_GEMINI_APPS.has(it.name.toLowerCase()));
  return { all: items, apps, customApps, skills, hasFooterAnchor, hasSectionHeader };
}

export function isGenuineMentionMenu(menu, wantedLower = "") {
  if (!menu || !Array.isArray(menu.all) || menu.all.length === 0) return false;
  if (
    wantedLower &&
    menu.all.some((it) => {
      const n = it.name.toLowerCase();
      return n === wantedLower || n.startsWith(wantedLower) || n.includes(wantedLower);
    })
  ) {
    return true;
  }
  if (menu.hasFooterAnchor || menu.hasSectionHeader) return true;
  if (menu.skills.length > 0) return true;
  if (menu.apps.some((it) => BUILTIN_GEMINI_APPS.has(it.name.toLowerCase()))) return true;
  return false;
}

export function findMatchedConnectorItem(menu, wantedLower) {
  if (!menu || !wantedLower) return null;
  const safeApps = (menu.apps || []).filter((it) => !it.isFooterNav);
  const safeAll = (menu.all || []).filter((it) => !it.isFooterNav && it.section !== "skill");
  const customApps = (menu.customApps || []).filter((it) => !it.isFooterNav);
  return (
    safeApps.find((it) => it.name.toLowerCase() === wantedLower) ||
    safeAll.find((it) => it.name.toLowerCase() === wantedLower) ||
    safeApps.find((it) => it.name.toLowerCase().startsWith(wantedLower)) ||
    safeAll.find((it) => it.name.toLowerCase().startsWith(wantedLower)) ||
    customApps.find((it) => it.name.toLowerCase().includes(wantedLower)) ||
    null
  );
}

export function buildConnectorFilterChunks(wanted) {
  const norm = normalizeConnectorName(wanted);
  if (!norm) return [];
  const parts = norm.split(/\s+/).filter(Boolean);
  if (parts.length > 1 && parts[0].length >= 2) {
    return [parts[0], " " + parts.slice(1).join(" ")];
  }
  return [norm];
}

export function dispatchSafeClick(elNode) {
  if (!elNode) return;
  const opts = { bubbles: true, cancelable: true, composed: true };
  try {
    if (typeof globalThis.PointerEvent === "function") {
      elNode.dispatchEvent(new globalThis.PointerEvent("pointerdown", opts));
    }
  } catch {}
  try {
    if (typeof globalThis.MouseEvent === "function") {
      elNode.dispatchEvent(new globalThis.MouseEvent("mousedown", opts));
      elNode.dispatchEvent(new globalThis.MouseEvent("mouseup", opts));
    }
  } catch {}
  elNode.click();
}

export function dismissFloatingMenus(doc) {
  const target = doc.activeElement || doc.body;
  const Ctor = typeof globalThis.KeyboardEvent === "function" ? globalThis.KeyboardEvent : globalThis.Event;
  if (!Ctor) return;
  for (const type of ["keydown", "keyup"]) {
    let esc = null;
    try {
      esc = new Ctor(type, { key: "Escape", code: "Escape", bubbles: true, cancelable: true, composed: true });
    } catch {
      esc = new Event(type, { bubbles: true, cancelable: true });
    }
    target?.dispatchEvent?.(esc);
    if (doc && target !== doc) doc.dispatchEvent?.(esc);
  }
}
