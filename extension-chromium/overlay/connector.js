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

  // 标题优先取显式标题元素，否则取首行（若首行含逗号描述，如 aria-label "Google Keep, This tool..." 则切首段）
  let titleText = "";
  const titleNode = elNode.querySelector?.(
    '[class*="title"], [class*="name"], [data-test-id*="title"], [data-test-id*="name"], strong, h3, h4'
  );
  if (titleNode) {
    titleText = normalizeConnectorName(titleNode.textContent || "");
  }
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

function isElementVisibleForMention(elNode) {
  if (!elNode || !elNode.isConnected) return false;
  if (elNode.closest?.("[data-gemini-bridge-host]")) return false;
  if (elNode.getAttribute?.("aria-hidden") === "true" || elNode.hidden) return false;
  if (elNode.closest?.('[aria-hidden="true"], [hidden], [inert]')) return false;
  const style = typeof getComputedStyle === "function" ? getComputedStyle(elNode) : null;
  if (style && (style.display === "none" || style.visibility === "hidden")) return false;
  const rect = elNode.getBoundingClientRect?.();
  if (rect && (rect.width === 0 || rect.height === 0)) {
    // 兼容无布局测试 DOM（所有元素 rect 全 0 且无 innerWidth 约束时跳过纯 0 判定）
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
    for (const found of node.querySelectorAll(selector)) {
      out.push(found);
    }
    for (const child of node.querySelectorAll("*")) {
      if (child.shadowRoot && !child.hasAttribute?.("data-gemini-bridge-host")) {
        visit(child.shadowRoot);
      }
    }
  };
  visit(root);
  return out;
}

export function extractConnectorMenuCandidates(doc, { allowDocFallback = true } = {}) {
  // Gemini @ 菜单位于 cdk-overlay-container 中；优先限定在该容器内查找，避免误点侧边栏、上传菜单或页面上的无关入口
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

  // 识别新版 Gemini @ 菜单顶部分组标题（如 "skill" / "关联应用"）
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
        if ((h.el.compareDocumentPosition(itemEl) & 4) !== 0) {
          matchedSection = h.section;
        }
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

  // 根据 Gemini 官方 @ 菜单锚点（查看所有 skill / 查看所有关联应用）切分区段
  const skillFooterIdx = parsed.findIndex((p) => p.isSkillFooter);
  const appFooterIdx = parsed.findIndex((p) => p.isAppFooter);
  const hasFooterAnchor = skillFooterIdx >= 0 || appFooterIdx >= 0;

  const items = [];
  let hasSectionHeader = false;
  for (let i = 0; i < parsed.length; i++) {
    const p = parsed[i];
    if (p.isFooterNav) continue;
    let section = "app";
    if (skillFooterIdx >= 0 && i < skillFooterIdx) {
      section = "skill";
    } else if (appFooterIdx >= 0 && i > appFooterIdx) {
      section = "other";
    } else {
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

function isGenuineMentionMenu(menu, wantedLower = "") {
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

export function findComposerEditor(doc, pillEl = null) {
  const selectors = [
    '[contenteditable="true"][role="textbox"]',
    'rich-textarea [contenteditable="true"]',
    '[contenteditable="true"]',
    "textarea",
  ];
  const scopes = pillEl && pillEl.isConnected ? [pillEl, doc] : [doc];
  for (const scope of scopes) {
    for (const sel of selectors) {
      for (const candidate of scope.querySelectorAll(sel)) {
        if (candidate.closest?.("[data-gemini-bridge-host]")) continue;
        const aria = (candidate.getAttribute?.("aria-label") || "").toLowerCase();
        if (aria.includes("搜索") || aria.includes("search")) continue;
        const rect = candidate.getBoundingClientRect?.();
        if (rect && rect.width === 0 && rect.height === 0 && !candidate.hasAttribute?.("data-gb-test-visible")) {
          continue;
        }
        return candidate;
      }
    }
  }
  return null;
}

const MENTION_CHIP_SELECTOR =
  '[data-at-mention-chip], [data-mention-tool-name], [contenteditable="false"], [class*="mention"], [class*="chip"], [data-mention], [data-extension-name]';

const isPlainLexicalTextSpan = (node) =>
  node?.tagName?.toLowerCase() === "span" &&
  node.getAttribute?.("data-lexical-text") === "true" &&
  !node.hasAttribute?.("data-at-mention-chip") &&
  !node.hasAttribute?.("data-mention-tool-name") &&
  node.getAttribute?.("contenteditable") !== "false";

export function hasConnectorMentionInEditor(editor, name) {
  const norm = normalizeConnectorName(name).toLowerCase();
  if (!editor || !norm) return false;
  const raw =
    editor.tagName === "TEXTAREA" || editor.tagName === "INPUT"
      ? String(editor.value ?? "")
      : String(editor.textContent ?? "");
  // Gemini 官方提及芯片文本以 \ufeff<Name>\ufeff 形式存在于富文本编辑器中（兼容改名后缀）
  const lower = raw.toLowerCase();
  if (lower.includes(`\ufeff${norm}\ufeff`)) return true;
  const escaped = norm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (new RegExp(`\\ufeff${escaped}[^\\ufeff]*\\ufeff`, "i").test(raw)) return true;
  const chipNodes = editor.querySelectorAll?.(MENTION_CHIP_SELECTOR);
  if (chipNodes) {
    for (const chip of chipNodes) {
      if (chip.getAttribute?.("data-at-mention-chip") === "false") continue;
      const chipText = normalizeConnectorName(
        chip.textContent || chip.getAttribute?.("data-extension-name") || ""
      ).toLowerCase();
      if (chipText === norm || chipText.startsWith(norm)) return true;
    }
  }
  return false;
}

export function getEditorPlainText(editor) {
  if (!editor) return "";
  if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") return String(editor.value ?? "");
  return String(editor.textContent ?? "");
}

function makeKeyEvent(type, key, code, shiftKey = false) {
  const Ctor = typeof globalThis.KeyboardEvent === "function" ? globalThis.KeyboardEvent : globalThis.Event;
  if (!Ctor) return null;
  try {
    return new Ctor(type, {
      key,
      code,
      shiftKey,
      bubbles: true,
      cancelable: true,
      composed: true,
    });
  } catch {
    return new Event(type, { bubbles: true, cancelable: true });
  }
}

export function makeInputEvent(type, inputType, data) {
  const Ctor = typeof globalThis.InputEvent === "function" ? globalThis.InputEvent : globalThis.Event;
  if (!Ctor) return null;
  try {
    return new Ctor(type, {
      inputType,
      data,
      bubbles: true,
      cancelable: type === "beforeinput",
      composed: true,
    });
  } catch {
    return new Event(type, { bubbles: true });
  }
}

function stripZeroWidth(value) {
  return String(value ?? "").replace(/[\u200b-\u200d\ufeff]/g, "");
}

export function findLastEditableBlock(editor) {
  let target = editor;
  let cur = editor;
  for (let depth = 0; depth < 6; depth++) {
    const children = cur?.children;
    if (!children || children.length === 0) break;
    const last = children[children.length - 1];
    const tag = last?.tagName?.toLowerCase();
    if (tag === "p" || tag === "div" || tag === "li" || tag === "blockquote" || tag === "pre" || /^h[1-6]$/.test(tag || "")) {
      target = last;
      cur = last;
      continue;
    }
    if (tag === "ul" || tag === "ol") {
      cur = last;
      continue;
    }
    break;
  }
  return target;
}

function findFirstEditableBlock(editor) {
  let target = editor;
  let cur = editor;
  for (let depth = 0; depth < 6; depth++) {
    const children = cur?.children;
    if (!children || children.length === 0) break;
    const first = children[0];
    const tag = first?.tagName?.toLowerCase();
    if (tag === "p" || tag === "div" || tag === "li" || tag === "blockquote" || tag === "pre" || /^h[1-6]$/.test(tag || "")) {
      target = first;
      cur = first;
      continue;
    }
    if (tag === "ul" || tag === "ol") {
      cur = first;
      continue;
    }
    break;
  }
  return target;
}

function findFirstTextNode(root) {
  if (!root) return null;
  if (root.nodeType === 3) return root;
  for (const child of root.childNodes || []) {
    if (child.nodeType === 3) return child;
    const nested = findFirstTextNode(child);
    if (nested) return nested;
  }
  return null;
}

function setRangeAtBlockOffset(block, offset, doc, skipZeroWidth = false) {
  const sel = globalThis.getSelection?.() || doc.defaultView?.getSelection?.();
  if (!sel || typeof doc.createRange !== "function" || !block) return;
  const range = doc.createRange();
  let remaining = Math.max(0, offset);
  let placed = false;

  const walk = (node) => {
    if (placed || !node) return;
    if (node.nodeType === 3) {
      const val = String(node.nodeValue ?? "");
      if (!skipZeroWidth) {
        if (remaining <= val.length) {
          range.setStart(node, remaining);
          range.collapse(true);
          placed = true;
        } else {
          remaining -= val.length;
        }
        return;
      }
      for (let i = 0; i < val.length; i++) {
        if (!/[\u200b-\u200d\ufeff]/.test(val[i])) {
          if (remaining === 0) {
            range.setStart(node, i);
            range.collapse(true);
            placed = true;
            return;
          }
          remaining -= 1;
        }
      }
      if (remaining === 0) {
        range.setStart(node, val.length);
        range.collapse(true);
        placed = true;
      }
      return;
    }
    for (const child of node.childNodes || []) {
      walk(child);
      if (placed) return;
    }
  };

  if (remaining === 0 && !skipZeroWidth) {
    const firstText = findFirstTextNode(block);
    if (firstText) {
      range.setStart(firstText, 0);
      range.collapse(true);
      placed = true;
    }
  } else {
    walk(block);
  }

  if (!placed) {
    range.setStart(block, 0);
    range.collapse(true);
  }
  sel.removeAllRanges();
  sel.addRange(range);
}

export function moveCaretToStart(editor, doc) {
  if (!editor) return;
  editor.focus?.();
  if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
    try {
      editor.setSelectionRange?.(0, 0);
    } catch {}
    return;
  }
  const block = findFirstEditableBlock(editor) || editor;
  setRangeAtBlockOffset(block, 0, doc);
}

export function moveCaretToEnd(editor, doc) {
  if (!editor) return;
  editor.focus?.();
  if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
    const len = String(editor.value ?? "").length;
    try {
      editor.setSelectionRange?.(len, len);
    } catch {}
    return;
  }
  const sel = globalThis.getSelection?.() || doc.defaultView?.getSelection?.();
  if (!sel || typeof doc.createRange !== "function") return;
  const range = doc.createRange();
  const block = findLastEditableBlock(editor) || editor;
  // 空 Quill 段落形如 <p><br></p>：光标应落在 <p> 偏移 0（<br> 之前），避免落在 <br> 之后偏位
  const hasRealText = stripZeroWidth(block.textContent || "").length > 0;
  const lastChild = block.lastChild;
  const endsWithBr = Boolean(lastChild && lastChild.nodeType === 1 && lastChild.tagName?.toLowerCase() === "br");
  if (!hasRealText && block.firstChild && block.firstChild.nodeType === 1 && block.firstChild.tagName?.toLowerCase() === "br") {
    range.setStart(block, 0);
    range.collapse(true);
  } else if (endsWithBr && block.childNodes && block.childNodes.length > 0) {
    range.setStart(block, block.childNodes.length - 1);
    range.collapse(true);
  } else {
    range.selectNodeContents(block);
    range.collapse(false);
  }
  sel.removeAllRanges();
  sel.addRange(range);
}

function fireAtMentionPoke(editor, doc) {
  const inp = makeInputEvent("input", "insertText", "@");
  if (inp) editor.dispatchEvent(inp);
  try {
    doc.dispatchEvent?.(new Event("selectionchange"));
  } catch {}
  const ku = makeKeyEvent("keyup", "@", "Digit2", true);
  if (ku) editor.dispatchEvent(ku);
}

function insertSingleTextAtCaret(editor, doc, ch, blockForFallback, atStart = false) {
  const before = getEditorPlainText(editor);
  // 严禁在 execCommand 之前同时派发 beforeinput，否则 Quill 会响应 beforeinput 插入一次、execCommand 再插一次变成重复字符
  let method = "none";
  if (typeof doc.execCommand === "function") {
    try {
      if (doc.execCommand("insertText", false, ch)) {
        method = "execCommand";
      }
    } catch {}
  }

  let current = getEditorPlainText(editor);
  if (current === before) {
    // 第 2 顺位：若 execCommand 未生效，再通过 beforeinput 让富文本框架自行插入
    const bi = makeInputEvent("beforeinput", "insertText", ch);
    if (bi) editor.dispatchEvent(bi);
    current = getEditorPlainText(editor);
    if (current !== before) method = "beforeinput";
  }

  if (current === before) {
    // 第 3 顺位：兜底插入文本节点并派发 input
    const block = blockForFallback || editor;
    if (atStart) {
      const firstText = findFirstTextNode(block);
      if (firstText) {
        firstText.nodeValue = ch + String(firstText.nodeValue ?? "");
      } else {
        const node = doc.createTextNode(ch);
        if (block.firstChild) block.insertBefore(node, block.firstChild);
        else block.append(node);
      }
      setRangeAtBlockOffset(block, ch.length, doc);
    } else {
      const node = doc.createTextNode(ch);
      if (block.firstChild && block.firstChild.nodeType === 1 && block.firstChild.tagName?.toLowerCase() === "br") {
        block.insertBefore(node, block.firstChild);
      } else {
        block.append(node);
      }
      moveCaretToEnd(editor, doc);
    }
    const inp = makeInputEvent("input", "insertText", ch);
    if (inp) editor.dispatchEvent(inp);
    method = "dom";
  }
  return method;
}

async function insertAtTriggerAtStart(editor, doc) {
  const firstChild = editor?.firstElementChild;
  const firstTag = firstChild?.tagName?.toLowerCase() || "";
  let prependedBlock = null;

  // 若首行是代码块、列表、引用或标题，先在顶部补一个干净的 <p> 再挂载工具，避免芯片落入代码块或列表项内
  if (firstChild && /^(pre|ul|ol|blockquote|table|h[1-6])$/.test(firstTag) && typeof doc.createElement === "function") {
    const p = doc.createElement("p");
    p.append(doc.createElement("br"));
    editor.insertBefore(p, firstChild);
    prependedBlock = p;
    await new Promise((r) => setTimeout(r, 16));
  }

  moveCaretToStart(editor, doc);
  await new Promise((r) => setTimeout(r, 16));

  const before = getEditorPlainText(editor);
  const cleanBefore = stripZeroWidth(before);
  if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
    const trailSpace = cleanBefore.trim().length > 0 && !/^\s/.test(cleanBefore) ? " " : "";
    editor.value = "@" + trailSpace + before;
    editor.setSelectionRange?.(1, 1);
    const inp = makeInputEvent("input", "insertText", "@");
    if (inp) editor.dispatchEvent(inp);
    return { method: "textarea", insertedText: "@" + trailSpace, position: "start", prependedBlock: null };
  }

  const firstBlock = findFirstEditableBlock(editor) || editor;
  const blockClean = stripZeroWidth(firstBlock.textContent || "");
  const needsTrailSpace = blockClean.trim().length > 0 && !/^\s/.test(blockClean);

  if (needsTrailSpace) {
    // 先单独插入分隔空格并让编辑器同步选区，再单独输入 '@'，避免 Gemini 把正文当成 @ 搜索词或漏识别多字符插入
    insertSingleTextAtCaret(editor, doc, " ", firstBlock, true);
    moveCaretToStart(editor, doc);
    await new Promise((r) => setTimeout(r, 20));
  }

  const beforeAt = getEditorPlainText(editor);
  const targetBlock = findFirstEditableBlock(editor) || editor;
  const method = insertSingleTextAtCaret(editor, doc, "@", targetBlock, true);

  // 防双重 "@@" 保险：若意外多插了一个 "@"，立即删掉多余那个
  const afterClean = stripZeroWidth(getEditorPlainText(editor));
  if (!stripZeroWidth(beforeAt).startsWith("@") && afterClean.startsWith("@@") && typeof doc.execCommand === "function") {
    try {
      setRangeAtBlockOffset(targetBlock, 2, doc);
      doc.execCommand("delete", false);
    } catch {}
  }

  setRangeAtBlockOffset(targetBlock, 1, doc, true);
  return {
    method,
    insertedText: needsTrailSpace ? "@ " : "@",
    queryPrefix: "@",
    trailingSpace: needsTrailSpace ? " " : "",
    position: "start",
    prependedBlock,
  };
}

function buildConnectorFilterChunks(wanted) {
  const norm = normalizeConnectorName(wanted);
  if (!norm) return [];
  const parts = norm.split(/\s+/).filter(Boolean);
  if (parts.length > 1 && parts[0].length >= 2) {
    return [parts[0], " " + parts.slice(1).join(" ")];
  }
  return [norm];
}

function insertQueryChunkAfterAt(editor, doc, chunk, prevQueryPrefix = "@") {
  if (!editor || !chunk) return "none";
  const prefixLen = stripZeroWidth(prevQueryPrefix).length;
  if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
    const cur = String(editor.value ?? "");
    const idx = cur.startsWith(prevQueryPrefix) ? prevQueryPrefix.length : cur.startsWith("@") ? 1 : 0;
    editor.value = cur.slice(0, idx) + chunk + cur.slice(idx);
    const nextPos = idx + chunk.length;
    editor.setSelectionRange?.(nextPos, nextPos);
    const inp = makeInputEvent("input", "insertText", chunk);
    if (inp) editor.dispatchEvent(inp);
    return "textarea";
  }

  if (doc.activeElement !== editor) editor.focus?.();
  const targetBlock = findFirstEditableBlock(editor) || editor;
  setRangeAtBlockOffset(targetBlock, prefixLen, doc, true);

  const before = getEditorPlainText(editor);
  let method = "none";
  if (typeof doc.execCommand === "function") {
    try {
      if (doc.execCommand("insertText", false, chunk)) {
        method = "execCommand";
      }
    } catch {}
  }

  let current = getEditorPlainText(editor);
  if (current === before) {
    const bi = makeInputEvent("beforeinput", "insertText", chunk);
    if (bi) editor.dispatchEvent(bi);
    current = getEditorPlainText(editor);
    if (current !== before) method = "beforeinput";
  }

  if (current === before) {
    const firstText = findFirstTextNode(targetBlock);
    if (firstText) {
      const val = String(firstText.nodeValue ?? "");
      let cut = 0;
      let visible = 0;
      while (cut < val.length && visible < prefixLen) {
        if (!/[\u200b-\u200d\ufeff]/.test(val[cut])) visible += 1;
        cut += 1;
      }
      firstText.nodeValue = val.slice(0, cut) + chunk + val.slice(cut);
    } else {
      const node = doc.createTextNode(chunk);
      if (targetBlock.firstChild) targetBlock.insertBefore(node, targetBlock.firstChild);
      else targetBlock.append(node);
    }
    const inp = makeInputEvent("input", "insertText", chunk);
    if (inp) editor.dispatchEvent(inp);
    method = "dom";
  }

  setRangeAtBlockOffset(targetBlock, prefixLen + chunk.length, doc, true);
  return method;
}

function findMatchedConnectorItem(menu, wantedLower) {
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

function revertAtTrigger(editor, doc, inserted = "@") {
  if (!editor) return;
  const info =
    typeof inserted === "string"
      ? { insertedText: inserted, queryPrefix: inserted, position: "end", prependedBlock: null }
      : {
          insertedText: inserted?.insertedText || "@",
          queryPrefix: inserted?.queryPrefix || inserted?.insertedText || "@",
          position: inserted?.position || "end",
          prependedBlock: inserted?.prependedBlock || null,
        };
  const suffix = info.insertedText || "@";
  const queryPrefix = info.queryPrefix || "@";

  if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
    const cur = String(editor.value ?? "");
    if (info.position === "start") {
      if (cur.startsWith(suffix)) {
        editor.value = cur.slice(suffix.length);
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      } else if (cur.startsWith(queryPrefix)) {
        editor.value = cur.slice(queryPrefix.length);
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      } else if (cur.startsWith("@")) {
        editor.value = cur.slice(1);
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      }
      return;
    }
    if (cur.endsWith(suffix)) {
      editor.value = cur.slice(0, -suffix.length);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    } else if (cur.endsWith("@")) {
      editor.value = cur.slice(0, -1);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
    }
    return;
  }

    if (info.position === "start") {
    const firstBlock = findFirstEditableBlock(editor) || editor;
    const blockClean = stripZeroWidth(firstBlock.textContent || "");
    const removeLen = blockClean.startsWith(suffix)
      ? suffix.length
      : blockClean.startsWith(queryPrefix)
        ? queryPrefix.length
        : blockClean.startsWith("@")
          ? 1
          : 0;
    if (removeLen > 0) {
      let removedByExec = false;
      const sel = globalThis.getSelection?.() || doc.defaultView?.getSelection?.();
      if (sel && typeof doc.createRange === "function" && typeof doc.execCommand === "function") {
        try {
          if (doc.activeElement !== editor) editor.focus?.();
          const beforeText = stripZeroWidth(getEditorPlainText(editor));
          setRangeAtBlockOffset(firstBlock, removeLen, doc, true);
          for (let i = 0; i < removeLen; i++) {
            doc.execCommand("delete", false);
          }
          if (stripZeroWidth(getEditorPlainText(editor)).length <= beforeText.length - removeLen) {
            removedByExec = true;
          }
        } catch {}
      }
      if (!removedByExec) {
        let leftToDrop = removeLen;
        const dropFromNode = (node) => {
          if (leftToDrop <= 0 || !node) return;
          if (node.nodeType === 3) {
            const val = String(node.nodeValue || "");
            let cut = 0;
            let visibleSeen = 0;
            while (cut < val.length && visibleSeen < leftToDrop) {
              if (!/[\u200b-\u200d\ufeff]/.test(val[cut])) visibleSeen += 1;
              cut += 1;
            }
            const rest = val.slice(cut);
            leftToDrop -= visibleSeen;
            if (rest.length > 0) node.nodeValue = rest;
            else node.remove();
            return;
          }
          for (const child of [...(node.childNodes || [])]) {
            dropFromNode(child);
            if (leftToDrop <= 0) break;
          }
        };
        dropFromNode(firstBlock);
        const inp = makeInputEvent("input", "deleteContentBackward", null);
        if (inp) editor.dispatchEvent(inp);
      }
      // 若整个编辑器仅含我们刚插入的 @ 触发词却仍残留（慢加载下 Quill 未同步删掉内部状态），用 selectAll+delete 彻底清空
      const remAfter = stripZeroWidth(getEditorPlainText(editor)).trim();
      if (
        remAfter &&
        (remAfter === suffix.trim() || remAfter === queryPrefix.trim() || /^@+$/.test(remAfter))
      ) {
        if (typeof doc.execCommand === "function") {
          try {
            if (doc.activeElement !== editor) editor.focus?.();
            doc.execCommand("selectAll", false);
            doc.execCommand("delete", false);
          } catch {}
        }
        const remFinal = stripZeroWidth(getEditorPlainText(editor)).trim();
        if (remFinal && (remFinal === suffix.trim() || remFinal === queryPrefix.trim() || /^@+$/.test(remFinal))) {
          for (const ch of [...(firstBlock.childNodes || [])]) {
            if (ch.nodeType === 3) ch.remove();
          }
          const inp = makeInputEvent("input", "deleteContentBackward", null);
          if (inp) editor.dispatchEvent(inp);
        }
      }
    }
    if (info.prependedBlock && info.prependedBlock.isConnected) {
      const rem = stripZeroWidth(info.prependedBlock.textContent || "").trim();
      if (!rem) info.prependedBlock.remove();
    }
    return;
  }

  const beforeRevert = getEditorPlainText(editor);
  const removeLen = beforeRevert.endsWith(suffix) ? suffix.length : beforeRevert.endsWith("@") ? 1 : 0;
  if (removeLen === 0) return;

  if (typeof doc.execCommand === "function") {
    try {
      if (doc.activeElement !== editor) editor.focus?.();
      moveCaretToEnd(editor, doc);
      for (let i = 0; i < removeLen; i++) {
        doc.execCommand("delete", false);
      }
      if (getEditorPlainText(editor).length <= beforeRevert.length - removeLen) {
        return;
      }
    } catch {}
  }

  // DOM 兜底清理末尾刚插入的 '@' 或 ' @'
  const block = findLastEditableBlock(editor) || editor;
  const lastNode = block?.lastChild;
  if (lastNode && lastNode.nodeType === 3) {
    const val = String(lastNode.nodeValue || "");
    let rest = null;
    if (val.endsWith(suffix)) rest = val.slice(0, -suffix.length);
    else if (val.endsWith("@")) rest = val.slice(0, -1);
    if (rest !== null) {
      if (rest.length > 0) lastNode.nodeValue = rest;
      else lastNode.remove();
      const inp = makeInputEvent("input", "deleteContentBackward", null);
      if (inp) editor.dispatchEvent(inp);
    }
  }
}

function dispatchSafeClick(elNode) {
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

function dismissFloatingMenus(doc) {
  const target = doc.activeElement || doc.body;
  for (const type of ["keydown", "keyup"]) {
    const esc = makeKeyEvent(type, "Escape", "Escape", false);
    if (esc) {
      target?.dispatchEvent?.(esc);
      if (doc && target !== doc) doc.dispatchEvent?.(esc);
    }
  }
}

function findMentionChipNode(editor, name) {
  const norm = normalizeConnectorName(name).toLowerCase();
  if (!editor || !norm) return null;
  const explicit = [...(editor.querySelectorAll?.(MENTION_CHIP_SELECTOR) || [])];
  const fallbackSpans = [...(editor.querySelectorAll?.("span") || [])].filter((n) => !isPlainLexicalTextSpan(n));
  const candidates = explicit.length > 0 ? [...explicit, ...fallbackSpans] : fallbackSpans;
  for (const node of candidates) {
    if (node.getAttribute?.("data-at-mention-chip") === "false") continue;
    const tag = node.tagName?.toLowerCase();
    const isNonEditable = node.getAttribute?.("contenteditable") === "false";
    if ((tag === "p" || tag === "div") && !isNonEditable) continue;
    const text = normalizeConnectorName(
      node.textContent || node.getAttribute?.("data-extension-name") || ""
    ).toLowerCase();
    if (text !== norm && !text.startsWith(norm)) continue;
    // 向上取完整的 inline blot 包装（如 Quill 外层 span），避免留下空的不可编辑外壳
    let cur = node;
    while (cur.parentElement && cur.parentElement !== editor) {
      const p = cur.parentElement;
      const pTag = p.tagName?.toLowerCase();
      if ((pTag === "p" || pTag === "div") && p.getAttribute?.("contenteditable") !== "false") break;
      const pText = normalizeConnectorName(p.textContent || "").toLowerCase();
      if (pText !== norm && !pText.startsWith(norm)) break;
      cur = p;
    }
    return cur;
  }
  return null;
}

export function deactivateGeminiConnector({ doc = document, pillEl = null, targetName = "" } = {}) {
  const editor = findComposerEditor(doc, pillEl);
  const wanted = normalizeConnectorName(targetName);
  if (!editor || !wanted) {
    return { status: "deactivated", removedFromEditor: false, name: wanted };
  }
  if (!hasConnectorMentionInEditor(editor, wanted)) {
    return { status: "deactivated", removedFromEditor: false, name: wanted };
  }

  if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
    const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const nextVal = String(editor.value ?? "")
      .replace(new RegExp(`\\s*\\ufeff${escaped}\\ufeff\\s*`, "gi"), " ")
      .replace(/^\s+|\s+$/g, "");
    editor.value = nextVal;
    const inp = makeInputEvent("input", "deleteContentBackward", null);
    if (inp) editor.dispatchEvent(inp);
    return { status: "deactivated", removedFromEditor: true, name: wanted };
  }

  editor.focus?.();
  let removed = false;
  for (let guard = 0; guard < 6; guard++) {
    const chip = findMentionChipNode(editor, wanted);
    if (!chip) break;
    removed = true;
    const sel = globalThis.getSelection?.() || doc.defaultView?.getSelection?.();
    let deletedByExec = false;
    if (sel && typeof doc.createRange === "function" && typeof doc.execCommand === "function") {
      try {
        const range = doc.createRange();
        range.selectNode(chip);
        // 若芯片前后紧邻多余分隔空格（如「文字 <芯片> 」），一并收掉避免留下孤立空格
        const nextSib = chip.nextSibling;
        const prevSib = chip.previousSibling;
        if (nextSib && nextSib.nodeType === 3 && /^\s/.test(String(nextSib.nodeValue || ""))) {
          range.setEnd(nextSib, 1);
        }
        if (prevSib && prevSib.nodeType === 3 && /\s$/.test(String(prevSib.nodeValue || ""))) {
          const prevVal = String(prevSib.nodeValue || "");
          if (prevVal.length > 0 && (!nextSib || !String(nextSib.nodeValue || "").trim())) {
            range.setStart(prevSib, prevVal.length - 1);
          }
        }
        sel.removeAllRanges();
        sel.addRange(range);
        deletedByExec = Boolean(doc.execCommand("delete", false));
      } catch {
        deletedByExec = false;
      }
    }
    if (!deletedByExec || chip.isConnected) {
      const nextSib = chip.nextSibling;
      chip.remove();
      if (nextSib && nextSib.nodeType === 3) {
        const cleaned = String(nextSib.nodeValue || "").replace(/^[\u200b-\u200d\ufeff]*\s?/, "");
        if (cleaned) nextSib.nodeValue = cleaned;
        else nextSib.remove();
      }
      const inp = makeInputEvent("input", "deleteContentBackward", null);
      if (inp) editor.dispatchEvent(inp);
    }
  }

  // 清理残留的纯零宽字符或芯片删除后遗留的孤立空白，方便恢复占位提示
  const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rawAfter = getEditorPlainText(editor);
  if (rawAfter.toLowerCase().includes(`\ufeff${wanted.toLowerCase()}\ufeff`)) {
    const cleanTextNodes = (root) => {
      for (const ch of [...(root?.childNodes || [])]) {
        if (ch.nodeType === 3) {
          if (String(ch.nodeValue || "").toLowerCase().includes(`\ufeff${wanted.toLowerCase()}\ufeff`)) {
            const cleaned = String(ch.nodeValue).replace(new RegExp(`\\s*\\ufeff${escaped}\\ufeff\\s*`, "gi"), " ").trim();
            if (cleaned) ch.nodeValue = cleaned;
            else ch.remove();
            removed = true;
          }
        } else if (ch.nodeType === 1) {
          cleanTextNodes(ch);
        }
      }
    };
    cleanTextNodes(editor);
    const inp = makeInputEvent("input", "deleteContentBackward", null);
    if (inp) editor.dispatchEvent(inp);
  }

  // 若清空后仅剩空白空格且无其他芯片，顺手删空让 Quill 恢复空态 placeholder
  const plainNow = getEditorPlainText(editor).replace(/[\u200b-\u200d\ufeff]/g, "");
  if (plainNow.length > 0 && plainNow.trim().length === 0 && typeof doc.execCommand === "function") {
    try {
      doc.execCommand("selectAll", false);
      doc.execCommand("delete", false);
    } catch {}
  }

  moveCaretToEnd(editor, doc);
  return { status: "deactivated", removedFromEditor: removed, name: wanted };
}

export async function activateGeminiConnector({
  doc = document,
  pillEl = null,
  targetName = "",
  timeoutMs = 2000,
  pollMs = 16,
  shouldAbortBeforeInsert = null,
  shouldAbort = null,
  abortOnUserInput = false,
} = {}) {
  const checkPreInsertAbort = () => {
    const preReason = shouldAbortBeforeInsert?.();
    if (preReason) return typeof preReason === "string" ? preReason : "aborted";
    const abortReason = shouldAbort?.();
    if (abortReason) return typeof abortReason === "string" ? abortReason : "aborted";
    return "";
  };
  const preAbortReason = checkPreInsertAbort();
  if (preAbortReason) {
    return { status: "aborted", reason: preAbortReason };
  }
  const editor = findComposerEditor(doc, pillEl);
  if (!editor) {
    return { status: "no_editor" };
  }
  const wanted = normalizeConnectorName(targetName);
  if (wanted && hasConnectorMentionInEditor(editor, wanted)) {
    moveCaretToEnd(editor, doc);
    return { status: "already_active", name: wanted };
  }

  const wantedLowerPre = wanted.toLowerCase();
  // 若当前 @ 菜单本来就已经打开，且确实像是 @ 应用菜单（非上传/无关弹层），才直接复用；否则主动插入 '@'
  let menu = extractConnectorMenuCandidates(doc, { allowDocFallback: false });
  const looksLikeMentionMenu =
    isGenuineMentionMenu(menu, wantedLowerPre) ||
    (menu.all.length > 0 &&
      (/@\S*$/.test(getEditorPlainText(editor)) ||
        /^@\S*/.test(stripZeroWidth(getEditorPlainText(editor)).trimStart())));
  if (!looksLikeMentionMenu) {
    menu = { all: [], apps: [], customApps: [], skills: [], hasFooterAnchor: false };
  }
  let inserted = { method: "reused", insertedText: "", queryPrefix: "@", trailingSpace: "", position: "start", prependedBlock: null };
  const rootEl = doc.documentElement;
  let suppressedOverlay = false;

  try {
    let wasEmptyBeforeAt = false;
    let menuOpenMs = 0;
    const isUserInputInterrupt = () => {
      if (!abortOnUserInput || !wasEmptyBeforeAt) return false;
      if (hasConnectorMentionInEditor(editor, wanted)) return false;
      const curNoZw = stripZeroWidth(getEditorPlainText(editor)).trim();
      const trigNoZw = stripZeroWidth(inserted.insertedText || "@").trim();
      return curNoZw.length > trigNoZw.length && curNoZw !== trigNoZw;
    };

    if (menu.all.length === 0) {
      let abortReason = "";
      // 若页面上有残留的无关菜单（如「上传和工具」子菜单），先发 Escape 关闭避免遮挡 @ 列表
      const openMenus = [...doc.querySelectorAll('[role="menu"]')].filter(isElementVisibleForMention);
      if (openMenus.length > 0) {
        dismissFloatingMenus(doc);
        await new Promise((r) => setTimeout(r, 36));
      }

      abortReason = checkPreInsertAbort();
      if (abortReason) {
        return { status: "aborted", reason: abortReason };
      }

      // 静默隐身即将弹出的原生 @ 菜单（保持真实几何与可点击性，仅肉眼 opacity:0 零闪烁）
      if (rootEl?.setAttribute) {
        rootEl.setAttribute("data-gb-activating-mention", "1");
        suppressedOverlay = true;
      }

      // 先点击并聚焦输入框，等一帧让焦点完全脱离 Shadow DOM 按钮、Quill/Angular 激活编辑态
      editor.click?.();
      editor.focus?.();
      await new Promise((r) => setTimeout(r, 50));

      abortReason = checkPreInsertAbort();
      if (abortReason) {
        return { status: "aborted", reason: abortReason };
      }

      // 若输入框草稿里本来就只有孤立残留的 '@'（或 '@@'），先清理干净再重新触发，避免拼成 '@@'
      const cleanExisting = stripZeroWidth(getEditorPlainText(editor));
      if (/^@+$/.test(cleanExisting.trim())) {
        revertAtTrigger(editor, doc, { insertedText: cleanExisting.trim(), position: "start" });
        await new Promise((r) => setTimeout(r, 25));
      }

      abortReason = checkPreInsertAbort();
      if (abortReason) {
        return { status: "aborted", reason: abortReason };
      }

      wasEmptyBeforeAt = stripZeroWidth(getEditorPlainText(editor)).trim().length === 0;
      inserted = await insertAtTriggerAtStart(editor, doc);

      const startedAt = Date.now();
      const deadline = startedAt + timeoutMs;
      let poked = false;
      while (Date.now() <= deadline) {
        const userEdited = isUserInputInterrupt();
        if (shouldAbort?.() || userEdited) {
          if (inserted.insertedText) revertAtTrigger(editor, doc, inserted);
          dismissFloatingMenus(doc);
          return { status: "aborted", reason: userEdited ? "user_edited" : "aborted" };
        }
        const elapsed = Date.now() - startedAt;
        // 前 600ms 严格只在 cdk-overlay-container 查找，防止页面上其他无关 role="option" 抢先截胡
        const candidateMenu = extractConnectorMenuCandidates(doc, { allowDocFallback: elapsed >= 600 });
        if (isGenuineMentionMenu(candidateMenu, wantedLowerPre)) {
          menu = candidateMenu;
          break;
        }
        if (!poked && elapsed >= 240) {
          poked = true;
          const cleanCur = stripZeroWidth(getEditorPlainText(editor));
          if (cleanCur.startsWith("@")) {
            if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
              editor.setSelectionRange?.(1, 1);
            } else {
              const firstBlock = findFirstEditableBlock(editor) || editor;
              setRangeAtBlockOffset(firstBlock, 1, doc, true);
            }
            fireAtMentionPoke(editor, doc);
          }
        }
        await new Promise((r) => setTimeout(r, pollMs));
      }
      menuOpenMs = Date.now() - startedAt;
    }

    if (shouldAbort?.()) {
      if (inserted.insertedText) revertAtTrigger(editor, doc, inserted);
      dismissFloatingMenus(doc);
      return { status: "aborted" };
    }

    if (!isGenuineMentionMenu(menu, wantedLowerPre)) {
      if (inserted.insertedText) revertAtTrigger(editor, doc, inserted);
      dismissFloatingMenus(doc);
      return { status: "menu_timeout" };
    }

    const wantedLower = wanted.toLowerCase();
    const initialMenu = menu;
    let matched = findMatchedConnectorItem(menu, wantedLower);
    let autoDetected = false;

    // 新版 Gemini @ 菜单会将 Skill 排在顶部并限制初始展示数量：仅输入 '@' 未必立刻露出目标应用；
    // 若初筛未找到目标，在 '@' 后补输入过滤词（如 'Gemini' → ' Bridge'）触发官方检索过滤
    if (!matched && wantedLower && inserted.method !== "reused") {
      const filterChunks = buildConnectorFilterChunks(wanted);
      for (let ci = 0; ci < filterChunks.length; ci++) {
        const chunk = filterChunks[ci];
        const prevQueryPrefix = inserted.queryPrefix || "@";
        inserted.queryPrefix = prevQueryPrefix + chunk;
        inserted.insertedText = inserted.queryPrefix + (inserted.trailingSpace || "");
        insertQueryChunkAfterAt(editor, doc, chunk, prevQueryPrefix);

        const chunkWaitMs = ci === 0 ? Math.min(850, Math.max(450, timeoutMs)) : 600;
        const chunkStartedAt = Date.now();
        const chunkDeadline = chunkStartedAt + chunkWaitMs;
        let pokedChunk = false;
        while (Date.now() <= chunkDeadline) {
          const userEdited = isUserInputInterrupt();
          if (shouldAbort?.() || userEdited) {
            if (inserted.insertedText) revertAtTrigger(editor, doc, inserted);
            dismissFloatingMenus(doc);
            return { status: "aborted", reason: userEdited ? "user_edited" : "aborted" };
          }
          const filteredMenu = extractConnectorMenuCandidates(doc, { allowDocFallback: true });
          const hit = findMatchedConnectorItem(filteredMenu, wantedLower);
          if (hit) {
            menu = filteredMenu;
            matched = hit;
            break;
          }
          const chunkElapsed = Date.now() - chunkStartedAt;
          if (!pokedChunk && chunkElapsed >= 220) {
            pokedChunk = true;
            try {
              doc.dispatchEvent?.(new Event("selectionchange"));
            } catch {}
            const lastCh = chunk.slice(-1);
            const ku = makeKeyEvent("keyup", lastCh, "", false);
            if (ku) editor.dispatchEvent(ku);
          }
          await new Promise((r) => setTimeout(r, pollMs));
        }
        if (matched) break;
      }
    }

    if (!matched) {
      const fallbackSource = initialMenu || menu;
      const nonBuiltin = (fallbackSource.all || []).filter(
        (it) => !it.isFooterNav && it.section !== "skill" && !BUILTIN_GEMINI_APPS.has(it.name.toLowerCase())
      );
      if (nonBuiltin.length > 0) {
        if (inserted.insertedText) revertAtTrigger(editor, doc, inserted);
        dismissFloatingMenus(doc);
        return {
          status: "needs_choice",
          candidates: nonBuiltin.map((it) => it.name),
        };
      } else {
        if (inserted.insertedText) revertAtTrigger(editor, doc, inserted);
        dismissFloatingMenus(doc);
        return {
          status: "not_found",
          wanted,
          availableApps: (fallbackSource.all || [])
            .filter((it) => it.section !== "skill" && !BUILTIN_GEMINI_APPS.has(it.name.toLowerCase()))
            .map((it) => it.name),
        };
      }
    }

    if (
      !matched ||
      matched.isFooterNav ||
      matched.isAttachment ||
      matched.section === "skill" ||
      isSkillFooterText(matched.name) ||
      isAppFooterText(matched.name) ||
      isAttachmentMenuText(matched.name) ||
      /技能|\bskills?\b|\bgems?\b|查看所有|查看全部|浏览|管理|探索|创建/i.test(matched.name)
    ) {
      if (inserted.insertedText) revertAtTrigger(editor, doc, inserted);
      dismissFloatingMenus(doc);
      return {
        status: "not_found",
        wanted,
        availableApps: menu.all
          .filter((it) => !BUILTIN_GEMINI_APPS.has(it.name.toLowerCase()))
          .map((it) => it.name),
      };
    }

    const beforeTextLen = getEditorPlainText(editor).length;
    dispatchSafeClick(matched.el);
    // 等待官方菜单彻底卸载再摘除透明遮罩，避免收尾闪出一帧残影
    const closeDeadline = Date.now() + 180;
    let menuClosed = false;
    while (Date.now() < closeDeadline) {
      if (!matched.el.isConnected || extractConnectorMenuCandidates(doc).all.length === 0) { menuClosed = true; break; }
      await new Promise((r) => setTimeout(r, 16));
    }
    // 确认工具芯片确实已落入编辑器，防止菜单假关闭时误报成功并遗留孤立 '@'
    const hasChipNow = () =>
      hasConnectorMentionInEditor(editor, matched.name) || Boolean(wanted && hasConnectorMentionInEditor(editor, wanted));
    const chipStart = Date.now(), chipDeadline = chipStart + 320;
    let chipVerified = hasChipNow();
    while (!chipVerified && Date.now() < chipDeadline) {
      if (shouldAbort?.()) break;
      await new Promise((r) => setTimeout(r, 20));
      chipVerified = hasChipNow();
    }
    const afterRaw = getEditorPlainText(editor);
    const diag = {
      matchedId: matched.el?.id || "", matchedTag: matched.el?.tagName?.toLowerCase() || "",
      matchedRole: matched.el?.getAttribute?.("role") || "", menuCount: menu.all.length, menuClosed,
      beforeTextLen, afterTextLen: afterRaw.length, menuOpenMs, chipConfirmMs: Date.now() - chipStart,
      hasNameAfter: Boolean(wanted && afterRaw.toLowerCase().includes(wanted.toLowerCase())),
    };
    if (!chipVerified) {
      if (inserted.insertedText) revertAtTrigger(editor, doc, inserted);
      dismissFloatingMenus(doc);
      return { status: "click_no_effect", name: matched.name, diag };
    }
    moveCaretToEnd(editor, doc);
    return { status: "activated", name: matched.name, autoDetected, diag };
  } finally {
    if (suppressedOverlay && rootEl?.removeAttribute) {
      rootEl.removeAttribute("data-gb-activating-mention");
    }
  }
}


export function isEditorEmptyForAutoActivate(editor) {
  if (!editor) return false;
  const cleaned = getEditorPlainText(editor).replace(/[\u200b-\u200d\ufeff\s]/g, "");
  return cleaned.length === 0;
}

