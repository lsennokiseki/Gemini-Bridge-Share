import {
  BUILTIN_GEMINI_APPS,
  buildConnectorFilterChunks,
  dismissFloatingMenus,
  dispatchSafeClick,
  extractConnectorMenuCandidates,
  findMatchedConnectorItem,
  isAppFooterText,
  isAppHeaderText,
  isAttachmentMenuText,
  isElementVisibleForMention,
  isGenuineMentionMenu,
  isSkillFooterText,
  isSkillHeaderText,
  normalizeConnectorName,
  parseMentionMenuItem,
} from "./mention_menu.js";
import { createEditorAdapter, findComposerEditor, getEditorPlainText } from "./editor_adapter.js";

export {
  BUILTIN_GEMINI_APPS,
  normalizeConnectorName,
  isSkillFooterText,
  isSkillHeaderText,
  isAppHeaderText,
  isAppFooterText,
  isAttachmentMenuText,
  parseMentionMenuItem,
  extractConnectorMenuCandidates,
  findComposerEditor,
  getEditorPlainText,
};

const defaultAdapter = (doc = globalThis.document) => createEditorAdapter({ doc });

export function hasConnectorMentionInEditor(editor, name) {
  return defaultAdapter(editor?.ownerDocument || globalThis.document).hasMentionChip(editor, name);
}
export function makeInputEvent(type, inputType, data) {
  const Ctor = globalThis.InputEvent;
  if (typeof Ctor === "function") {
    try { return new Ctor(type, { inputType, data, bubbles: true, cancelable: type === "beforeinput", composed: true }); } catch {}
  }
  const ev = new Event(type, { bubbles: true, cancelable: type === "beforeinput", composed: true });
  try {
    if (!("inputType" in ev)) Object.defineProperty(ev, "inputType", { value: inputType, configurable: true });
    if (!("data" in ev)) Object.defineProperty(ev, "data", { value: data, configurable: true });
  } catch {}
  return ev;
}
export const findLastEditableBlock = (editor) => defaultAdapter(editor?.ownerDocument || globalThis.document).findEditableBlock(editor, false);
export const moveCaretToStart = (editor, doc) => defaultAdapter(doc).moveCaretToStart(editor);
export const moveCaretToEnd = (editor, doc) => defaultAdapter(doc).moveCaretToEnd(editor);
export const isEditorEmptyForAutoActivate = (editor) => defaultAdapter(editor?.ownerDocument || globalThis.document).isEmpty(editor);

const waitCancellable = (ms, signal) => (ms <= 0 || signal?.aborted) ? Promise.resolve() : new Promise((resolve) => {
  let done = false;
  const fin = () => { if (done) return; done = true; clearTimeout(t); signal?.removeEventListener?.("abort", fin); resolve(); };
  const t = setTimeout(fin, ms);
  signal?.addEventListener?.("abort", fin, { once: true });
});

function fireAtMentionPoke(editor, doc, adapter) {
  adapter.fireInputEvent(editor, "input", "insertText", "@");
  try { doc.dispatchEvent?.(new Event("selectionchange")); } catch {}
  adapter.fireKeyEvent(editor, "keyup", "@", "Digit2", true);
}

async function insertAtTriggerAtStart(editor, adapter, signal) {
  const prependedBlock = await adapter.ensureLeadingParagraph(editor, signal);
  if (signal?.aborted) return { method: "aborted", insertedText: "", queryPrefix: "@", trailingSpace: "", position: "start", prependedBlock };
  adapter.moveCaretToStart(editor);
  await waitCancellable(16, signal);
  if (signal?.aborted) return { method: "aborted", insertedText: "", queryPrefix: "@", trailingSpace: "", position: "start", prependedBlock };

  const firstBlock = adapter.findEditableBlock(editor, true) || editor;
  const blockClean = adapter.stripZeroWidth(firstBlock.textContent || "");
  const needsTrailSpace = blockClean.trim().length > 0 && !/^\s/.test(blockClean);
  if (needsTrailSpace) {
    await adapter.insertTextAndVerify(editor, " ", { position: "start", retryDelayMs: 36, signal });
    if (signal?.aborted) return { method: "aborted", insertedText: " ", queryPrefix: "@", trailingSpace: " ", position: "start", prependedBlock };
    adapter.moveCaretToStart(editor);
    await waitCancellable(20, signal);
  }
  if (signal?.aborted) return { method: "aborted", insertedText: needsTrailSpace ? " " : "", queryPrefix: "@", trailingSpace: needsTrailSpace ? " " : "", position: "start", prependedBlock };

  const beforeAt = adapter.getPlainText(editor);
  const res = await adapter.insertTextAndVerify(editor, "@", {
    position: "start",
    verifyFn: () => adapter.stripZeroWidth(adapter.getPlainText(editor)).startsWith("@"),
    retryDelayMs: 45,
    signal,
  });

  // 防双重 "@@" 保险：若意外多插了一个 "@"，异步清理多余那个
  const afterClean = adapter.stripZeroWidth(adapter.getPlainText(editor));
  if (!adapter.stripZeroWidth(beforeAt).startsWith("@") && afterClean.startsWith("@@")) {
    await adapter.revertPrefix(editor, { insertedText: "@", queryPrefix: "@", position: "start" }, { waitMs: 25 });
  }
  adapter.setCaretOffset(editor, 1, { block: adapter.findEditableBlock(editor, true) || editor, skipZeroWidth: true });
  return {
    method: res.method,
    insertedText: needsTrailSpace ? "@ " : "@",
    queryPrefix: "@",
    trailingSpace: needsTrailSpace ? " " : "",
    position: "start",
    prependedBlock,
  };
}

export function deactivateGeminiConnector({ doc = document, pillEl = null, targetName = "", editorAdapter = null } = {}) {
  const adapter = editorAdapter || createEditorAdapter({ doc, getPillEl: () => pillEl });
  const editor = adapter.findEditor(pillEl);
  const wanted = normalizeConnectorName(targetName);
  if (!editor || !wanted) return { status: "deactivated", removedFromEditor: false, name: wanted };
  const res = adapter.removeMentionChip(editor, wanted);
  return { status: "deactivated", removedFromEditor: Boolean(res.removed), name: wanted };
}

export async function deactivateGeminiConnectorAsync({ doc = document, pillEl = null, targetName = "", editorAdapter = null, signal = null, waitMs = 45 } = {}) {
  const adapter = editorAdapter || createEditorAdapter({ doc, getPillEl: () => pillEl });
  const editor = adapter.findEditor(pillEl);
  const wanted = normalizeConnectorName(targetName);
  if (!editor || !wanted) return { status: "deactivated", removedFromEditor: false, stillPresent: false, aborted: false, method: "none", engine: "unknown", steps: [], name: wanted };
  const res = await adapter.removeMentionChipAsync(editor, wanted, { signal, waitMs });
  return {
    status: "deactivated",
    removedFromEditor: Boolean(res.removed),
    stillPresent: Boolean(res.stillPresent),
    aborted: Boolean(res.aborted),
    method: res.method || "none",
    engine: res.engine || "unknown",
    steps: Array.isArray(res.steps) ? res.steps : [],
    name: wanted,
  };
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
  editorAdapter = null,
  signal = null,
  onInsertInfo = null,
} = {}) {
  const adapter = editorAdapter || createEditorAdapter({ doc, getPillEl: () => pillEl });
  const isAbortedNow = () => {
    if (signal?.aborted) return typeof signal.reason === "string" ? signal.reason : "aborted";
    const r = shouldAbort?.();
    return r ? (typeof r === "string" ? r : "aborted") : "";
  };
  const checkPreInsertAbort = () => {
    const pre = shouldAbortBeforeInsert?.();
    if (pre) return typeof pre === "string" ? pre : "aborted";
    return isAbortedNow();
  };
  const preAbortReason = checkPreInsertAbort();
  if (preAbortReason) return { status: "aborted", reason: preAbortReason };

  const editor = adapter.findEditor(pillEl);
  if (!editor) return { status: "no_editor" };
  const wanted = normalizeConnectorName(targetName);
  if (wanted && adapter.hasMentionChip(editor, wanted)) {
    adapter.moveCaretToEnd(editor);
    return { status: "already_active", name: wanted };
  }

  const wantedLowerPre = wanted.toLowerCase();
  let menu = extractConnectorMenuCandidates(doc, { allowDocFallback: false });
  const looksLikeMentionMenu =
    isGenuineMentionMenu(menu, wantedLowerPre) ||
    (menu.all.length > 0 && (/@\S*$/.test(adapter.getPlainText(editor)) || /^@\S*/.test(adapter.stripZeroWidth(adapter.getPlainText(editor)).trimStart())));
  if (!looksLikeMentionMenu) menu = { all: [], apps: [], customApps: [], skills: [], hasFooterAnchor: false };

  let inserted = { method: "reused", insertedText: "", queryPrefix: "@", trailingSpace: "", position: "start", prependedBlock: null };
  const rootEl = doc.documentElement;
  let suppressedOverlay = false;

  const cleanupInserted = async () => {
    if (inserted.insertedText) {
      await adapter.revertPrefix(editor, inserted, { waitMs: 36 });
    } else if (inserted.prependedBlock?.isConnected && !adapter.stripZeroWidth(inserted.prependedBlock.textContent || "").trim()) {
      inserted.prependedBlock.remove?.();
    }
    onInsertInfo?.(null);
    dismissFloatingMenus(doc);
  };

  try {
    let wasEmptyBeforeAt = false;
    let menuOpenMs = 0;
    const isUserInputInterrupt = () => {
      if (!abortOnUserInput || !wasEmptyBeforeAt || adapter.hasMentionChip(editor, wanted)) return false;
      const curNoZw = adapter.stripZeroWidth(adapter.getPlainText(editor)).trim();
      const trigNoZw = adapter.stripZeroWidth(inserted.insertedText || "@").trim();
      return curNoZw.length > trigNoZw.length && curNoZw !== trigNoZw;
    };

    if (menu.all.length === 0) {
      const openMenus = [...doc.querySelectorAll('[role="menu"]')].filter(isElementVisibleForMention);
      if (openMenus.length > 0) {
        dismissFloatingMenus(doc);
        await waitCancellable(36, signal);
      }
      let abortReason = checkPreInsertAbort();
      if (abortReason) return { status: "aborted", reason: abortReason };

      if (rootEl?.setAttribute) {
        rootEl.setAttribute("data-gb-activating-mention", "1");
        suppressedOverlay = true;
      }

      editor.click?.();
      editor.focus?.();
      await waitCancellable(50, signal);
      abortReason = checkPreInsertAbort();
      if (abortReason) return { status: "aborted", reason: abortReason };

      const cleanExisting = adapter.stripZeroWidth(adapter.getPlainText(editor));
      if (/^@+$/.test(cleanExisting.trim())) {
        await adapter.revertPrefix(editor, { insertedText: cleanExisting.trim(), position: "start" }, { waitMs: 25 });
        await waitCancellable(25, signal);
      }
      abortReason = checkPreInsertAbort();
      if (abortReason) return { status: "aborted", reason: abortReason };

      wasEmptyBeforeAt = adapter.isEmpty(editor);
      inserted = await insertAtTriggerAtStart(editor, adapter, signal);
      onInsertInfo?.(inserted);
      if (signal?.aborted) {
        await cleanupInserted();
        return { status: "aborted", reason: isAbortedNow() || "aborted" };
      }

      const startedAt = Date.now(), deadline = startedAt + timeoutMs;
      let poked = false;
      while (Date.now() <= deadline) {
        if (wanted && adapter.hasMentionChip(editor, wanted)) {
          await cleanupInserted();
          adapter.moveCaretToEnd(editor);
          return { status: "already_active", name: wanted };
        }
        const userEdited = isUserInputInterrupt();
        const abortWhy = isAbortedNow();
        if (abortWhy || userEdited) {
          await cleanupInserted();
          return { status: "aborted", reason: userEdited ? "user_edited" : abortWhy };
        }
        const elapsed = Date.now() - startedAt;
        const candidateMenu = extractConnectorMenuCandidates(doc, { allowDocFallback: elapsed >= 600 });
        if (isGenuineMentionMenu(candidateMenu, wantedLowerPre)) { menu = candidateMenu; break; }
        if (!poked && elapsed >= 240) {
          poked = true;
          if (adapter.stripZeroWidth(adapter.getPlainText(editor)).startsWith("@")) {
            adapter.setCaretOffset(editor, 1, { block: adapter.findEditableBlock(editor, true) || editor, skipZeroWidth: true });
            fireAtMentionPoke(editor, doc, adapter);
          }
        }
        await waitCancellable(pollMs, signal);
      }
      menuOpenMs = Date.now() - startedAt;
    }

    const postPollAbort = isAbortedNow();
    if (postPollAbort) { await cleanupInserted(); return { status: "aborted", reason: postPollAbort }; }
    if (!isGenuineMentionMenu(menu, wantedLowerPre)) { await cleanupInserted(); return { status: "menu_timeout" }; }

    const wantedLower = wanted.toLowerCase();
    const initialMenu = menu;
    let matched = findMatchedConnectorItem(menu, wantedLower);

    if (!matched && wantedLower && inserted.method !== "reused") {
      const filterChunks = buildConnectorFilterChunks(wanted);
      for (let ci = 0; ci < filterChunks.length; ci++) {
        const chunk = filterChunks[ci];
        const prevQueryPrefix = inserted.queryPrefix || "@";
        inserted.queryPrefix = prevQueryPrefix + chunk;
        inserted.insertedText = inserted.queryPrefix + (inserted.trailingSpace || "");
        onInsertInfo?.(inserted);
        await adapter.insertTextAndVerify(editor, chunk, {
          position: "caret",
          offset: adapter.stripZeroWidth(prevQueryPrefix).length,
          skipZeroWidth: true,
          verifyFn: () => adapter.stripZeroWidth(adapter.getPlainText(editor)).toLowerCase().includes((prevQueryPrefix + chunk).toLowerCase()),
          retryDelayMs: 45,
          signal,
        });

        const chunkWaitMs = ci === 0 ? Math.min(850, Math.max(450, timeoutMs)) : 600;
        const chunkStart = Date.now(), chunkDeadline = chunkStart + chunkWaitMs;
        let pokedChunk = false;
        while (Date.now() <= chunkDeadline) {
          if (wanted && adapter.hasMentionChip(editor, wanted)) {
            await cleanupInserted();
            adapter.moveCaretToEnd(editor);
            return { status: "already_active", name: wanted };
          }
          const userEdited = isUserInputInterrupt();
          const abortWhy = isAbortedNow();
          if (abortWhy || userEdited) {
            await cleanupInserted();
            return { status: "aborted", reason: userEdited ? "user_edited" : abortWhy };
          }
          const filteredMenu = extractConnectorMenuCandidates(doc, { allowDocFallback: true });
          const hit = findMatchedConnectorItem(filteredMenu, wantedLower);
          if (hit) { menu = filteredMenu; matched = hit; break; }
          if (!pokedChunk && Date.now() - chunkStart >= 220) {
            pokedChunk = true;
            try { doc.dispatchEvent?.(new Event("selectionchange")); } catch {}
            adapter.fireKeyEvent(editor, "keyup", chunk.slice(-1), "", false);
          }
          await waitCancellable(pollMs, signal);
        }
        if (matched) break;
      }
    }

    if (!matched) {
      const fallbackSrc = initialMenu || menu;
      const nonBuiltin = (fallbackSrc.all || []).filter(
        (it) => !it.isFooterNav && it.section !== "skill" && !BUILTIN_GEMINI_APPS.has(it.name.toLowerCase())
      );
      await cleanupInserted();
      if (nonBuiltin.length > 0) return { status: "needs_choice", candidates: nonBuiltin.map((it) => it.name) };
      return {
        status: "not_found",
        wanted,
        availableApps: (fallbackSrc.all || [])
          .filter((it) => it.section !== "skill" && !BUILTIN_GEMINI_APPS.has(it.name.toLowerCase()))
          .map((it) => it.name),
      };
    }

    if (
      matched.isFooterNav || matched.isAttachment || matched.section === "skill" ||
      isSkillFooterText(matched.name) || isAppFooterText(matched.name) || isAttachmentMenuText(matched.name) ||
      /技能|\bskills?\b|\bgems?\b|查看所有|查看全部|浏览|管理|探索|创建/i.test(matched.name)
    ) {
      await cleanupInserted();
      return {
        status: "not_found",
        wanted,
        availableApps: menu.all.filter((it) => !BUILTIN_GEMINI_APPS.has(it.name.toLowerCase())).map((it) => it.name),
      };
    }

    const beforeTextLen = adapter.getPlainText(editor).length;
    dispatchSafeClick(matched.el);
    const closeDeadline = Date.now() + 180;
    let menuClosed = false;
    while (Date.now() < closeDeadline) {
      if (!matched.el.isConnected || extractConnectorMenuCandidates(doc).all.length === 0) { menuClosed = true; break; }
      await waitCancellable(16, signal);
    }
    const hasChipNow = () => adapter.hasMentionChip(editor, matched.name) || Boolean(wanted && adapter.hasMentionChip(editor, wanted));
    const chipStart = Date.now(), chipDeadline = chipStart + 320;
    let chipVerified = hasChipNow();
    while (!chipVerified && Date.now() < chipDeadline) {
      if (isAbortedNow()) break;
      await waitCancellable(20, signal);
      chipVerified = hasChipNow();
    }
    const afterRaw = adapter.getPlainText(editor);
    const diag = {
      matchedId: matched.el?.id || "", matchedTag: matched.el?.tagName?.toLowerCase() || "",
      matchedRole: matched.el?.getAttribute?.("role") || "", menuCount: menu.all.length, menuClosed,
      beforeTextLen, afterTextLen: afterRaw.length, menuOpenMs, chipConfirmMs: Date.now() - chipStart,
      hasNameAfter: Boolean(wanted && afterRaw.toLowerCase().includes(wanted.toLowerCase())),
    };
    if (!chipVerified) {
      await cleanupInserted();
      return { status: "click_no_effect", name: matched.name, diag };
    }
    onInsertInfo?.(null);
    adapter.moveCaretToEnd(editor);
    return { status: "activated", name: matched.name, autoDetected: false, diag };
  } finally {
    if (suppressedOverlay && rootEl?.removeAttribute) rootEl.removeAttribute("data-gb-activating-mention");
  }
}
