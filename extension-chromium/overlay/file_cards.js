import { isCodeInModelReply, MODEL_REPLY_SELECTOR } from "./dom_helpers.js";
import { svgIcon } from "./styles.js";

const FILE_CARD_REF_RE = /^gbf_[0-9a-f]{32}$/;
const CHAT_PATH_NORM_RE = /^\/(?:u\/\d+\/)?app\/([\w-]{1,160})$/;
const FILE_CARD_MAX_ITEMS = 8;
const FILE_CARD_LABEL_MAX = 120;
const FILE_CARD_CACHE_MAX = 256;
const FILE_CARD_REF_CACHE_MAX = 512;
const FILE_CARD_CONCURRENCY = 4;
const DEFAULT_STREAM_STABLE_MS = 400;

export function normalizeFileCardChatPath(pathname) {
  if (typeof pathname !== "string") return "";
  const trimmed = pathname.trim();
  const m = trimmed.match(CHAT_PATH_NORM_RE);
  return m && m[1] ? `/app/${m[1]}` : "";
}

export function parseFileCardsBlock(rawText) {
  const normalized = String(rawText ?? "").replace(/\r\n?/g, "\n").replace(/^\n+/, "");
  const nl = normalized.indexOf("\n");
  if (nl === -1) {
    return normalized.trim() === "GB_FILES_V1" ? { valid: false } : null;
  }
  const firstLine = normalized.slice(0, nl).trim();
  if (firstLine !== "GB_FILES_V1") return null;
  const body = normalized.slice(nl + 1).trim();
  if (!body) return { valid: false };
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { valid: false };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { valid: false };
  }
  if (!Array.isArray(parsed.files) || parsed.files.length === 0 || parsed.files.length > FILE_CARD_MAX_ITEMS) {
    return { valid: false };
  }
  const seen = new Set();
  const files = [];
  for (const item of parsed.files) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return { valid: false };
    }
    if (typeof item.fileRef !== "string" || !FILE_CARD_REF_RE.test(item.fileRef)) {
      return { valid: false };
    }
    if (seen.has(item.fileRef)) {
      return { valid: false };
    }
    if (typeof item.label !== "string" || !item.label.trim()) {
      return { valid: false };
    }
    seen.add(item.fileRef);
    files.push({
      label: item.label.trim().slice(0, FILE_CARD_LABEL_MAX),
      fileRef: item.fileRef,
    });
  }
  return { valid: true, files };
}

function setBoundedMap(map, key, val, max = FILE_CARD_CACHE_MAX) {
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

function addBoundedSet(set, key, max = FILE_CARD_CACHE_MAX) {
  if (set.has(key)) set.delete(key);
  set.add(key);
  while (set.size > max) {
    const oldest = set.values().next().value;
    set.delete(oldest);
  }
}

function isTerminalFileCardError(err) {
  const code = String(err?.code ?? "").trim().toLowerCase();
  return code === "not_found" || code === "invalid_request" || code === "invalid_path" || code === "outside_workspace";
}

function formatPathHint(fullPath, projects = []) {
  const raw = String(fullPath ?? "").trim();
  if (!raw) return "";
  const norm = raw.replace(/\\/g, "/");
  for (const p of Array.isArray(projects) ? projects : []) {
    const root = String(p?.path ?? "").trim().replace(/[\\/]+$/, "").replace(/\\/g, "/");
    if (!root) continue;
    if (norm === root) return p.id || ".";
    if (norm.toLowerCase().startsWith(`${root.toLowerCase()}/`)) {
      return raw.slice(root.length + 1).replace(/\\/g, "/");
    }
  }
  const parts = norm.split("/").filter(Boolean);
  if (parts.length <= 2) return norm;
  return `.../${parts.slice(-2).join("/")}`;
}

export function createFileCardsController(ctx) {
  const { transport, doc, state, topHost, bottomHost } = ctx;
  const stableMs = Number.isFinite(ctx.fileCardStableMs)
    ? Math.max(0, Number(ctx.fileCardStableMs))
    : DEFAULT_STREAM_STABLE_MS;
  const nowFn = typeof ctx.now === "function" ? ctx.now : () => Date.now();

  const fileCardBlockState = new WeakMap();
  const stabilityState = new WeakMap();
  const resolvedFileCardsCache = new Map();
  const resolvedRefCache = new Map();
  const failedFileCardsCache = new Set();
  const activeResetTimers = new Set();
  let fileCardRetryEpoch = 0;
  let deferredScanTimer = null;

  function getNormChatPath() {
    const rawPath = globalThis.location?.pathname || "/";
    return ctx.chat?.getNormalizedSessionPath?.(rawPath) || normalizeFileCardChatPath(rawPath);
  }

  function canUseFileCards() {
    const dash = state.dashboard;
    return Boolean(
      dash?.capabilities?.fileCards === true &&
        typeof transport.resolveFileCard === "function" &&
        typeof transport.revealFileCard === "function"
    );
  }

  function scheduleDeferredScan(delayMs) {
    if (ctx.isDestroyed?.() || deferredScanTimer !== null) return;
    const wait = Math.max(20, Math.min(2000, Math.ceil(delayMs)));
    deferredScanTimer = setTimeout(() => {
      deferredScanTimer = null;
      if (ctx.isDestroyed?.() || doc.hidden) return;
      scanFileCardBlocks();
    }, wait);
  }

  function isReplyStillGenerating(node) {
    const resp = node?.closest?.('model-response, [data-test-id="model-response"]');
    if (resp?.getAttribute?.("aria-busy") === "true" || resp?.getAttribute?.("data-turn-status") === "streaming") return true;
    if (!ctx.mcpActivity?.isGeminiGenerating?.()) return false;
    if (!resp) return true;
    const allResp = doc.querySelectorAll?.('model-response, [data-test-id="model-response"]') || [];
    return allResp.length > 0 && allResp[allResp.length - 1] === resp;
  }

  function isBlockStable(preEl, rawText) {
    const replyNode = preEl.closest?.(MODEL_REPLY_SELECTOR) || preEl;
    const now = nowFn();
    const sig = `${(replyNode.textContent || "").length}:${rawText.length}`;
    if (isReplyStillGenerating(preEl)) {
      stabilityState.set(replyNode, { sig, since: now, busy: true });
      if (stableMs > 0) scheduleDeferredScan(stableMs + 20);
      return false;
    }
    if (stableMs <= 0) return true;
    const prev = stabilityState.get(replyNode);
    if (!prev || prev.sig !== sig || prev.busy) {
      stabilityState.set(replyNode, { sig, since: now, busy: false });
      scheduleDeferredScan(stableMs + 20);
      return false;
    }
    const elapsed = now - prev.since;
    if (elapsed < stableMs) {
      scheduleDeferredScan(stableMs - elapsed + 20);
      return false;
    }
    return true;
  }

  function createFileCardButton(item, chatPath) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "gb-file-card";
    btn.setAttribute("data-gb-file-card", "1");
    btn.setAttribute("data-gb-file-ref", item.fileRef);
    btn.setAttribute("data-gb-chat-path", chatPath);
    btn.setAttribute("data-state", "idle");

    const titleText = `在文件管理器中显示：${item.path || item.label}`;
    btn.setAttribute("title", titleText);
    btn.setAttribute("aria-label", titleText);

    const iconName = item.kind === "directory" ? "folder" : "file";
    const iconWrap = doc.createElement("span");
    iconWrap.className = "gb-file-card-icon";
    iconWrap.append(svgIcon(iconName, 14));

    const textWrap = doc.createElement("span");
    textWrap.className = "gb-file-card-text";

    const labelSpan = doc.createElement("span");
    labelSpan.className = "gb-file-card-label";
    labelSpan.textContent = item.label;
    textWrap.append(labelSpan);

    const hintText = formatPathHint(item.path, state.dashboard?.projects);
    if (hintText && hintText !== item.label) {
      const hintSpan = doc.createElement("span");
      hintSpan.className = "gb-file-card-hint";
      hintSpan.textContent = hintText;
      textWrap.append(hintSpan);
    }

    btn.append(iconWrap, textWrap);

    let resetTimer = null;
    btn.addEventListener("click", async (event) => {
      if (transport.mode === "extension" && event && event.isTrusted !== true) {
        return;
      }
      event?.preventDefault?.();
      event?.stopPropagation?.();
      if (btn.getAttribute("data-state") === "busy") return;
      if (!canUseFileCards()) return;
      if (getNormChatPath() !== chatPath) return;

      clearTimeout(resetTimer);
      activeResetTimers.delete(resetTimer);
      btn.setAttribute("data-state", "busy");
      try {
        await transport.revealFileCard(item.fileRef, chatPath);
        btn.setAttribute("data-state", "ok");
        iconWrap.replaceChildren(svgIcon("check", 14));
        btn.setAttribute("title", `已在文件管理器中定位：${item.path || item.label}`);
        resetTimer = setTimeout(() => {
          activeResetTimers.delete(resetTimer);
          btn.setAttribute("data-state", "idle");
          iconWrap.replaceChildren(svgIcon(iconName, 14));
          btn.setAttribute("title", titleText);
        }, 1500);
        activeResetTimers.add(resetTimer);
      } catch (err) {
        const msg = err?.message || "无法在文件管理器中打开该路径。";
        btn.setAttribute("data-state", "error");
        iconWrap.replaceChildren(svgIcon("alert", 14));
        btn.setAttribute("title", msg);
        ctx.showPathRevealToast?.(btn, msg, "error");
        resetTimer = setTimeout(() => {
          activeResetTimers.delete(resetTimer);
          btn.setAttribute("data-state", "idle");
          iconWrap.replaceChildren(svgIcon(iconName, 14));
          btn.setAttribute("title", titleText);
        }, 2800);
        activeResetTimers.add(resetTimer);
      }
    });

    return btn;
  }

  function applyResolvedFileCards(blockHost, preEl, resolvedItems, chatPath, rawText) {
    if (!blockHost?.parentElement) return;
    const nextSibling = blockHost.nextSibling;
    const hasCards = Boolean(
      nextSibling &&
        nextSibling.nodeType === 1 &&
        nextSibling.getAttribute?.("data-gb-file-cards") === "1" &&
        nextSibling.getAttribute?.("data-gb-chat-path") === chatPath
    );
    if (!hasCards) {
      const cardsEl = doc.createElement("div");
      cardsEl.className = "gb-file-cards";
      cardsEl.setAttribute("data-gb-file-cards", "1");
      cardsEl.setAttribute("data-gb-chat-path", chatPath);
      cardsEl.setAttribute("data-theme", state.theme === "light" ? "light" : "dark");
      for (const item of resolvedItems) {
        cardsEl.append(createFileCardButton(item, chatPath));
      }
      blockHost.parentElement.insertBefore(cardsEl, blockHost.nextSibling || null);
    }
    blockHost.setAttribute("data-gb-file-cards-hidden", "1");
    if (preEl !== blockHost) {
      preEl.setAttribute("data-gb-file-cards-hidden", "1");
    }
    fileCardBlockState.set(preEl, { chatPath, rawText, status: "done" });
  }

  async function resolveSingleItem(item, chatPath) {
    const refKey = `${chatPath}\0${item.fileRef}`;
    const cached = resolvedRefCache.get(refKey);
    if (cached) {
      return { label: item.label, fileRef: item.fileRef, path: cached.path, kind: cached.kind };
    }
    const res = await transport.resolveFileCard(item.fileRef, chatPath);
    if (!res || typeof res.path !== "string" || !res.path) {
      return null;
    }
    const kind = res.kind === "directory" ? "directory" : "file";
    setBoundedMap(resolvedRefCache, refKey, { path: res.path, kind }, FILE_CARD_REF_CACHE_MAX);
    return { label: item.label, fileRef: item.fileRef, path: res.path, kind };
  }

  function scanFileCardBlocks({ cacheOnly = false } = {}) {
    if (!canUseFileCards()) return;
    const chatPath = getNormChatPath();
    if (!chatPath) return;

    const pres = doc.querySelectorAll?.("pre") || [];
    for (const preEl of pres) {
      if (!preEl || !preEl.parentElement) continue;
      if (topHost?.contains?.(preEl) || bottomHost?.contains?.(preEl)) continue;
      if (!isCodeInModelReply(preEl)) continue;
      if (
        preEl.closest?.(
          'textarea, input, [contenteditable="true"], [contenteditable=""], [data-gb-hijacked], remy-confirmation-card, remy-confirmation-card-v2, [data-preview-consent-card]'
        )
      ) {
        continue;
      }

      const codeEl = preEl.querySelector?.("code") || null;
      const rawText = codeEl ? codeEl.textContent || "" : preEl.textContent || "";
      const cb = preEl.closest?.("code-block");
      const blockHost = cb && cb.querySelectorAll?.("pre")?.length === 1 ? cb : preEl;
      if (!blockHost?.parentElement) continue;

      const cacheKey = `${chatPath}\0${rawText}`;
      const cachedItems = resolvedFileCardsCache.get(cacheKey);
      if (cachedItems) {
        applyResolvedFileCards(blockHost, preEl, cachedItems, chatPath, rawText);
        continue;
      }
      if (cacheOnly) continue;

      if (failedFileCardsCache.has(cacheKey)) {
        fileCardBlockState.set(preEl, { chatPath, rawText, status: "failed" });
        continue;
      }

      const prev = fileCardBlockState.get(preEl);
      if (prev && prev.chatPath === chatPath && prev.rawText === rawText) {
        if (prev.status !== "transient_failed" || prev.epoch === fileCardRetryEpoch) {
          continue;
        }
      }

      const parsed = parseFileCardsBlock(rawText);
      if (parsed === null) continue;
      if (!parsed.valid) {
        addBoundedSet(failedFileCardsCache, cacheKey);
        fileCardBlockState.set(preEl, { chatPath, rawText, status: "failed" });
        continue;
      }

      if (!isBlockStable(preEl, rawText)) continue;

      const startEpoch = fileCardRetryEpoch;
      fileCardBlockState.set(preEl, { chatPath, rawText, status: "pending", epoch: startEpoch });
      (async () => {
        const resolvedSlots = new Array(parsed.files.length).fill(null);
        let cursor = 0;
        let hadTransientError = false;
        let aborted = false;

        async function worker() {
          while (cursor < parsed.files.length) {
            const idx = cursor++;
            const item = parsed.files[idx];
            if (
              ctx.isDestroyed?.() ||
              getNormChatPath() !== chatPath ||
              !preEl.isConnected ||
              !blockHost.isConnected
            ) {
              aborted = true;
              return;
            }
            try {
              const resolved = await resolveSingleItem(item, chatPath);
              if (resolved) resolvedSlots[idx] = resolved;
            } catch (err) {
              if (!isTerminalFileCardError(err)) {
                hadTransientError = true;
              }
            }
          }
        }

        const workerCount = Math.min(FILE_CARD_CONCURRENCY, parsed.files.length);
        await Promise.all(Array.from({ length: workerCount }, () => worker()));

        if (
          aborted ||
          ctx.isDestroyed?.() ||
          !canUseFileCards() ||
          getNormChatPath() !== chatPath ||
          !preEl.isConnected ||
          !blockHost.isConnected ||
          !blockHost.parentElement
        ) {
          fileCardBlockState.delete(preEl);
          return;
        }

        const resolvedItems = resolvedSlots.filter(Boolean);
        if (resolvedItems.length === 0) {
          if (hadTransientError) {
            fileCardBlockState.set(preEl, {
              chatPath,
              rawText,
              status: "transient_failed",
              epoch: startEpoch,
            });
          } else {
            addBoundedSet(failedFileCardsCache, cacheKey);
            fileCardBlockState.set(preEl, { chatPath, rawText, status: "failed" });
          }
          return;
        }

        setBoundedMap(resolvedFileCardsCache, cacheKey, resolvedItems);
        applyResolvedFileCards(blockHost, preEl, resolvedItems, chatPath, rawText);
      })();
    }
  }

  function clearFileCards() {
    clearTimeout(deferredScanTimer);
    deferredScanTimer = null;
    for (const t of activeResetTimers) clearTimeout(t);
    activeResetTimers.clear();
    for (const container of doc.querySelectorAll?.('[data-gb-file-cards="1"]') || []) {
      container.remove?.();
    }
    for (const hiddenEl of doc.querySelectorAll?.('[data-gb-file-cards-hidden="1"]') || []) {
      hiddenEl.removeAttribute?.("data-gb-file-cards-hidden");
    }
  }

  function onCapabilitiesReady() {
    fileCardRetryEpoch += 1;
    scanFileCardBlocks();
  }

  function syncTheme(nextTheme) {
    const themeVal = nextTheme === "light" ? "light" : "dark";
    for (const container of doc.querySelectorAll?.('[data-gb-file-cards="1"]') || []) {
      container.setAttribute?.("data-theme", themeVal);
    }
  }

  return {
    scanFileCardBlocks,
    clearFileCards,
    onCapabilitiesReady,
    syncTheme,
    hasCachedCards: () => resolvedFileCardsCache.size > 0,
    destroy: () => {
      clearFileCards();
      resolvedFileCardsCache.clear();
      resolvedRefCache.clear();
      failedFileCardsCache.clear();
    },
  };
}
