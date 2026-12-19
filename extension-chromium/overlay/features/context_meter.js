import { el } from "../../renderers.js";
import { isHomeUrlPath } from "../dom_helpers.js";
import { findModelMenuButton, readCurrentModelFromButton, readCurrentThinkingFromButton } from "../model_lock.js";

const CJK_CHAR_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af\uff00-\uffef]/g;
const EXCLUDED_SELECTOR = '[data-gemini-bridge-host], .gb-path-reveal-btn, [data-gb-path-reveal], [data-gb-file-cards], [data-gb-path-toast], remy-tool-call, remy-confirmation-card, remy-confirmation-card-v2, [class*="tool-call"], [class*="extension-call"], model-thoughts, [data-test-id*="thought"], [data-test-id="spark-thinking-steps-header"]';
const FILE_CHIP_SELECTOR = '[data-test-id*="file"], .file-preview, .attachment-chip';
const CACHE_MAX_ENTRIES = 80;
const CACHE_TTL_MS = 14 * 86400_000;
const TURN_RETENTION_MS = 7 * 86400_000;
const TURN_MAX_ENTRIES = 2000;
const RATE_MARK_MAX_ENTRIES = 30;
const FALLBACK_CALL_IDS_CAP = 400;
const FALLBACK_CALL_MAX_AGE_MS = 180_000;
const SEND_WINDOW_MS = 10 * 60_000;
const HIDDEN_SEND_WINDOW_MS = 3 * 60_000;
const IMAGE_TOKENS = 258;
const FILE_CHIP_TOKENS = 500;
const SEND_DEBOUNCE_MS = 1500;
const DOM_SCROLL_THROTTLE_MS = 4000;

export function estimateTokens(text) {
  if (typeof text !== "string" || !text) return 0;
  const cjk = text.match(CJK_CHAR_RE)?.length || 0;
  return Math.ceil(cjk / 1.1 + (text.length - cjk) / 3.8);
}

export function formatCompactTokens(tokens) {
  const n = Math.max(0, Math.round(Number(tokens) || 0));
  if (n < 1000) return `~${n}`;
  if (n < 100_000) return `~${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
  return `~${Math.round(n / 1000)}k`;
}

export function classifyContextLevel(totalTokens) {
  const total = Number(totalTokens) || 0;
  return total >= 150_000 ? "heavy" : total >= 60_000 ? "medium" : "light";
}

export function normalizeChatPathForHash(pathname) {
  const clean = String(pathname || "").split(/[?#]/)[0].trim().replace(/^\/u\/\d+(?=\/)/, "");
  return clean.match(/^(\/app\/[\w-]+)(?:\/.*)?$/)?.[1] || "";
}

export function hashChatPath(pathname) {
  const norm = normalizeChatPathForHash(pathname);
  if (!norm) return "";
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < norm.length; i += 1) {
    hash ^= BigInt(norm.charCodeAt(i) & 0xff);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return `h_${hash.toString(16).padStart(16, "0")}`;
}

function isExcludedNode(node) {
  if (!node || node.nodeType !== 1) return false;
  if (typeof node.matches === "function") {
    try { if (node.matches(EXCLUDED_SELECTOR)) return true; } catch {}
  }
  const tag = String(node.tagName || "").toLowerCase();
  if (tag.startsWith("remy-") || tag === "model-thoughts") return true;
  const testId = String(node.getAttribute?.("data-test-id") || "");
  if (
    node.hasAttribute?.("data-gemini-bridge-host") ||
    node.hasAttribute?.("data-gb-path-reveal") ||
    node.hasAttribute?.("data-gb-file-cards") ||
    node.hasAttribute?.("data-gb-path-toast") ||
    node.classList?.contains?.("gb-path-reveal-btn") ||
    testId.includes("thought") ||
    testId === "spark-thinking-steps-header"
  ) return true;
  const cls = typeof node.className === "string" ? node.className : "";
  return cls ? cls.includes("tool-call") || cls.includes("extension-call") || cls.split(/\s+/).includes("gb-path-reveal-btn") : false;
}

function isInsideHost(node) {
  if (!node) return false;
  if (typeof node.closest === "function") {
    try { if (node.closest("[data-gemini-bridge-host]")) return true; } catch {}
  }
  for (let cur = node.parentElement || node.parentNode; cur && cur.nodeType === 1; cur = cur.parentElement || cur.parentNode) {
    if (cur.hasAttribute?.("data-gemini-bridge-host")) return true;
  }
  return false;
}

function hasExcludedAncestor(node, stopAt) {
  if (isExcludedNode(node) || isInsideHost(node)) return true;
  for (let p = node.parentElement; p && p !== stopAt; p = p.parentElement) {
    if (isExcludedNode(p)) return true;
  }
  return false;
}

function filterRootNodes(nodeList) {
  const raw = Array.from(nodeList || []).filter((n) => n && !isInsideHost(n));
  return raw.filter((node) => !raw.some((other) => other !== node && other.contains?.(node)));
}

function collectCleanText(root, parts) {
  if (!root || isExcludedNode(root)) return;
  const children = root.childNodes || [];
  if (children.length === 0 && typeof root.textContent === "string" && root.nodeType !== 3) {
    if (root.textContent) parts.push(root.textContent);
    return;
  }
  for (const child of children) {
    if (!child) continue;
    if (child.nodeType === 3) {
      if (typeof child.nodeValue === "string" && child.nodeValue) parts.push(child.nodeValue);
    } else if (child.nodeType === 1) {
      collectCleanText(child, parts);
    }
  }
}

export function scanConversationDom(doc) {
  const empty = { userChars: 0, userTokens: 0, modelChars: 0, modelTokens: 0, userTurns: 0, modelTurns: 0, imageCount: 0, fileCount: 0, attachmentTokens: 0, selectorTier: 0 };
  if (!doc || typeof doc.querySelectorAll !== "function") return empty;
  let userNodes = filterRootNodes(doc.querySelectorAll('user-query, [data-test-id="user-query"]'));
  let modelNodes = filterRootNodes(doc.querySelectorAll('model-response, [data-test-id="model-response"]'));
  let selectorTier = userNodes.length > 0 || modelNodes.length > 0 ? 1 : 0;
  if (selectorTier === 0) {
    userNodes = filterRootNodes(doc.querySelectorAll('[data-message-author-role="user"]'));
    modelNodes = filterRootNodes(doc.querySelectorAll('[data-message-author-role="model"]'));
    if (userNodes.length > 0 || modelNodes.length > 0) selectorTier = 2;
  }
  const userParts = [];
  const modelParts = [];
  let imageCount = 0;
  let fileCount = 0;
  for (const uNode of userNodes) {
    collectCleanText(uNode, userParts);
    for (const img of uNode.querySelectorAll?.("img") || []) {
      if (!hasExcludedAncestor(img, uNode) && (Number(img.width) >= 48 || Number(img.naturalWidth) >= 48)) imageCount += 1;
    }
    const chips = Array.from(uNode.querySelectorAll?.(FILE_CHIP_SELECTOR) || []).filter((c) => !hasExcludedAncestor(c, uNode));
    fileCount += chips.filter((chip) => !chips.some((o) => o !== chip && o.contains?.(chip))).length;
  }
  for (const mNode of modelNodes) collectCleanText(mNode, modelParts);
  const userText = userParts.join("");
  const modelText = modelParts.join("");
  return {
    userChars: userText.length,
    userTokens: estimateTokens(userText),
    modelChars: modelText.length,
    modelTokens: estimateTokens(modelText),
    userTurns: userNodes.length,
    modelTurns: modelNodes.length,
    imageCount,
    fileCount,
    attachmentTokens: imageCount * IMAGE_TOKENS + fileCount * FILE_CHIP_TOKENS,
    selectorTier,
  };
}

export function pruneTurnRecords(records, nowMs = Date.now()) {
  if (!Array.isArray(records)) return [];
  const cutoff = nowMs - TURN_RETENTION_MS;
  return records.filter((r) => r && typeof r === "object" && Number.isFinite(r.ts) && r.ts >= cutoff).slice(-TURN_MAX_ENTRIES);
}

export function aggregateModelTurns(records, nowMs = Date.now()) {
  const cutoff24h = nowMs - 24 * 3600_000;
  const nowDate = new Date(nowMs);
  const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const counts24h = new Map();
  const countsToday = new Map();
  let last24hTotal = 0;
  let todayTotal = 0;
  for (const rec of Array.isArray(records) ? records : []) {
    if (!rec || typeof rec !== "object" || !Number.isFinite(rec.ts) || (rec.ts < cutoff24h && rec.ts < todayStart)) continue;
    const model = String(rec.model || "未知模型").trim() || "未知模型";
    if (rec.ts >= cutoff24h) {
      last24hTotal += 1;
      counts24h.set(model, (counts24h.get(model) || 0) + 1);
    }
    if (rec.ts >= todayStart) {
      todayTotal += 1;
      countsToday.set(model, (countsToday.get(model) || 0) + 1);
    }
  }
  const sortMap = (m) => Array.from(m.entries()).map(([model, count]) => ({ model, count })).sort((a, b) => b.count - a.count || a.model.localeCompare(b.model));
  return { last24hTotal, todayTotal, byModel24h: sortMap(counts24h), byModelToday: sortMap(countsToday) };
}

function pruneContextCache(rawMap, nowMs = Date.now()) {
  if (!rawMap || typeof rawMap !== "object" || Array.isArray(rawMap)) return {};
  const cutoff = nowMs - CACHE_TTL_MS;
  return Object.fromEntries(
    Object.entries(rawMap)
      .filter(([k, v]) => typeof k === "string" && k.startsWith("h_") && v && typeof v === "object" && Number(v.updatedAt || 0) >= cutoff)
      .sort((a, b) => Number(b[1].updatedAt || 0) - Number(a[1].updatedAt || 0))
      .slice(0, CACHE_MAX_ENTRIES)
  );
}

function addBoundedId(set, val, cap = FALLBACK_CALL_IDS_CAP) {
  if (!val || set.has(val)) return;
  set.add(val);
  while (set.size > cap) set.delete(set.values().next().value);
}

export function createContextMeterFeature(app) {
  const transport = app?.transport || {};
  let estimate = null;
  let cacheMap = {};
  let turnRecords = [];
  let rateLimitMarks = [];
  let sessionMcpUsage = null;
  let lastSessionMcpSig = "";
  let fallbackSeeded = false;
  const seenFallbackCallIds = new Set();
  let routeEnteredAt = Date.now();
  let lastSendAt = 0;
  let lastSelectorTier = 0;
  let awaitingInitialDomPath = "";
  let lastDomScanAt = 0;
  let lastSendRecordAt = 0;
  let recalcTimer = null;
  let unsubTurns = null;
  let destroyed = false;

  const currentRoute = () => app.getCurrentRoute?.() || app.getStateSnapshot?.()?.path || "/";
  const isCurrentHome = () => Boolean(app.getStateSnapshot?.()?.isHome ?? isHomeUrlPath(currentRoute()));
  const persistCache = () => {
    cacheMap = pruneContextCache(cacheMap);
    Promise.resolve(transport.setContextCache?.(cacheMap)).catch(() => {});
  };

  function buildEstimate(entry, isHighWater) {
    const userTokens = Number(entry.domUserTokens) || 0;
    const modelTokens = Number(entry.domModelTokens) || 0;
    const attachmentTokens = Number(entry.domAttachmentTokens) || 0;
    const sessTok = Number(sessionMcpUsage?.estTokens) || 0;
    const sessCalls = Number(sessionMcpUsage?.callCount) || 0;
    const mcpTokens = sessTok + (Number(entry.fallbackMcpTokens) || 0);
    const mcpCalls = sessCalls + (Number(entry.fallbackMcpCalls) || 0);
    const totalTokens = userTokens + modelTokens + attachmentTokens + mcpTokens;
    return {
      pathHash: entry.pathHash || "",
      userTokens,
      modelTokens,
      mcpTokens,
      mcpCalls,
      attachmentTokens,
      attachmentCount: (Number(entry.domImageCount) || 0) + (Number(entry.domFileCount) || 0),
      userTurns: Number(entry.domUserTurns) || 0,
      modelTurns: Number(entry.domModelTurns) || 0,
      totalTokens,
      level: classifyContextLevel(totalTokens),
      isHighWater: Boolean(isHighWater),
      hasSessionMcp: sessCalls > 0,
    };
  }

  function recalcNow(resetHighWater = false) {
    if (destroyed) return null;
    clearTimeout(recalcTimer);
    recalcTimer = null;
    const path = currentRoute();
    const pathHash = hashChatPath(path);
    if (isCurrentHome() || !pathHash) {
      const had = estimate !== null;
      estimate = null;
      awaitingInitialDomPath = "";
      lastSelectorTier = 0;
      if (had) app.onRenderBottomRequest?.();
      return null;
    }
    const nowMs = Date.now();
    lastDomScanAt = nowMs;
    const scanned = scanConversationDom(app.doc);
    lastSelectorTier = Number(scanned.selectorTier) || 0;
    if (scanned.userTurns + scanned.modelTurns > 0 && awaitingInitialDomPath === path) awaitingInitialDomPath = "";
    const prevEntry = cacheMap[pathHash] || null;
    const prevTurns = prevEntry ? (Number(prevEntry.domUserTurns) || 0) + (Number(prevEntry.domModelTurns) || 0) : 0;
    const prevTok = prevEntry ? (Number(prevEntry.domUserTokens) || 0) + (Number(prevEntry.domModelTokens) || 0) + (Number(prevEntry.domAttachmentTokens) || 0) : 0;
    const curTurns = scanned.userTurns + scanned.modelTurns;
    const curTok = scanned.userTokens + scanned.modelTokens + scanned.attachmentTokens;
    const keepHighWater = Boolean(!resetHighWater && prevEntry && (curTurns < prevTurns || (curTurns === prevTurns && curTok < prevTok)));
    const nextEntry = keepHighWater
      ? { ...prevEntry, pathHash, updatedAt: nowMs }
      : {
          pathHash,
          domUserChars: scanned.userChars,
          domUserTokens: scanned.userTokens,
          domModelChars: scanned.modelChars,
          domModelTokens: scanned.modelTokens,
          domUserTurns: scanned.userTurns,
          domModelTurns: scanned.modelTurns,
          domImageCount: scanned.imageCount,
          domFileCount: scanned.fileCount,
          domAttachmentTokens: scanned.attachmentTokens,
          fallbackMcpChars: Number(prevEntry?.fallbackMcpChars) || 0,
          fallbackMcpTokens: Number(prevEntry?.fallbackMcpTokens) || 0,
          fallbackMcpCalls: Number(prevEntry?.fallbackMcpCalls) || 0,
          updatedAt: nowMs,
        };
    const domChanged = !prevEntry || ["domUserTokens", "domModelTokens", "domAttachmentTokens", "domUserTurns", "domModelTurns"].some((k) => prevEntry[k] !== nextEntry[k]);
    cacheMap[pathHash] = nextEntry;
    if (domChanged || resetHighWater) persistCache();
    const prevSig = estimate ? `${estimate.totalTokens}:${estimate.level}:${estimate.isHighWater}:${estimate.mcpCalls}` : "";
    estimate = buildEstimate(nextEntry, keepHighWater);
    if (prevSig !== `${estimate.totalTokens}:${estimate.level}:${estimate.isHighWater}:${estimate.mcpCalls}` || resetHighWater) {
      app.onRenderBottomRequest?.();
    }
    return estimate;
  }

  function scheduleRecalc(_reason, delayMs = 400) {
    if (destroyed) return;
    clearTimeout(recalcTimer);
    recalcTimer = setTimeout(() => recalcNow(false), delayMs);
  }

  function hydrateStorage() {
    Promise.resolve(transport.getContextCache?.()).then((loaded) => {
      if (destroyed || !loaded || typeof loaded !== "object") return;
      cacheMap = pruneContextCache({ ...loaded, ...cacheMap });
      if (!isCurrentHome()) scheduleRecalc("hydrate", 120);
    }).catch(() => {});
    Promise.resolve(transport.getModelTurns?.()).then((rows) => {
      if (destroyed || !Array.isArray(rows)) return;
      turnRecords = pruneTurnRecords([...rows, ...turnRecords]);
      if (app.getStateSnapshot?.()?.usageMenuOpen) app.onRenderBottomRequest?.();
    }).catch(() => {});
    Promise.resolve(transport.getRateLimitMarks?.()).then((marks) => {
      if (destroyed || !Array.isArray(marks)) return;
      rateLimitMarks = marks.filter((m) => m && typeof m === "object").slice(-RATE_MARK_MAX_ENTRIES);
    }).catch(() => {});
    try {
      unsubTurns = transport.onModelTurnsChange?.((rows) => {
        if (destroyed) return;
        turnRecords = pruneTurnRecords(rows);
        if (app.getStateSnapshot?.()?.usageMenuOpen) app.onRenderBottomRequest?.();
      });
    } catch {}
  }

  hydrateStorage();
  if (!isCurrentHome()) scheduleRecalc("init", 400);

  function readActiveModel() {
    const btn = app?.doc?.querySelectorAll ? findModelMenuButton(app.doc) : null;
    return { model: readCurrentModelFromButton(btn) || "未知模型", thinking: readCurrentThinkingFromButton(btn) || "" };
  }

  function renderContextSection() {
    const recalcBtn = el("button", { type: "button", class: "gb-usage-mini-btn", title: "重新扫描并重置历史折叠高水位", text: "↻ 重算" });
    recalcBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      recalcNow(true);
    });
    const sec = el("div", { class: "gb-ctx-section" }, [
      el("div", { class: "gb-ctx-head" }, [
        el("span", { class: "gb-usage-label", text: "会话上下文" }),
        el("div", { class: "gb-usage-right" }, [estimate ? el("span", { class: "gb-ctx-total", text: `${formatCompactTokens(estimate.totalTokens)} tok` }) : null, recalcBtn]),
      ]),
    ]);
    if (!estimate) {
      sec.append(el("div", { class: "gb-ctx-note", text: "当前会话暂无可估算内容" }));
    } else {
      const domMissingWithMcp = estimate.userTokens === 0 && estimate.modelTokens === 0 && estimate.mcpCalls > 0;
      const cells = [
        ["用户", domMissingWithMcp ? "—" : formatCompactTokens(estimate.userTokens)],
        ["回复", domMissingWithMcp ? "—" : formatCompactTokens(estimate.modelTokens)],
        [`MCP (${estimate.mcpCalls}次)`, formatCompactTokens(estimate.mcpTokens)],
        ["附件", formatCompactTokens(estimate.attachmentTokens)],
      ];
      sec.append(el("div", { class: "gb-ctx-grid" }, cells.map(([k, v]) => el("div", { class: "gb-ctx-cell" }, [el("span", { text: k }), el("strong", { text: v })]))));
      if (domMissingWithMcp) sec.append(el("div", { class: "gb-ctx-note", text: "暂未扫到页面对话正文，当前仅统计 MCP 工具开销" }));
      if (estimate.attachmentCount > 0) sec.append(el("div", { class: "gb-ctx-note", text: `含 ${estimate.attachmentCount} 个附件（按基础占位估算）` }));
      if (estimate.isHighWater) sec.append(el("div", { class: "gb-ctx-note", text: "含已折叠历史轮次缓存" }));
      if (estimate.level === "medium") sec.append(el("div", { class: "gb-ctx-alert", "data-tone": "warn", text: "上下文偏长（软参考，非平台硬上限），响应可能变慢，可按需整理要点" }));
      else if (estimate.level === "heavy") sec.append(el("div", { class: "gb-ctx-alert", "data-tone": "danger", text: "上下文已较重（软参考，非平台硬上限），易出现细节遗忘，建议做阶段交接并开新会话" }));
    }
    sec.append(el("div", { class: "gb-ctx-note", text: "估算值，不含系统提示、Skills、工具 Schema 与隐藏思考过程，实际占用通常更高。" }));
    return sec;
  }

  function renderTurnsSection(hasAbove) {
    const agg = aggregateModelTurns(turnRecords);
    const todayMap = new Map(agg.byModelToday.map((x) => [x.model, x.count]));
    const markBtn = el("button", { type: "button", class: "gb-usage-mini-btn", title: "记录当前时间点的分模型发送轮次作为限流参考", text: "标记限流" });
    markBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const { model } = readActiveModel();
      const row24 = agg.byModel24h.find((x) => x.model === model);
      rateLimitMarks = [...rateLimitMarks, { ts: Date.now(), model, count24h: row24 ? row24.count : agg.last24hTotal, countToday: todayMap.get(model) ?? agg.todayTotal }].slice(-RATE_MARK_MAX_ENTRIES);
      Promise.resolve(transport.setRateLimitMarks?.(rateLimitMarks)).catch(() => {});
      app.showToast?.("已记录当前限流参考点", "ok");
      app.onRenderBottomRequest?.();
    });
    const sec = el("div", { class: hasAbove ? "gb-ctx-section gb-usage-divider" : "gb-ctx-section" }, [
      el("div", { class: "gb-ctx-head" }, [
        el("div", { class: "gb-usage-meta" }, [
          el("span", { class: "gb-usage-label", text: "发送轮次" }),
          el("span", { class: "gb-usage-sub", text: `近24h ${agg.last24hTotal} / 今日 ${agg.todayTotal}` }),
        ]),
        markBtn,
      ]),
    ]);
    if (agg.byModel24h.length === 0) {
      sec.append(el("div", { class: "gb-ctx-note", text: "暂无本地发送记录" }));
    } else {
      sec.append(
        el("div", { class: "gb-turn-list" }, agg.byModel24h.slice(0, 6).map((item) =>
          el("div", { class: "gb-turn-row" }, [el("span", { text: item.model }), el("strong", { text: `${item.count} (今日 ${todayMap.get(item.model) || 0})` })])
        ))
      );
    }
    const { model: activeModel } = readActiveModel();
    const matchedMark = [...rateLimitMarks].reverse().find((m) => m.model === activeModel) || rateLimitMarks[rateLimitMarks.length - 1];
    if (matchedMark) {
      sec.append(el("div", { class: "gb-ctx-note", text: `参考限流点：${matchedMark.model} · 24h ${matchedMark.count24h} / 今日 ${matchedMark.countToday}` }));
    }
    return sec;
  }

  return {
    id: "context_meter",
    onRouteChange({ curPath, homeRedirect } = {}) {
      const nextPath = curPath || currentRoute();
      routeEnteredAt = Date.now();
      if (!homeRedirect) lastSendAt = 0;
      lastSelectorTier = 0;
      sessionMcpUsage = null;
      lastSessionMcpSig = "";
      if (isHomeUrlPath(nextPath) || !hashChatPath(nextPath)) {
        awaitingInitialDomPath = "";
        estimate = null;
        clearTimeout(recalcTimer);
        recalcTimer = null;
        app.onRenderBottomRequest?.();
      } else {
        awaitingInitialDomPath = nextPath;
        scheduleRecalc("route", 600);
      }
    },
    onDomTick({ path } = {}) {
      const cur = path || currentRoute();
      if (isHomeUrlPath(cur) || !hashChatPath(cur) || app.getActivityWindowState?.()?.generating) return;
      if (awaitingInitialDomPath === cur || estimate === null) scheduleRecalc("dom_mount", 600);
      else if (Date.now() - lastDomScanAt >= DOM_SCROLL_THROTTLE_MS) scheduleRecalc("dom_scroll", 1200);
    },
    onGenEnded() {
      if (!isCurrentHome()) scheduleRecalc("gen_end", 800);
    },
    onUsagePopoverOpen() {
      recalcNow(false);
    },
    onPollData(dashboard) {
      const sm = dashboard?.sessionMcpUsage || null;
      const smSig = sm ? `${sm.callCount}:${sm.estTokens}:${sm.updatedAt || ""}` : "";
      if (smSig !== lastSessionMcpSig) {
        lastSessionMcpSig = smSig;
        sessionMcpUsage = sm;
        if (!isCurrentHome()) scheduleRecalc("session_mcp", 300);
      }
      const rawCalls = Array.isArray(dashboard?.recentToolCalls)
        ? dashboard.recentToolCalls
        : (dashboard?.lastToolCall ? [dashboard.lastToolCall] : []);
      if (rawCalls.length === 0) return;
      const nowMs = Date.now();
      const isFirstSeed = !fallbackSeeded;
      fallbackSeeded = true;
      const watermarkMs = Math.min(routeEnteredAt, lastSendAt || routeEnteredAt) - 5000;
      const pathHash = hashChatPath(currentRoute());
      const onValidChat = !isCurrentHome() && Boolean(pathHash);
      const curProject = app.getStateSnapshot?.()?.selectedProjectId || "";
      const act = app.getActivityWindowState?.() || {};
      const isHidden = app.doc?.visibilityState === "hidden";
      const sendAgeMs = lastSendAt > 0 ? nowMs - lastSendAt : Infinity;
      const recentSendWindow = lastSendAt > 0 && sendAgeMs <= SEND_WINDOW_MS && (!isHidden || sendAgeMs <= HIDDEN_SEND_WINDOW_MS);
      const matchingActiveCall = !isHidden && Array.isArray(dashboard?.activeCalls) && dashboard.activeCalls.some((c) => c && (!c.projectId || !curProject || c.projectId === curProject));
      const ownerActive = Boolean(act.generating || act.residual || recentSendWindow || matchingActiveCall);
      let added = false;
      const prev = onValidChat ? { ...(cacheMap[pathHash] || { pathHash, updatedAt: nowMs }) } : null;
      for (const c of rawCalls) {
        if (!c?.id || seenFallbackCallIds.has(c.id)) continue;
        const createdMs = Date.parse(c.createdAt || "");
        if (isFirstSeed && (!Number.isFinite(createdMs) || createdMs < watermarkMs)) {
          addBoundedId(seenFallbackCallIds, c.id);
          continue;
        }
        if (!onValidChat) continue;
        addBoundedId(seenFallbackCallIds, c.id);
        const ageMs = Number.isFinite(createdMs) ? nowMs - createdMs : Infinity;
        if (c.hasSession !== false || !Number.isFinite(c.estTokens) || c.estTokens <= 0) continue;
        if (ageMs < -60_000 || ageMs >= FALLBACK_CALL_MAX_AGE_MS) continue;
        if (c.projectId && curProject && c.projectId !== curProject) continue;
        if (!ownerActive) continue;
        prev.fallbackMcpChars = (Number(prev.fallbackMcpChars) || 0) + (Number(c.requestChars) || 0) + (Number(c.responseChars) || 0);
        prev.fallbackMcpTokens = (Number(prev.fallbackMcpTokens) || 0) + Number(c.estTokens);
        prev.fallbackMcpCalls = (Number(prev.fallbackMcpCalls) || 0) + 1;
        prev.updatedAt = nowMs;
        added = true;
      }
      if (added) {
        cacheMap[pathHash] = prev;
        persistCache();
        scheduleRecalc("mcp_fallback", 400);
      }
    },
    onUserSend() {
      const nowMs = Date.now();
      lastSendAt = nowMs;
      if (nowMs - lastSendRecordAt < SEND_DEBOUNCE_MS) return;
      lastSendRecordAt = nowMs;
      const snap = app.getStateSnapshot?.() || {};
      const { model, thinking } = readActiveModel();
      const record = { ts: nowMs, model, thinking, project: snap.selectedProjectId || "", pathHash: hashChatPath(snap.path || currentRoute()) };
      const mergeAndSave = (baseRows) => {
        const merged = pruneTurnRecords([...(Array.isArray(baseRows) ? baseRows : turnRecords), record], nowMs);
        turnRecords = merged;
        Promise.resolve(transport.setModelTurns?.(merged)).catch(() => {});
        if (app.getStateSnapshot?.()?.usageMenuOpen) app.onRenderBottomRequest?.();
      };
      if (typeof transport.getModelTurns === "function") Promise.resolve(transport.getModelTurns()).then(mergeAndSave).catch(() => mergeAndSave(turnRecords));
      else mergeAndSave(turnRecords);
    },
    renderSlot(slotName) {
      const snap = app.getStateSnapshot?.() || {};
      if (slotName === "bottom-before-usage") {
        if (snap.isHome || !estimate || estimate.totalTokens <= 0) return null;
        const tone = estimate.level === "heavy" ? "danger" : estimate.level === "medium" ? "warn" : "normal";
        const pill = el("button", {
          type: "button",
          class: "gb-bar-btn gb-ctx-pill",
          "data-role": "context",
          "data-tone": tone,
          "data-active": String(Boolean(snap.usageMenuOpen)),
          title: `当前会话上下文估算 ${formatCompactTokens(estimate.totalTokens)} tok（点击查看构成）`,
        }, [el("span", { text: formatCompactTokens(estimate.totalTokens) })]);
        pill.addEventListener("click", (ev) => {
          ev.stopPropagation();
          app.toggleUsagePopover?.({ fetchUsage: false });
        });
        return pill;
      }
      if (slotName === "usage-popover-top") {
        const nodes = [];
        if (!snap.isHome) nodes.push(renderContextSection());
        nodes.push(renderTurnsSection(!snap.isHome));
        return nodes;
      }
      return null;
    },
    getDebugSnapshot() {
      const agg = aggregateModelTurns(turnRecords);
      return {
        pathHash: estimate?.pathHash || hashChatPath(currentRoute()),
        level: estimate?.level || "light",
        totalTokens: estimate?.totalTokens || 0,
        userTokens: estimate?.userTokens || 0,
        modelTokens: estimate?.modelTokens || 0,
        mcpTokens: estimate?.mcpTokens || 0,
        attachmentTokens: estimate?.attachmentTokens || 0,
        isHighWater: Boolean(estimate?.isHighWater),
        hasSessionMcp: Boolean(estimate?.hasSessionMcp),
        selectorTier: lastSelectorTier,
        turnCount24h: agg.last24hTotal,
        turnCountToday: agg.todayTotal,
      };
    },
    destroy() {
      destroyed = true;
      clearTimeout(recalcTimer);
      recalcTimer = null;
      try { unsubTurns?.(); } catch {}
      unsubTurns = null;
    },
  };
}
