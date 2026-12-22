// 唯一编辑器 DOM/选区/写入/清理/发送适配层（严禁同帧双插，支持三层探测与运行时自纠正闭环）。
export const ENGINE = Object.freeze({ LEXICAL: "lexical", QUILL: "quill", TEXTAREA: "textarea", UNKNOWN: "unknown" });
const DEFAULT_TAG_PREFIXES = ["[Gemini Bridge 项目:", "[Gemini Bridge 会话:"];
const MENTION_CHIP_SELECTOR = '[data-at-mention-chip], [data-mention-tool-name], [data-lexical-text="true"][style*="mention-chip-icon"], [data-lexical-decorator="true"], [contenteditable="false"], [class*="mention"], [class*="chip"], [data-mention], [data-extension-name]';
const STYLEX_TOKEN_RE = /^x[a-z0-9]{5,8}$/;
const ZW_RE = /[\u200b-\u200d\ufeff]/g;
const engineCache = new WeakMap();
const stripZeroWidth = (v) => String(v ?? "").replace(ZW_RE, "");
const normalizeName = (v) => stripZeroWidth(v).replace(/^@+/, "").replace(/\s+/g, " ").trim();
const isTextControl = (ed) => ed?.tagName === "TEXTAREA" || ed?.tagName === "INPUT";
const classStr = (n) => (typeof n?.className === "string" ? n.className : "");

function getRecord(ed) {
  let rec = engineCache.get(ed);
  if (!rec) {
    rec = { engine: ENGINE.UNKNOWN, confidence: "none", workingInsertMethod: null, workingDeleteMethod: null, failedInsertMethods: new Set(), failedDeleteMethods: new Set() };
    engineCache.set(ed, rec);
  }
  return rec;
}

function hasAttrPrefix(node, prefixes) {
  const attrs = node?.attributes;
  if (!attrs || typeof attrs.length !== "number") return false;
  for (let i = 0; i < attrs.length; i++) if (prefixes.some((p) => (attrs[i]?.name || "").startsWith(p))) return true;
  return false;
}

function detectTier1(ed) {
  if (!ed) return null;
  if (isTextControl(ed)) return ENGINE.TEXTAREA;
  if (ed.hasAttribute?.("data-lexical-editor") || ed.querySelector?.("[data-lexical-text], [data-lexical-decorator]")) return ENGINE.LEXICAL;
  if (ed.classList?.contains?.("ql-editor") || /(?:^|\s)ql-editor(?:\s|$)/.test(classStr(ed)) || ed.closest?.("rich-textarea, .ql-container")) return ENGINE.QUILL;
  if (ed.querySelector?.("[data-at-mention-chip]")) return ENGINE.LEXICAL;
  return null;
}

function resolveEngineRecord(ed, pillEl = null) {
  if (!ed || (typeof ed !== "object" && typeof ed !== "function")) {
    return { engine: ENGINE.UNKNOWN, confidence: "none", workingInsertMethod: null, workingDeleteMethod: null, failedInsertMethods: new Set(), failedDeleteMethods: new Set() };
  }
  const rec = getRecord(ed);
  const t1 = detectTier1(ed);
  if (t1) { rec.engine = t1; rec.confidence = "high"; return rec; }
  if (rec.confidence === "high" || rec.confidence === "learned") return rec;
  let cur = ed, hasAngular = false, hasAnyQl = false, hasBaseUi = false;
  const hasBaseUiIn = (n) => Boolean(String(n?.id || "").startsWith("base-ui-") || n?.hasAttribute?.("data-base-ui-tooltip-trigger") || n?.querySelector?.('[id^="base-ui-"], [data-base-ui-tooltip-trigger]'));
  for (let depth = 0; cur && depth <= 3; depth++) {
    const tag = cur.tagName?.toUpperCase?.() || "";
    if (tag === "BODY" || tag === "HTML") break;
    if (hasAttrPrefix(cur, ["_ngcontent-", "ng-reflect-"])) hasAngular = true;
    if (/(?:^|\s)ql-[a-z0-9-]+/i.test(classStr(cur))) hasAnyQl = true;
    if (hasBaseUiIn(cur)) hasBaseUi = true;
    cur = cur.parentElement;
  }
  if (hasAngular) { rec.engine = ENGINE.QUILL; rec.confidence = "heuristic"; return rec; }
  if (pillEl && hasBaseUiIn(pillEl)) hasBaseUi = true;
  if (!hasAnyQl && (classStr(ed).split(/\s+/).filter((c) => STYLEX_TOKEN_RE.test(c)).length >= 3 || hasBaseUi)) {
    rec.engine = ENGINE.LEXICAL; rec.confidence = "heuristic"; return rec;
  }
  rec.engine = ENGINE.UNKNOWN; rec.confidence = "none"; return rec;
}

export function detectEditorEngine(editor, { pillEl = null } = {}) {
  const rec = resolveEngineRecord(editor, pillEl);
  return { engine: rec.engine, confidence: rec.confidence, workingInsertMethod: rec.workingInsertMethod, workingDeleteMethod: rec.workingDeleteMethod };
}

const readChipName = (n) =>
  normalizeName(
    n.textContent ||
      n.getAttribute?.("data-mention-tool-name") ||
      n.getAttribute?.("data-mention") ||
      n.getAttribute?.("data-extension-name") ||
      n.getAttribute?.("aria-label") ||
      ""
  ).toLowerCase();

export function findPromptEditor(scope) {
  let best = null, bestBottom = -Infinity;
  for (const c of scope?.querySelectorAll?.('[data-lexical-editor="true"]') || []) {
    if (c.getAttribute?.("contenteditable") !== "true") continue;
    if (!c.closest?.("form") || c.closest?.("[data-gemini-bridge-host]")) continue;
    const aria = (c.getAttribute?.("aria-label") || "").toLowerCase();
    if (aria.includes("搜索") || aria.includes("search")) continue;
    const r = c.getBoundingClientRect?.();
    const hasSize = r && typeof r.width === "number" && typeof r.height === "number";
    if (hasSize && r.width === 0 && r.height === 0 && !c.hasAttribute?.("data-gb-test-visible")) continue;
    const bottom = typeof r?.bottom === "number" && Number.isFinite(r.bottom) ? r.bottom : 0;
    if (!best || bottom >= bestBottom) { best = c; bestBottom = bottom; }
  }
  return best;
}

export function findComposerEditor(doc, pillEl = null) {
  const scopes = pillEl?.isConnected ? [pillEl, doc] : [doc];
  for (const scope of scopes) {
    const lex = findPromptEditor(scope);
    if (lex) return lex;
  }
  const sels = ['[contenteditable="true"][role="textbox"]', 'rich-textarea [contenteditable="true"]', '[contenteditable="true"]', "textarea"];
  for (const scope of scopes) {
    for (const sel of sels) {
      for (const c of scope.querySelectorAll?.(sel) || []) {
        if (c.closest?.("[data-gemini-bridge-host]")) continue;
        const aria = (c.getAttribute?.("aria-label") || "").toLowerCase();
        if (aria.includes("搜索") || aria.includes("search")) continue;
        const r = c.getBoundingClientRect?.();
        if (r && r.width === 0 && r.height === 0 && !c.hasAttribute?.("data-gb-test-visible")) continue;
        return c;
      }
    }
  }
  return null;
}

export function getEditorPlainText(editor) {
  return !editor ? "" : isTextControl(editor) ? String(editor.value ?? "") : String(editor.textContent ?? "");
}

function makeEvent(kind, type, opts) {
  const Ctor = kind === "input" ? globalThis.InputEvent : globalThis.KeyboardEvent;
  if (typeof Ctor === "function") { try { return new Ctor(type, opts); } catch {} }
  const ev = new Event(type, { bubbles: Boolean(opts.bubbles), cancelable: Boolean(opts.cancelable), composed: Boolean(opts.composed) });
  for (const [k, v] of Object.entries(opts)) {
    if (k === "bubbles" || k === "cancelable" || k === "composed") continue;
    if (!(k in ev)) { try { Object.defineProperty(ev, k, { value: v, configurable: true }); } catch {} }
  }
  return ev;
}
const makeInputEvent = (type, inputType, data) => makeEvent("input", type, { inputType, data, bubbles: true, cancelable: type === "beforeinput", composed: true });
const makeKeyEvent = (type, key, code, shiftKey = false) => makeEvent("key", type, { key, code, shiftKey, bubbles: true, cancelable: true, composed: true });

function findEditableBlock(ed, fromStart) {
  let target = ed, cur = ed;
  for (let depth = 0; depth < 6 && cur?.children?.length; depth++) {
    const edge = cur.children[fromStart ? 0 : cur.children.length - 1];
    const tag = edge?.tagName?.toLowerCase() || "";
    if (/^(p|div|li|blockquote|pre|h[1-6])$/.test(tag)) { target = cur = edge; continue; }
    if (tag === "ul" || tag === "ol") { cur = edge; continue; }
    break;
  }
  return target;
}

function findFirstTextNode(root) {
  if (!root) return null;
  if (root.nodeType === 3) return root;
  for (const ch of root.childNodes || []) { const hit = findFirstTextNode(ch); if (hit) return hit; }
  return null;
}

function findLastTextNode(root) {
  if (!root) return null;
  if (root.nodeType === 3) return root;
  const kids = root.childNodes || [];
  for (let i = kids.length - 1; i >= 0; i--) { const hit = findLastTextNode(kids[i]); if (hit) return hit; }
  return null;
}

function locateTextPoint(block, offset, skipZeroWidth) {
  let rem = Math.max(0, offset), hit = null;
  const walk = (node) => {
    if (hit || !node) return;
    if (node.nodeType === 3) {
      const val = String(node.nodeValue ?? "");
      if (!skipZeroWidth) { if (rem <= val.length) hit = { node, index: rem }; else rem -= val.length; return; }
      for (let i = 0; i < val.length; i++) {
        if (!/[\u200b-\u200d\ufeff]/.test(val[i])) { if (rem === 0) { hit = { node, index: i }; return; } rem -= 1; }
      }
      if (rem === 0) hit = { node, index: val.length };
      return;
    }
    for (const ch of node.childNodes || []) { walk(ch); if (hit) return; }
  };
  if (rem === 0 && !skipZeroWidth) { const first = findFirstTextNode(block); if (first) return { node: first, index: 0 }; }
  walk(block);
  return hit;
}

const isPlainLexicalSpan = (n) => n?.tagName?.toLowerCase() === "span" && n.getAttribute?.("data-lexical-text") === "true" && !String(n.getAttribute?.("style") || "").includes("mention-chip-icon") && !n.hasAttribute?.("data-at-mention-chip") && !n.hasAttribute?.("data-mention-tool-name") && n.getAttribute?.("contenteditable") !== "false";
const waitMs = (ms, signal) => (ms <= 0 || signal?.aborted) ? Promise.resolve() : new Promise((resolve) => {
  let done = false;
  const fin = () => { if (done) return; done = true; clearTimeout(t); signal?.removeEventListener?.("abort", fin); resolve(); };
  const t = setTimeout(fin, ms);
  signal?.addEventListener?.("abort", fin, { once: true });
});

function buildMethodOrder(rec, kind) {
  if (rec.engine === ENGINE.TEXTAREA) return ["textarea"];
  const working = kind === "delete" ? rec.workingDeleteMethod : rec.workingInsertMethod;
  const failed = kind === "delete" ? rec.failedDeleteMethods : rec.failedInsertMethods;
  const base = rec.engine === ENGINE.LEXICAL ? ["beforeinput", "execCommand", "dom"] : ["execCommand", "beforeinput", "dom"];
  const ordered = working && base.includes(working) ? [working, ...base.filter((m) => m !== working)] : base;
  const filtered = ordered.filter((m) => !failed.has(m));
  return filtered.length > 0 ? filtered : ["dom"];
}

function recordMethodOutcome(ed, rec, kind, method, ok, pillEl) {
  const failed = kind === "delete" ? rec.failedDeleteMethods : rec.failedInsertMethods;
  const t1 = detectTier1(ed);
  if (t1) { rec.engine = t1; rec.confidence = "high"; }
  if (ok) {
    failed.delete(method);
    if (kind === "delete") rec.workingDeleteMethod = method; else rec.workingInsertMethod = method;
    if (rec.confidence !== "high" && method !== "dom" && method !== "textarea") {
      if (method === "beforeinput" && failed.has("execCommand")) { rec.engine = ENGINE.LEXICAL; rec.confidence = "learned"; }
      else if (method === "execCommand" && failed.has("beforeinput")) { rec.engine = ENGINE.QUILL; rec.confidence = "learned"; }
    }
    return;
  }
  if (method !== "dom" && method !== "textarea") {
    failed.add(method);
    if (kind === "delete" && rec.workingDeleteMethod === method) rec.workingDeleteMethod = null;
    if (kind === "insert" && rec.workingInsertMethod === method) rec.workingInsertMethod = null;
  }
  if (!t1 && pillEl) resolveEngineRecord(ed, pillEl);
}

function isSendButtonEl(btn) {
  if (!btn || btn.disabled || btn.getAttribute?.("aria-disabled") === "true") return false;
  if (btn.matches?.('[aria-label*="Stop" i], [aria-label*="停止"], [aria-label*="中断"], .stop')) return false;
  return Boolean(btn.matches?.('[aria-label*="Send" i], [aria-label*="发送"], [aria-label*="Submit" i], [aria-label*="提交"], [data-test-id*="send" i], .send-button') || btn.closest?.(".send-button-container"));
}

export function createEditorAdapter({ doc = globalThis.document || null, getPillEl = () => null } = {}) {
  const getSel = () => globalThis.getSelection?.() || doc?.defaultView?.getSelection?.() || null;
  const findEditor = (pillEl = null) => findComposerEditor(doc, pillEl || getPillEl());
  const findSendButton = (pillEl = null) => { const s = pillEl || getPillEl(); if (!s) return null; for (const b of s.querySelectorAll?.("button") || []) if (isSendButtonEl(b)) return b; return null; };
  const getPlainText = (ed) => getEditorPlainText(ed);
  const isEmpty = (ed) => Boolean(ed) && stripZeroWidth(getPlainText(ed)).replace(/\s/g, "").length === 0;
  const hasTag = (edOrText, prefixes = DEFAULT_TAG_PREFIXES) => {
    const txt = typeof edOrText === "string" ? edOrText : getPlainText(edOrText);
    return prefixes.some((p) => txt.includes(p));
  };
  const focus = (ed) => { if (ed && doc?.activeElement !== ed) ed.focus?.(); };

  function setCaretOffset(ed, offset, { block = null, skipZeroWidth = false } = {}) {
    if (!ed) return;
    if (isTextControl(ed)) { const pos = Math.max(0, Math.min(offset, String(ed.value ?? "").length)); try { ed.setSelectionRange?.(pos, pos); } catch {} return; }
    const sel = getSel();
    if (!sel || typeof doc.createRange !== "function") return;
    const targetBlock = block || findEditableBlock(ed, true) || ed;
    const r = doc.createRange(), hit = locateTextPoint(targetBlock, offset, skipZeroWidth);
    if (hit) r.setStart(hit.node, hit.index); else r.setStart(targetBlock, 0);
    r.collapse?.(true); sel.removeAllRanges(); sel.addRange(r);
  }

  function selectRangeInBlock(block, startOff, endOff, skipZeroWidth = true) {
    const sel = getSel();
    if (!sel || typeof doc.createRange !== "function" || !block) return false;
    const r = doc.createRange(), sHit = locateTextPoint(block, startOff, skipZeroWidth), eHit = locateTextPoint(block, endOff, skipZeroWidth);
    if (sHit && eHit && typeof r.setEnd === "function") {
      r.setStart(sHit.node, sHit.index); r.setEnd(eHit.node, eHit.index); sel.removeAllRanges(); sel.addRange(r); return true;
    }
    if (eHit) r.setStart(eHit.node, eHit.index); else r.setStart(block, 0);
    r.collapse?.(true); sel.removeAllRanges(); sel.addRange(r); return false;
  }

  function moveCaretToStart(ed) { if (!ed) return; focus(ed); setCaretOffset(ed, 0, { block: isTextControl(ed) ? null : findEditableBlock(ed, true) }); }
  function moveCaretToEnd(ed) {
    if (!ed) return;
    focus(ed);
    if (isTextControl(ed)) { const len = String(ed.value ?? "").length; try { ed.setSelectionRange?.(len, len); } catch {} return; }
    const sel = getSel();
    if (!sel || typeof doc.createRange !== "function") return;
    const r = doc.createRange(), block = findEditableBlock(ed, false) || ed;
    const hasReal = stripZeroWidth(block.textContent || "").length > 0;
    const endsBr = block.lastChild?.nodeType === 1 && block.lastChild.tagName?.toLowerCase() === "br";
    if (!hasReal && block.firstChild?.nodeType === 1 && block.firstChild.tagName?.toLowerCase() === "br") { r.setStart(block, 0); r.collapse?.(true); }
    else if (endsBr && block.childNodes?.length > 0) { r.setStart(block, block.childNodes.length - 1); r.collapse?.(true); }
    else { r.selectNodeContents?.(block); r.collapse?.(false); }
    sel.removeAllRanges(); sel.addRange(r);
  }

  function hasMentionChip(ed, name) {
    const norm = normalizeName(name).toLowerCase();
    if (!ed || !norm) return false;
    const raw = getPlainText(ed);
    if (raw.toLowerCase().includes(`\ufeff${norm}\ufeff`)) return true;
    const esc = norm.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`\\ufeff${esc}[^\\ufeff]*\\ufeff`, "i").test(raw)) return true;
    for (const chip of ed.querySelectorAll?.(MENTION_CHIP_SELECTOR) || []) {
      if (chip.getAttribute?.("data-at-mention-chip") === "false") continue;
      const t = readChipName(chip);
      if (t === norm || t.startsWith(norm)) return true;
    }
    return false;
  }

  function findMentionChipNode(ed, name) {
    const norm = normalizeName(name).toLowerCase();
    if (!ed || !norm) return null;
    const explicit = [...(ed.querySelectorAll?.(MENTION_CHIP_SELECTOR) || [])];
    const spans = [...(ed.querySelectorAll?.("span") || [])].filter((n) => !isPlainLexicalSpan(n));
    for (const node of explicit.length > 0 ? [...explicit, ...spans] : spans) {
      if (node.getAttribute?.("data-at-mention-chip") === "false") continue;
      const tag = node.tagName?.toLowerCase();
      if ((tag === "p" || tag === "div") && node.getAttribute?.("contenteditable") !== "false") continue;
      const t = readChipName(node);
      if (t !== norm && !t.startsWith(norm)) continue;
      let cur = node;
      while (cur.parentElement && cur.parentElement !== ed) {
        const p = cur.parentElement, pt = normalizeName(p.textContent || "").toLowerCase();
        if (((p.tagName?.toLowerCase() === "p" || p.tagName?.toLowerCase() === "div") && p.getAttribute?.("contenteditable") !== "false") || (pt !== norm && !pt.startsWith(norm))) break;
        cur = p;
      }
      return cur;
    }
    return null;
  }

  async function ensureLeadingParagraph(ed, signal) {
    const first = ed?.firstElementChild, tag = first?.tagName?.toLowerCase() || "";
    if (!first || !/^(pre|ul|ol|blockquote|table|h[1-6])$/.test(tag) || typeof doc.createElement !== "function") return null;
    const p = doc.createElement("p"); p.append(doc.createElement("br")); ed.insertBefore(p, first);
    await waitMs(16, signal);
    return p;
  }

  function applyDomInsert(ed, text, position, offset, skipZeroWidth) {
    const block = findEditableBlock(ed, position !== "end") || ed;
    if (position === "start") {
      const ft = findFirstTextNode(block);
      if (ft) ft.nodeValue = text + String(ft.nodeValue ?? "");
      else { const tn = doc.createTextNode(text); if (block.firstChild) block.insertBefore(tn, block.firstChild); else block.append(tn); }
      setCaretOffset(ed, text.length, { block });
    } else if (position === "caret" && Number.isFinite(offset)) {
      const hit = locateTextPoint(block, offset, skipZeroWidth);
      if (hit) { const v = String(hit.node.nodeValue ?? ""); hit.node.nodeValue = v.slice(0, hit.index) + text + v.slice(hit.index); }
      else { const tn = doc.createTextNode(text); if (block.firstChild) block.insertBefore(tn, block.firstChild); else block.append(tn); }
      setCaretOffset(ed, offset + stripZeroWidth(text).length, { block, skipZeroWidth: true });
    } else {
      const tn = doc.createTextNode(text);
      if (block.firstChild?.nodeType === 1 && block.firstChild.tagName?.toLowerCase() === "br") block.insertBefore(tn, block.firstChild);
      else if (typeof block.appendChild === "function") block.appendChild(tn); else block.append(tn);
      moveCaretToEnd(ed);
    }
    const inp = makeInputEvent("input", "insertText", text); if (inp) ed.dispatchEvent?.(inp);
  }

  function applyInsertMethod(ed, text, method, { position = "end", offset = null, skipZeroWidth = true } = {}) {
    if (!ed || !text) return { dispatched: false, accepted: false };
    try {
      if (method === "textarea" || isTextControl(ed)) {
        const cur = String(ed.value ?? "");
        const pos = position === "start" ? 0 : position === "caret" && Number.isFinite(offset) ? Math.max(0, Math.min(offset, cur.length)) : cur.length;
        ed.value = cur.slice(0, pos) + text + cur.slice(pos);
        try { ed.setSelectionRange?.(pos + text.length, pos + text.length); } catch {}
        const inp = makeInputEvent("input", "insertText", text); if (inp) ed.dispatchEvent?.(inp);
        return { dispatched: true, accepted: true };
      }
      focus(ed);
      if (position === "start") moveCaretToStart(ed);
      else if (position === "end") moveCaretToEnd(ed);
      else if (position === "caret" && Number.isFinite(offset)) setCaretOffset(ed, offset, { block: findEditableBlock(ed, true), skipZeroWidth });
      if (method === "beforeinput") {
        const bi = makeInputEvent("beforeinput", "insertText", text);
        if (bi) ed.dispatchEvent?.(bi);
        return { dispatched: Boolean(bi), accepted: Boolean(bi?.defaultPrevented) };
      }
      if (method === "execCommand") {
        if (typeof doc.execCommand !== "function") return { dispatched: false, accepted: false };
        return { dispatched: true, accepted: Boolean(doc.execCommand("insertText", false, text)) };
      }
      applyDomInsert(ed, text, position, offset, skipZeroWidth);
      return { dispatched: true, accepted: true };
    } catch { return { dispatched: false, accepted: false }; }
  }

  async function insertTextAndVerify(ed, text, opts = {}) {
    const { position = "end", offset = null, skipZeroWidth = true, verifyFn, retryDelayMs = 45, signal } = opts;
    if (!ed || !text) return { ok: false, method: "none", engine: ENGINE.UNKNOWN, attempts: 0, aborted: false };
    if (signal?.aborted) return { ok: false, method: "none", engine: detectEditorEngine(ed).engine, attempts: 0, aborted: true };
    const pillEl = opts.pillEl || getPillEl(), rec = resolveEngineRecord(ed, pillEl);
    const before = getPlainText(ed), check = typeof verifyFn === "function" ? verifyFn : () => getPlainText(ed) !== before;
    let attempts = 0, lastMethod = "none";
    for (const method of buildMethodOrder(rec, "insert")) {
      if (signal?.aborted) return { ok: false, method: lastMethod, engine: rec.engine, attempts, aborted: true };
      const step = applyInsertMethod(ed, text, method, { position, offset, skipZeroWidth });
      if (!step.dispatched) { if (method !== "dom" && method !== "textarea") recordMethodOutcome(ed, rec, "insert", method, false, pillEl); continue; }
      attempts += 1; lastMethod = method;
      let ok = Boolean(check());
      if (ok && method === "execCommand") { await Promise.resolve(); ok = Boolean(check()); }
      if (!ok) {
        await waitMs(retryDelayMs, signal);
        if (signal?.aborted) return { ok: false, method: lastMethod, engine: rec.engine, attempts, aborted: true };
        ok = Boolean(check());
      }
      recordMethodOutcome(ed, rec, "insert", method, ok, pillEl);
      if (ok) return { ok: true, method, engine: rec.engine, attempts, aborted: false };
    }
    return { ok: false, method: lastMethod, engine: rec.engine, attempts, aborted: false };
  }

  function applyDomDeletePrefix(ed, block, removeLen, position, suffix) {
    if (position === "start") {
      let left = removeLen;
      const drop = (node) => {
        if (left <= 0 || !node) return;
        if (node.nodeType === 3) {
          const val = String(node.nodeValue ?? ""); let cut = 0, vis = 0;
          while (cut < val.length && vis < left) { if (!/[\u200b-\u200d\ufeff]/.test(val[cut])) vis += 1; cut += 1; }
          const rest = val.slice(cut); left -= vis;
          if (rest.length > 0) node.nodeValue = rest; else node.remove?.();
          return;
        }
        for (const ch of [...(node.childNodes || [])]) { drop(ch); if (left <= 0) break; }
      };
      drop(block);
    } else if (block?.lastChild?.nodeType === 3) {
      const val = String(block.lastChild.nodeValue ?? "");
      const rest = val.endsWith(suffix) ? val.slice(0, -suffix.length) : val.endsWith("@") ? val.slice(0, -1) : null;
      if (rest !== null) { if (rest.length > 0) block.lastChild.nodeValue = rest; else block.lastChild.remove?.(); }
    }
    const inp = makeInputEvent("input", "deleteContentBackward", null); if (inp) ed.dispatchEvent?.(inp);
  }

  async function revertPrefix(ed, inserted = "@", { signal, waitMs: delay = 36 } = {}) {
    if (!ed) return { cleaned: true, remainingText: "", method: "none" };
    const info = typeof inserted === "string"
      ? { insertedText: inserted, queryPrefix: inserted, position: "end", prependedBlock: null }
      : { insertedText: inserted?.insertedText || "@", queryPrefix: inserted?.queryPrefix || inserted?.insertedText || "@", position: inserted?.position || "end", prependedBlock: inserted?.prependedBlock || null };
    const suffix = info.insertedText || "@", queryPrefix = info.queryPrefix || "@";
    const pillEl = getPillEl(), rec = resolveEngineRecord(ed, pillEl);
    if (isTextControl(ed)) {
      const cur = String(ed.value ?? "");
      const cand = info.position === "start" ? [suffix, queryPrefix, "@"].find((p) => cur.startsWith(p)) : [suffix, "@"].find((p) => cur.endsWith(p));
      if (cand) { ed.value = info.position === "start" ? cur.slice(cand.length) : cur.slice(0, -cand.length); const inp = makeInputEvent("input", "deleteContentBackward", null); if (inp) ed.dispatchEvent?.(inp); }
      return { cleaned: true, remainingText: stripZeroWidth(ed.value), method: "textarea" };
    }
    const block = findEditableBlock(ed, info.position === "start") || ed;
    const blockClean = stripZeroWidth(block.textContent || "");
    const removeLen = info.position === "start"
      ? (blockClean.startsWith(suffix) ? suffix.length : blockClean.startsWith(queryPrefix) ? queryPrefix.length : blockClean.startsWith("@") ? 1 : 0)
      : (blockClean.endsWith(suffix) ? suffix.length : blockClean.endsWith("@") ? 1 : 0);
    let methodUsed = "none";
    if (removeLen > 0) {
      const beforeLen = stripZeroWidth(getPlainText(ed)).length;
      const isGone = () => stripZeroWidth(getPlainText(ed)).length <= Math.max(0, beforeLen - removeLen);
      for (const method of buildMethodOrder(rec, "delete")) {
        focus(ed);
        if (method === "beforeinput") {
          const spanned = info.position === "start" ? selectRangeInBlock(block, 0, removeLen, true) : selectRangeInBlock(block, Math.max(0, blockClean.length - removeLen), blockClean.length, true);
          for (let i = 0; i < (spanned ? 1 : removeLen); i++) { const bi = makeInputEvent("beforeinput", "deleteContentBackward", null); if (bi) ed.dispatchEvent?.(bi); }
          await waitMs(delay, signal);
        } else if (method === "execCommand" && typeof doc.execCommand === "function") {
          try { if (info.position === "start") setCaretOffset(ed, removeLen, { block, skipZeroWidth: true }); else moveCaretToEnd(ed); for (let i = 0; i < removeLen; i++) doc.execCommand("delete", false); } catch {}
          if (isGone()) await Promise.resolve();
          if (!isGone()) await waitMs(Math.min(delay, 20), signal);
        } else if (method === "dom") applyDomDeletePrefix(ed, block, removeLen, info.position, suffix);
        else continue;
        methodUsed = method;
        const ok = isGone();
        recordMethodOutcome(ed, rec, "delete", method, ok, pillEl);
        if (ok) break;
      }
      const remAfter = stripZeroWidth(getPlainText(ed)).trim();
      if (remAfter && (remAfter === suffix.trim() || remAfter === queryPrefix.trim() || /^@+$/.test(remAfter))) {
        focus(ed);
        const sel = getSel();
        if (sel && typeof doc.createRange === "function") { try { const r = doc.createRange(); r.selectNodeContents?.(ed); sel.removeAllRanges(); sel.addRange(r); } catch {} }
        const biAll = makeInputEvent("beforeinput", "deleteContentBackward", null); if (biAll) ed.dispatchEvent?.(biAll);
        await waitMs(delay, signal);
        if (stripZeroWidth(getPlainText(ed)).trim() && typeof doc.execCommand === "function") { try { doc.execCommand("selectAll", false); doc.execCommand("delete", false); } catch {} }
        if (stripZeroWidth(getPlainText(ed)).trim()) { for (const ch of [...(block.childNodes || [])]) if (ch.nodeType === 3) ch.remove?.(); const inp = makeInputEvent("input", "deleteContentBackward", null); if (inp) ed.dispatchEvent?.(inp); }
        methodUsed = methodUsed === "none" ? "selectAll" : `${methodUsed}+selectAll`;
      }
    }
    if (info.prependedBlock?.isConnected && !stripZeroWidth(info.prependedBlock.textContent || "").trim()) info.prependedBlock.remove?.();
    const remainingText = stripZeroWidth(getPlainText(ed));
    return { cleaned: !remainingText.startsWith("@") && remainingText.trim() !== suffix.trim(), remainingText, method: methodUsed };
  }

  function fireBeforeInputDelete(ed, range, inputType = "deleteContentBackward") {
    let bi = null;
    if (range && typeof globalThis.StaticRange === "function" && typeof globalThis.InputEvent === "function") {
      try {
        const sr = new globalThis.StaticRange({ startContainer: range.startContainer, startOffset: range.startOffset, endContainer: range.endContainer, endOffset: range.endOffset });
        bi = new globalThis.InputEvent("beforeinput", { inputType, data: null, bubbles: true, cancelable: true, composed: true, targetRanges: [sr] });
      } catch { bi = null; }
    }
    if (!bi) bi = makeInputEvent("beforeinput", inputType, null);
    if (bi) ed.dispatchEvent?.(bi);
    return bi;
  }

  function selectChipRange(chip, { collapseEnd = false, forceSelectNode = false } = {}) {
    const sel = getSel();
    if (!sel || typeof doc.createRange !== "function" || !chip) return null;
    const r = doc.createRange();
    try {
      const ft = !forceSelectNode ? findFirstTextNode(chip) : null, lt = !forceSelectNode ? findLastTextNode(chip) : null;
      if (collapseEnd) {
        if (lt) { r.setStart(lt, String(lt.nodeValue ?? "").length); r.collapse?.(true); }
        else if (typeof r.setStartAfter === "function") { r.setStartAfter(chip); r.collapse?.(true); }
        else { r.selectNode?.(chip); r.collapse?.(false); }
      } else if (ft && lt && typeof r.setEnd === "function") {
        r.setStart(ft, 0); r.setEnd(lt, String(lt.nodeValue ?? "").length);
      } else { r.selectNode?.(chip); }
      sel.removeAllRanges(); sel.addRange(r);
      try { doc.dispatchEvent?.(new Event("selectionchange")); } catch {}
      return r;
    } catch { return null; }
  }

  function selectAllInEditor(ed) {
    const sel = getSel();
    if (!sel || typeof doc.createRange !== "function" || !ed) return null;
    try {
      const r = doc.createRange();
      const ft = findFirstTextNode(ed), lt = findLastTextNode(ed);
      if (ft && lt && typeof r.setEnd === "function") { r.setStart(ft, 0); r.setEnd(lt, String(lt.nodeValue ?? "").length); }
      else r.selectNodeContents?.(ed);
      sel.removeAllRanges(); sel.addRange(r);
      try { doc.dispatchEvent?.(new Event("selectionchange")); } catch {}
      return r;
    } catch { return null; }
  }

  function stripBomMentions(ed, wanted, esc) {
    if (!getPlainText(ed).toLowerCase().includes(`\ufeff${wanted.toLowerCase()}\ufeff`)) return false;
    let changed = false;
    const strip = (root) => { for (const ch of [...(root?.childNodes || [])]) { if (ch.nodeType === 3 && String(ch.nodeValue || "").toLowerCase().includes(`\ufeff${wanted.toLowerCase()}\ufeff`)) { const c = String(ch.nodeValue).replace(new RegExp(`\\s*\\ufeff${esc}\\ufeff\\s*`, "gi"), " ").trim(); if (c) ch.nodeValue = c; else ch.remove?.(); changed = true; } else if (ch.nodeType === 1) strip(ch); } };
    strip(ed);
    const inp = makeInputEvent("input", "deleteContentBackward", null); if (inp) ed.dispatchEvent?.(inp);
    return changed;
  }

  function removeMentionChipDom(ed, wanted) {
    let removed = false;
    for (let guard = 0; guard < 6; guard++) {
      const chip = findMentionChipNode(ed, wanted); if (!chip) break;
      removed = true;
      const nextSib = chip.nextSibling; chip.remove?.();
      if (nextSib?.nodeType === 3) { const c = String(nextSib.nodeValue || "").replace(/^[\u200b-\u200d\ufeff]*\s?/, ""); if (c) nextSib.nodeValue = c; else nextSib.remove?.(); }
      const inp = makeInputEvent("input", "deleteContentBackward", null); if (inp) ed.dispatchEvent?.(inp);
    }
    return removed;
  }

  function removeMentionChip(ed, targetName) {
    const wanted = normalizeName(targetName);
    if (!ed || !wanted || !hasMentionChip(ed, wanted)) return { removed: false, method: "none" };
    const esc = wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (isTextControl(ed)) {
      ed.value = String(ed.value ?? "").replace(new RegExp(`\\s*\\ufeff${esc}\\ufeff\\s*`, "gi"), " ").replace(/^\s+|\s+$/g, "");
      const inp = makeInputEvent("input", "deleteContentBackward", null); if (inp) ed.dispatchEvent?.(inp);
      return { removed: true, method: "textarea" };
    }
    focus(ed);
    let removed = false, method = "none";
    for (let guard = 0; guard < 6; guard++) {
      const chip = findMentionChipNode(ed, wanted); if (!chip) break;
      removed = true;
      const sel = getSel(); let deletedByCmd = false;
      if (sel && typeof doc.createRange === "function" && typeof doc.execCommand === "function") {
        try {
          const r = doc.createRange(); r.selectNode?.(chip);
          const nextSib = chip.nextSibling, prevSib = chip.previousSibling;
          if (nextSib?.nodeType === 3 && /^\s/.test(String(nextSib.nodeValue || ""))) r.setEnd?.(nextSib, 1);
          if (prevSib?.nodeType === 3 && /\s$/.test(String(prevSib.nodeValue || "")) && (!nextSib || !String(nextSib.nodeValue || "").trim())) r.setStart?.(prevSib, String(prevSib.nodeValue).length - 1);
          sel.removeAllRanges(); sel.addRange(r);
          deletedByCmd = Boolean(doc.execCommand("delete", false)); if (deletedByCmd) method = "execCommand";
        } catch { deletedByCmd = false; }
      }
      if (!deletedByCmd || chip.isConnected) {
        const nextSib = chip.nextSibling; chip.remove?.();
        if (nextSib?.nodeType === 3) { const c = String(nextSib.nodeValue || "").replace(/^[\u200b-\u200d\ufeff]*\s?/, ""); if (c) nextSib.nodeValue = c; else nextSib.remove?.(); }
        const inp = makeInputEvent("input", "deleteContentBackward", null); if (inp) ed.dispatchEvent?.(inp);
        method = "dom";
      }
    }
    if (stripBomMentions(ed, wanted, esc)) removed = true;
    const plainNow = stripZeroWidth(getPlainText(ed));
    if (plainNow.length > 0 && plainNow.trim().length === 0 && typeof doc.execCommand === "function") { try { doc.execCommand("selectAll", false); doc.execCommand("delete", false); } catch {} }
    moveCaretToEnd(ed);
    return { removed, method };
  }

  async function removeMentionChipAsync(ed, targetName, { signal, waitMs: delay = 45 } = {}) {
    const wanted = normalizeName(targetName);
    if (!ed || !wanted || !hasMentionChip(ed, wanted)) return { removed: false, stillPresent: false, aborted: false, method: "none", engine: detectEditorEngine(ed).engine, steps: [] };
    if (isTextControl(ed)) { const r = removeMentionChip(ed, wanted); return { removed: r.removed, stillPresent: false, aborted: false, method: r.method, engine: ENGINE.TEXTAREA, steps: ["textarea:ok"] }; }
    const pillEl = getPillEl(), rec = resolveEngineRecord(ed, pillEl), esc = wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const isLexical = rec.engine === ENGINE.LEXICAL, steps = [];
    const chipOnly = stripZeroWidth(getPlainText(ed)).replace(/\s/g, "").toLowerCase() === wanted.replace(/\s/g, "").toLowerCase();
    const waitStep = async (ms) => { await waitMs(ms, signal); return Boolean(signal?.aborted); };
    const isGone = () => !hasMentionChip(ed, wanted);
    focus(ed);
    if (await waitStep(16)) return { removed: false, stillPresent: true, aborted: true, method: "none", engine: rec.engine, steps };
    for (const method of buildMethodOrder(rec, "delete")) {
      if (signal?.aborted) return { removed: false, stillPresent: !isGone(), aborted: true, method: "none", engine: rec.engine, steps };
      if (method === "beforeinput") {
        const plan = chipOnly ? ["bi_range", "bi_all", "bi_cut", "bi_end", "key_bs"] : ["bi_range", "bi_end", "bi_cut", "key_bs"];
        let ok = false;
        for (const step of plan) {
          const chip = findMentionChipNode(ed, wanted);
          if (!chip) { ok = true; break; }
          focus(ed);
          const r = step === "bi_all" ? selectAllInEditor(ed) : selectChipRange(chip, { collapseEnd: step === "bi_end" });
          if (await waitStep(16)) return { removed: false, stillPresent: !isGone(), aborted: true, method: "beforeinput", engine: rec.engine, steps };
          if (step === "key_bs") {
            const kd = makeKeyEvent("keydown", "Backspace", "Backspace", false), ku = makeKeyEvent("keyup", "Backspace", "Backspace", false);
            if (kd) ed.dispatchEvent?.(kd); if (ku) ed.dispatchEvent?.(ku);
          } else {
            fireBeforeInputDelete(ed, r, step === "bi_cut" ? "deleteByCut" : "deleteContentBackward");
          }
          if (await waitStep(delay)) return { removed: false, stillPresent: !isGone(), aborted: true, method: "beforeinput", engine: rec.engine, steps };
          if (isGone()) { steps.push(`${step}:ok`); ok = true; break; }
          steps.push(`${step}:miss`);
        }
        recordMethodOutcome(ed, rec, "delete", "beforeinput", ok, pillEl);
        if (ok) {
          if (stripZeroWidth(getPlainText(ed)).length > 0 && isEmpty(ed)) { const r = selectAllInEditor(ed); fireBeforeInputDelete(ed, r, "deleteContentBackward"); await waitStep(24); }
          moveCaretToEnd(ed);
          return { removed: true, stillPresent: false, aborted: false, method: "beforeinput", engine: rec.engine, steps };
        }
      } else if (method === "execCommand" && typeof doc.execCommand === "function") {
        let tried = false;
        for (let guard = 0; guard < 6; guard++) {
          const chip = findMentionChipNode(ed, wanted); if (!chip) break;
          tried = true; focus(ed); selectChipRange(chip, { collapseEnd: false, forceSelectNode: !isLexical });
          try { doc.execCommand("delete", false); } catch {}
          if (await waitStep(delay)) return { removed: false, stillPresent: !isGone(), aborted: true, method: "execCommand", engine: rec.engine, steps };
          if (isGone()) break;
        }
        if (tried) {
          const ok = isGone(); steps.push(ok ? "exec:ok" : "exec:miss");
          recordMethodOutcome(ed, rec, "delete", "execCommand", ok, pillEl);
          if (ok) {
            if (stripZeroWidth(getPlainText(ed)).length > 0 && isEmpty(ed)) { selectAllInEditor(ed); try { doc.execCommand("delete", false); } catch {} }
            moveCaretToEnd(ed);
            return { removed: true, stillPresent: false, aborted: false, method: "execCommand", engine: rec.engine, steps };
          }
        }
      } else if (method === "dom") {
        if (isLexical) { steps.push("dom:skip_lexical"); continue; }
        const domRem = removeMentionChipDom(ed, wanted) || stripBomMentions(ed, wanted, esc);
        if (domRem) {
          if (await waitStep(Math.min(delay, 50))) return { removed: false, stillPresent: !isGone(), aborted: true, method: "dom", engine: rec.engine, steps };
          const ok = isGone(); steps.push(ok ? "dom:ok" : "dom:reverted");
          if (ok) {
            if (stripZeroWidth(getPlainText(ed)).length > 0 && isEmpty(ed) && typeof doc.execCommand === "function") { try { doc.execCommand("selectAll", false); doc.execCommand("delete", false); } catch {} }
            moveCaretToEnd(ed);
            return { removed: true, stillPresent: false, aborted: false, method: "dom", engine: rec.engine, steps };
          }
          return { removed: false, stillPresent: true, aborted: false, method: "dom_reverted", engine: rec.engine, steps };
        }
      }
    }
    // 全部删除方式均未生效时清空临时失败记录，避免偶发失焦/拦截导致后续手动取消永久跳过 beforeinput
    rec.failedDeleteMethods.clear();
    return { removed: false, stillPresent: !isGone(), aborted: false, method: "none", engine: rec.engine, steps };
  }

  async function appendProjectTag(ed, tagLine, { signal, retryDelayMs = 50, prefixes = DEFAULT_TAG_PREFIXES } = {}) {
    if (!ed || !tagLine) return { ok: false, skipped: false, method: "none", engine: ENGINE.UNKNOWN, attempts: 0 };
    if (hasTag(ed, prefixes)) return { ok: true, skipped: true, method: "none", engine: detectEditorEngine(ed).engine, attempts: 0 };
    const res = await insertTextAndVerify(ed, `\n${tagLine}`, { position: "end", verifyFn: () => hasTag(ed, prefixes), retryDelayMs, signal });
    return { ok: res.ok, skipped: false, method: res.method, engine: res.engine, attempts: res.attempts, aborted: res.aborted };
  }

  function triggerSend({ pillEl = null, editor = null, preferredBtn = null, allowEnterFallback = false, onBeforeReplay = null, onAfterReplay = null } = {}) {
    const targetBtn = preferredBtn?.isConnected && isSendButtonEl(preferredBtn) ? preferredBtn : findSendButton(pillEl || getPillEl());
    if (targetBtn) { onBeforeReplay?.("click"); try { targetBtn.click(); } finally { onAfterReplay?.("click"); } return { sent: true, via: "click" }; }
    if (allowEnterFallback && editor) {
      const ev = makeKeyEvent("keydown", "Enter", "Enter", false); if (!ev) return { sent: false, via: "none" };
      onBeforeReplay?.("enter"); try { editor.dispatchEvent?.(ev); } finally { onAfterReplay?.("enter"); } return { sent: true, via: "enter" };
    }
    return { sent: false, via: "none" };
  }

  return {
    findEditor,
    detectEngine: (ed, pillEl = null) => detectEditorEngine(ed, { pillEl: pillEl || getPillEl() }),
    getInsertOrder: (ed, pillEl = null) => buildMethodOrder(resolveEngineRecord(ed, pillEl || getPillEl()), "insert"),
    recordMethodOutcome: (ed, kind, method, ok) => recordMethodOutcome(ed, resolveEngineRecord(ed, getPillEl()), kind, method, ok, getPillEl()),
    findSendButton, isSendButtonEl, getPlainText, stripZeroWidth, isEmpty, hasMentionChip, findMentionChipNode, hasTag,
    focus, moveCaretToStart, moveCaretToEnd, setCaretOffset, findEditableBlock, ensureLeadingParagraph,
    applyInsertMethod, insertTextAndVerify, revertPrefix, removeMentionChip, removeMentionChipAsync, appendProjectTag,
    fireInputEvent: (ed, type, inputType, data) => { const ev = makeInputEvent(type, inputType, data); if (ev) ed?.dispatchEvent?.(ev); return ev; },
    fireKeyEvent: (ed, type, key, code, shift = false) => { const ev = makeKeyEvent(type, key, code, shift); if (ev) ed?.dispatchEvent?.(ev); return ev; },
    triggerSend,
  };
}
