import { findComposerPill, isHomeUrlPath, redactGeminiPath } from "./dom_helpers.js";
import { findComposerEditor } from "./connector.js";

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

export function collectGeminiDomSnapshot({
  doc = document,
  effectiveConnectorName = "",
  modelLockConfig = null,
  extensionVersion = "",
  consentDiag = null,
  tabSessionId = "",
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
      editors,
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
    webTraceTail,
  };
}
