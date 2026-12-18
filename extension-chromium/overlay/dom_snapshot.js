import { findComposerPill, isHomeUrlPath, redactGeminiPath } from "./dom_helpers.js";
import { normalizeConnectorName } from "./mention_menu.js";
import { detectEditorEngine, findComposerEditor } from "./editor_adapter.js";

function shortText(val, maxLen = 60) {
  const s = String(val ?? "").replace(/[\u200b-\u200d\ufeff\s]+/g, " ").trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen)}…`;
}

function summarizeRect(elNode) {
  const r = elNode?.getBoundingClientRect?.();
  if (!r) return null;
  return {
    x: Math.round(r.left),
    y: Math.round(r.top),
    w: Math.round(r.width),
    h: Math.round(r.height),
  };
}

function summarizeStyle(elNode) {
  if (typeof getComputedStyle !== "function" || !elNode) return {};
  try {
    const st = getComputedStyle(elNode);
    return {
      display: st.display,
      visibility: st.visibility,
      opacity: st.opacity,
    };
  } catch {
    return {};
  }
}

function summarizeParentChain(elNode, maxDepth = 3) {
  const chain = [];
  let cur = elNode?.parentElement;
  while (cur && chain.length < maxDepth) {
    chain.push({
      tag: cur.tagName?.toLowerCase() || "",
      id: cur.id || "",
      cls: shortText(typeof cur.className === "string" ? cur.className : "", 80),
      role: cur.getAttribute?.("role") || "",
    });
    cur = cur.parentElement;
  }
  return chain;
}

function isBridgeOrNav(elNode) {
  return Boolean(
    !elNode ||
      elNode.closest?.("[data-gemini-bridge-host]") ||
      elNode.closest?.('nav, aside, [role="navigation"]')
  );
}

function describeControl(elNode, overlayRoot, includeParents = false) {
  const st = summarizeStyle(elNode);
  const info = {
    tag: elNode.tagName?.toLowerCase() || "",
    id: elNode.id || "",
    cls: shortText(typeof elNode.className === "string" ? elNode.className : "", 90),
    role: elNode.getAttribute?.("role") || "",
    ariaLabel: shortText(elNode.getAttribute?.("aria-label") || "", 80),
    dataTestId: elNode.getAttribute?.("data-test-id") || elNode.getAttribute?.("data-testid") || "",
    text: shortText(elNode.innerText ?? elNode.textContent ?? "", 50),
    rect: summarizeRect(elNode),
    display: st.display || "",
    visibility: st.visibility || "",
    opacity: st.opacity || "",
    hiddenAncestor: Boolean(elNode.closest?.('[aria-hidden="true"], [hidden], [inert]')),
    inOverlay: Boolean(overlayRoot && overlayRoot.contains?.(elNode)),
  };
  if (includeParents) {
    info.parents = summarizeParentChain(elNode, 3);
  }
  return info;
}

function describeConsentCards(doc, overlayRoot) {
  const nodes = [
    ...doc.querySelectorAll(
      "remy-confirmation-card-v2, remy-confirmation-card, [data-preview-consent-card], [data-gb-hijacked]"
    ),
  ].filter((n) => !n.closest?.("[data-gemini-bridge-host]"));
  return nodes.slice(0, 8).map((card) => {
    const headingEl = card.querySelector?.("h1, h2, h3, h4");
    const lightBtns = [...(card.querySelectorAll?.('button, [role="button"]') || [])];
    const shadowBtns = card.shadowRoot
      ? [...card.shadowRoot.querySelectorAll('button, [role="button"]')]
      : [];
    const allBtns = [...new Set([...lightBtns, ...shadowBtns])].slice(0, 12);
    return {
      tag: card.tagName?.toLowerCase() || "",
      cls: shortText(typeof card.className === "string" ? card.className : "", 90),
      hijackedAttr: card.getAttribute?.("data-gb-hijacked") || "",
      hasShadowRoot: Boolean(card.shadowRoot),
      rect: summarizeRect(card),
      heading: headingEl ? shortText(headingEl.innerText ?? headingEl.textContent ?? "", 50) : "",
      buttons: allBtns.map((b) => ({
        ...describeControl(b, overlayRoot, false),
        disabled: Boolean(b.disabled),
        ariaDisabled: b.getAttribute?.("aria-disabled") || "",
        hidden: Boolean(b.hidden),
        isConnected: Boolean(b.isConnected),
        hasShadowRoot: Boolean(b.shadowRoot),
        jsaction: shortText(b.getAttribute?.("jsaction") || "", 80),
        inCardShadow: Boolean(card.shadowRoot && card.shadowRoot.contains?.(b)),
        childTags: [...(b.children || [])].slice(0, 6).map((c) => c.tagName?.toLowerCase() || ""),
      })),
    };
  });
}

function sanitizeTraceItem(item) {
  if (!item || typeof item !== "object") return item;
  const copy = { ...item };
  if (typeof copy.path === "string") copy.path = redactGeminiPath(copy.path);
  if (typeof copy.from === "string") copy.from = redactGeminiPath(copy.from);
  if (typeof copy.to === "string") copy.to = redactGeminiPath(copy.to);
  return copy;
}

function summarizeNodeAttrs(elNode) {
  const names = [];
  const dataAttrs = {};
  const attrs = elNode?.attributes;
  if (!attrs) return { attrNames: names, dataAttrs };
  for (let i = 0; i < attrs.length && names.length < 12; i++) {
    const a = attrs[i];
    if (!a || !a.name || a.name === "class" || a.name === "style") continue;
    names.push(a.name);
    if (a.name.startsWith("data-")) {
      dataAttrs[a.name] = shortText(a.value || "", 40);
    }
  }
  return { attrNames: names, dataAttrs };
}

function summarizeChipCandidate(elNode, connLower) {
  const raw = String(elNode?.textContent ?? "");
  const clean = normalizeConnectorName(raw);
  const matchesConnector = Boolean(connLower && clean.toLowerCase().includes(connLower));
  const { attrNames, dataAttrs } = summarizeNodeAttrs(elNode);
  const visibleText = raw.replace(/[\u200b-\u200d\ufeff]/g, (ch) => (ch === "\ufeff" ? "[BOM]" : "[ZW]"));
  const safeLabel =
    matchesConnector || raw.length <= 24 ? shortText(visibleText, 40) : "[redacted]";
  return {
    tag: elNode.tagName?.toLowerCase() || "",
    id: elNode.id || "",
    cls: shortText(typeof elNode.className === "string" ? elNode.className : "", 70),
    role: elNode.getAttribute?.("role") || "",
    contentEditable: elNode.getAttribute?.("contenteditable") || "",
    attrNames,
    dataAttrs,
    hasBom: raw.includes("\ufeff"),
    matchesConnector,
    textLen: raw.length,
    safeLabel,
    rect: summarizeRect(elNode),
  };
}

function describeEditorStructure(editorNode, effectiveConnectorName = "") {
  if (!editorNode) return null;
  const raw = String(editorNode.textContent ?? "");
  const connLower = normalizeConnectorName(effectiveConnectorName).toLowerCase();
  const cleanLower = normalizeConnectorName(raw).toLowerCase();
  const descendants = [...(editorNode.querySelectorAll?.("*") || [])].slice(0, 25);
  return {
    tag: editorNode.tagName?.toLowerCase() || "",
    childElementCount: editorNode.children?.length ?? 0,
    textLen: raw.length,
    hasBom: raw.includes("\ufeff"),
    hasZeroWidth: /[\u200b-\u200d\ufeff]/.test(raw),
    containsConnectorName: Boolean(connLower && cleanLower.includes(connLower)),
    inlineNodes: descendants.map((n) => summarizeChipCandidate(n, connLower)),
  };
}

function describePillStructure(pillNode, editorNode, effectiveConnectorName = "") {
  if (!pillNode) return [];
  const connLower = normalizeConnectorName(effectiveConnectorName).toLowerCase();
  const out = [];
  for (const n of pillNode.querySelectorAll?.("*") || []) {
    if (out.length >= 25) break;
    if (n.closest?.("[data-gemini-bridge-host]")) continue;
    if (editorNode && (n === editorNode || editorNode.contains?.(n) || n.contains?.(editorNode))) continue;
    const item = summarizeChipCandidate(n, connLower);
    const hasChipHint =
      item.matchesConnector ||
      item.hasBom ||
      Object.keys(item.dataAttrs).some((k) => /mention|chip|tool|app|skill|agent|ext/i.test(k));
    if (hasChipHint || (item.textLen > 0 && item.textLen <= 24 && item.tag !== "svg" && item.tag !== "path")) {
      out.push(item);
    }
  }
  return out;
}

const DIAG_SELECTORS = {
  userQueryTag: "user-query",
  userQueryTestId: '[data-test-id="user-query"]',
  modelResponseTag: "model-response",
  modelResponseTestId: '[data-test-id="model-response"]',
  authorRoleUser: '[data-message-author-role="user"]',
  authorRoleModel: '[data-message-author-role="model"]',
  article: "article",
  sectionAriaLabel: "section[aria-label]",
  turnStatusStreaming: '[data-turn-status="streaming"]',
  ariaBusyTrue: '[aria-busy="true"]',
  remyToolCall: "remy-tool-call",
  remyConsentCard: "remy-confirmation-card-v2, remy-confirmation-card",
  toolCallClass: '[class*="tool-call"]',
  extensionCallClass: '[class*="extension-call"]',
  modelThoughts: "model-thoughts",
  thoughtTestId: '[data-test-id*="thought"]',
  progressIndicators: 'mat-progress-spinner, mat-progress-bar, [role="progressbar"]',
  stopButton: 'button[aria-label*="Stop" i], button[aria-label*="停止"], button[aria-label*="中断"]',
  turnRoleAttr: "[data-turn-role]",
};
const TOOL_PROGRESS_SKELETON_SEL =
  'remy-tool-call, remy-confirmation-card-v2, remy-confirmation-card, [class*="tool-call"], [class*="extension-call"], model-thoughts, [data-test-id*="thought"], mat-progress-spinner, mat-progress-bar, [role="progressbar"], [aria-busy="true"]';
const TURN_SAMPLE_SEL =
  'user-query, [data-test-id="user-query"], model-response, [data-test-id="model-response"], [data-message-author-role]';
const TURN_LABEL_PATTERN_RE = /^(你|用户|you|user|gemini|assistant|模型)/i;

function safeQueryAll(root, sel) {
  try {
    return [...(root?.querySelectorAll?.(sel) || [])].filter((n) => !isBridgeOrNav(n));
  } catch {
    return [];
  }
}

function safeAttrToken(val, maxLen = 40) {
  return shortText(String(val ?? "").replace(/[0-9a-f]{12,}/gi, "<id>").replace(/\d{8,}/g, "<id>"), maxLen);
}

function topCounts(values, maxEntries = 20) {
  const map = new Map();
  for (const raw of values) {
    if (!raw) continue;
    map.set(raw, (map.get(raw) || 0) + 1);
  }
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, maxEntries)
    .map(([value, count]) => ({ value, count }));
}

function countChildTags(node, maxEntries = 10) {
  return topCounts([...(node?.children || [])].map((c) => c.tagName?.toLowerCase() || ""), maxEntries);
}

function describeConversationDomDiag(doc, vh = 0) {
  const selectorCounts = {};
  for (const [key, sel] of Object.entries(DIAG_SELECTORS)) {
    selectorCounts[key] = safeQueryAll(doc, sel).length;
  }
  const mainEl = safeQueryAll(doc, 'main, [role="main"], infinite-scroller, chat-window')[0] || null;
  const scope = mainEl || doc;
  const sectionNodes = safeQueryAll(scope, "section[aria-label]");
  const safeSectionLabels = sectionNodes.map((n) => {
    const lbl = shortText(n.getAttribute?.("aria-label") || "", 32);
    return TURN_LABEL_PATTERN_RE.test(lbl) ? lbl.replace(/\d+/g, "<n>").slice(0, 24) : "<other>";
  });
  const customTags = safeQueryAll(scope, "*")
    .slice(0, 800)
    .map((n) => n.tagName?.toLowerCase() || "")
    .filter((t) => t.includes("-") && !t.startsWith("gb-"));
  // 严禁采样任何 textContent/innerText，仅记录结构标签、安全属性与矩形位置
  const summarizeSkeleton = (n) => ({
    tag: n.tagName?.toLowerCase() || "",
    cls: shortText(typeof n.className === "string" ? n.className : "", 80),
    role: n.getAttribute?.("role") || "",
    dataTestId: safeAttrToken(n.getAttribute?.("data-test-id") || ""),
    authorRole: safeAttrToken(n.getAttribute?.("data-message-author-role") || "", 24),
    ariaBusy: n.getAttribute?.("aria-busy") || "",
    dataTurnStatus: safeAttrToken(n.getAttribute?.("data-turn-status") || "", 24),
    attrNames: summarizeNodeAttrs(n).attrNames,
    rect: summarizeRect(n),
    parents: summarizeParentChain(n, 3),
  });
  const toolAndProgressSkeleton = safeQueryAll(doc, TOOL_PROGRESS_SKELETON_SEL)
    .slice(0, 12)
    .map((n) => {
      const info = summarizeSkeleton(n);
      info.inUpperViewport = Boolean(info.rect && vh > 0 && info.rect.y < vh * 0.45);
      return info;
    });
  const turnParents = safeQueryAll(doc, TURN_SAMPLE_SEL)
    .slice(0, 4)
    .map((n) => ({ ...summarizeSkeleton(n), childTags: countChildTags(n, 10) }));
  return {
    selectorCounts,
    mainContainer: mainEl
      ? {
          tag: mainEl.tagName?.toLowerCase() || "",
          cls: shortText(typeof mainEl.className === "string" ? mainEl.className : "", 80),
          role: mainEl.getAttribute?.("role") || "",
          childCount: mainEl.children?.length ?? 0,
          attrNames: summarizeNodeAttrs(mainEl).attrNames,
          rect: summarizeRect(mainEl),
          childTags: countChildTags(mainEl, 12),
        }
      : null,
    attrDistribution: {
      dataTestIds: topCounts(safeQueryAll(scope, "[data-test-id]").map((n) => safeAttrToken(n.getAttribute?.("data-test-id"))), 25),
      dataTurnRoles: topCounts(safeQueryAll(scope, "[data-turn-role]").map((n) => safeAttrToken(n.getAttribute?.("data-turn-role"), 24)), 10),
      dataTurnStatuses: topCounts(safeQueryAll(scope, "[data-turn-status]").map((n) => safeAttrToken(n.getAttribute?.("data-turn-status"), 24)), 10),
      dataMessageAuthorRoles: topCounts(safeQueryAll(scope, "[data-message-author-role]").map((n) => safeAttrToken(n.getAttribute?.("data-message-author-role"), 24)), 10),
      sectionAriaLabels: { total: sectionNodes.length, patterns: topCounts(safeSectionLabels, 8) },
    },
    customElementTags: topCounts(customTags, 20),
    toolAndProgressSkeleton,
    turnParents,
  };
}

export function collectGeminiDomSnapshot({
  doc = document,
  effectiveConnectorName = "",
  modelLockConfig = null,
  extensionVersion = "",
  consentDiag = null,
  tabSessionId = "",
  runtimeState = null,
  fsmSnapshot = null,
  featureSnapshots = null,
  lastActivateDiag = null,
  activationWaterfalls = null,
} = {}) {
  const pathname = globalThis.location?.pathname || "/";
  const isHome = isHomeUrlPath(pathname);
  const vw = globalThis.innerWidth || doc.documentElement?.clientWidth || 0;
  const vh = globalThis.innerHeight || doc.documentElement?.clientHeight || 0;

  const overlayRoot = doc.querySelector?.(".cdk-overlay-container") || null;
  const overlayPanes = overlayRoot
    ? [...overlayRoot.querySelectorAll(".cdk-overlay-pane")].slice(0, 12).map((p) => ({
        cls: shortText(typeof p.className === "string" ? p.className : "", 80),
        rect: summarizeRect(p),
        childCount: p.children?.length ?? 0,
      }))
    : [];

  const foundPill = findComposerPill(doc);
  const editorNode = findComposerEditor(doc, foundPill?.pill || null);

  // 仅采集编辑器容器结构与属性，绝不读取用户输入的正文内容
  const editors = [...doc.querySelectorAll('[contenteditable="true"], rich-textarea, textarea')]
    .filter((n) => !n.closest?.("[data-gemini-bridge-host]"))
    .slice(0, 10)
    .map((n) => ({
      tag: n.tagName?.toLowerCase() || "",
      cls: shortText(typeof n.className === "string" ? n.className : "", 90),
      role: n.getAttribute?.("role") || "",
      ariaLabel: shortText(n.getAttribute?.("aria-label") || "", 80),
      rect: summarizeRect(n),
      isPrimaryDetected: Boolean(editorNode && n === editorNode),
      parents: summarizeParentChain(n, 2),
    }));

  const bottomControls = [...doc.querySelectorAll('button, [role="button"]')]
    .filter((n) => !isBridgeOrNav(n))
    .map((n) => ({ node: n, rect: summarizeRect(n) }))
    .filter((it) => it.rect && it.rect.w > 0 && it.rect.h > 0 && it.rect.y >= vh * 0.45)
    .slice(0, 40)
    .map((it) => describeControl(it.node, overlayRoot, false));

  const menus = [...doc.querySelectorAll('[role="menu"], [role="listbox"]')]
    .filter((n) => !isBridgeOrNav(n))
    .slice(0, 15)
    .map((n) => ({
      ...describeControl(n, overlayRoot, true),
      childCount: n.children?.length ?? 0,
    }));

  const menuItems = [
    ...doc.querySelectorAll(
      '[role="menuitem"], [role="option"], [role="menuitemradio"], [role="menuitemcheckbox"]'
    ),
  ]
    .filter((n) => !isBridgeOrNav(n))
    .slice(0, 60)
    .map((n) => describeControl(n, overlayRoot, true));

  let webTraceTail = [];
  try {
    const rawTrace = globalThis.localStorage?.getItem("gb_web_trace_v1");
    if (rawTrace) {
      const parsed = JSON.parse(rawTrace);
      if (Array.isArray(parsed)) {
        const sanitized = parsed.map(sanitizeTraceItem);
        if (tabSessionId) {
          const currentIndices = [];
          const otherIndices = [];
          for (let i = 0; i < sanitized.length; i++) {
            if (sanitized[i]?.tab === tabSessionId) currentIndices.push(i);
            else otherIndices.push(i);
          }
          if (currentIndices.length > 0) {
            const keepIdx = new Set([
              ...currentIndices.slice(-25),
              ...otherIndices.slice(-5),
            ]);
            webTraceTail = sanitized.filter((_, idx) => keepIdx.has(idx)).slice(-30);
          } else {
            webTraceTail = sanitized.slice(-25);
          }
        } else {
          webTraceTail = sanitized.slice(-25);
        }
      }
    }
  } catch {}

  return {
    schemaVersion: 1,
    meta: {
      capturedAt: new Date().toISOString(),
      isHome,
      pathKind: redactGeminiPath(pathname),
      tabSessionId: tabSessionId || "",
      viewport: { w: vw, h: vh },
      extensionVersion,
      effectiveConnectorName,
      modelLock: modelLockConfig
        ? {
            enabled: Boolean(modelLockConfig.enabled),
            target: modelLockConfig.target || "",
            thinkingTarget: modelLockConfig.thinkingTarget || "",
            chatModeTarget: modelLockConfig.chatModeTarget || "",
          }
        : null,
      consentDiag,
    },
    composer: {
      pillFound: Boolean(foundPill?.pill),
      pillExplicit: Boolean(foundPill?.explicit),
      pillTag: foundPill?.pill?.tagName?.toLowerCase() || "",
      pillCls: shortText(typeof foundPill?.pill?.className === "string" ? foundPill.pill.className : "", 90),
      pillRect: summarizeRect(foundPill?.pill),
      detectedEngine: editorNode ? detectEditorEngine(editorNode, { pillEl: foundPill?.pill || null }) : null,
      editors,
      editorStructure: describeEditorStructure(editorNode, effectiveConnectorName),
      pillStructure: describePillStructure(foundPill?.pill, editorNode, effectiveConnectorName),
    },
    overlayContainer: {
      exists: Boolean(overlayRoot),
      rect: summarizeRect(overlayRoot),
      panes: overlayPanes,
    },
    menus,
    menuItems,
    bottomControls,
    consentCards: describeConsentCards(doc, overlayRoot),
    conversationDomDiag: describeConversationDomDiag(doc, vh),
    webTraceTail,
    runtimeState: {
      path: redactGeminiPath(runtimeState?.path ?? pathname),
      selectedProjectId: String(runtimeState?.selectedProjectId ?? ""),
      connectorDraftActive: Boolean(runtimeState?.connectorDraftActive),
      modelLockPending: Boolean(runtimeState?.modelLockPending),
      autoActivateAttempted: Boolean(runtimeState?.autoActivateAttempted),
      isEditorComposing: Boolean(runtimeState?.isEditorComposing),
      lastEditorInputAgeMs: Number.isFinite(Number(runtimeState?.lastEditorInputAgeMs))
        ? Number(runtimeState.lastEditorInputAgeMs)
        : null,
      drawerOpen: Boolean(runtimeState?.drawerOpen),
      activeApprovalsCount: Number.isFinite(Number(runtimeState?.activeApprovalsCount))
        ? Number(runtimeState.activeApprovalsCount)
        : 0,
      composerLock: runtimeState?.composerLock ?? null,
    },
    fsmSnapshot: fsmSnapshot ?? null,
    lastActivateDiag: lastActivateDiag ?? null,
    featureSnapshots:
      featureSnapshots && typeof featureSnapshots === "object" && !Array.isArray(featureSnapshots)
        ? featureSnapshots
        : {},
    activationWaterfalls: Array.isArray(activationWaterfalls)
      ? activationWaterfalls.map((w) => (w && typeof w.path === "string" ? { ...w, path: redactGeminiPath(w.path) } : w))
      : [],
  };
}
