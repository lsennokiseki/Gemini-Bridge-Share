import { findComposerPill, isHomeUrlPath } from "./dom_helpers.js";
import {
  activateGeminiConnector,
  deactivateGeminiConnectorAsync,
  findComposerEditor,
  hasConnectorMentionInEditor,
  isAppFooterText,
  isAttachmentMenuText,
  isSkillFooterText,
  normalizeConnectorName,
} from "./connector.js";

const ACTIVATED_PATHS_KEY = "gemini_bridge_activated_paths_v1";

function addBoundedSet(set, val, maxSize = 400) {
  if (set.has(val)) {
    set.delete(val);
    set.add(val);
    return;
  }
  set.add(val);
  while (set.size > maxSize) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

export function createConnectorActionsController(ctx) {
  const { doc, transport, state, defaultConnectorName } = ctx;

  function effectiveConnectorName() {
    const saved = normalizeConnectorName(state.connectorName);
    if (saved && !isSkillFooterText(saved) && !isAppFooterText(saved) && !isAttachmentMenuText(saved)) return saved;
    return defaultConnectorName;
  }

  function setConnectorName(nextName) {
    const rawCleaned = normalizeConnectorName(nextName);
    const cleaned = isAttachmentMenuText(rawCleaned) ? "" : rawCleaned;
    state.connectorName = cleaned;
    state.connectorNameDraft = cleaned || defaultConnectorName;
    if (typeof transport.setConnectorName === "function") {
      Promise.resolve(transport.setConnectorName(cleaned)).catch(() => {});
    } else if (transport.mode !== "extension") {
      try {
        localStorage.setItem("gemini_bridge_connector_name", cleaned);
      } catch {}
    }
  }

  let unsubConnectorStorage = null;
  let deactivatingConnector = false;
  let deactivateSeq = 0;
  let deactivateResidualPath = "";
  let deactivatedBounceGuard = null;
  if (typeof transport.getConnectorName === "function") {
    Promise.resolve(transport.getConnectorName())
      .then((saved) => {
        if (ctx.isDestroyed()) return;
        const cleaned = normalizeConnectorName(saved);
        if (cleaned !== state.connectorName) {
          state.connectorName = cleaned;
          state.connectorNameDraft = cleaned || defaultConnectorName;
          ctx.scanWebConsent();
          ctx.renderTop();
          ctx.renderBottom();
        }
      })
      .catch(() => {});
  } else if (transport.mode !== "extension") {
    try {
      const saved = normalizeConnectorName(localStorage.getItem("gemini_bridge_connector_name") || "");
      state.connectorName = saved;
      state.connectorNameDraft = saved || defaultConnectorName;
    } catch {}
  }
  if (typeof transport.onConnectorNameChange === "function") {
    unsubConnectorStorage = transport.onConnectorNameChange((nextVal) => {
      if (ctx.isDestroyed()) return;
      const cleaned = normalizeConnectorName(nextVal);
      if (cleaned === state.connectorName) return;
      state.connectorName = cleaned;
      state.connectorNameDraft = cleaned || defaultConnectorName;
      ctx.scanWebConsent();
      ctx.renderTop();
      ctx.renderBottom();
    });
  }

  function normalizeActivatedChatPath(pathname) {
    return ctx.chat.normalizeDeactivatedChatPath(pathname) || (typeof pathname === "string" ? pathname.trim() : "");
  }

  try {
    const rawPaths = globalThis.sessionStorage?.getItem(ACTIVATED_PATHS_KEY);
    if (rawPaths) {
      const parsed = JSON.parse(rawPaths);
      if (Array.isArray(parsed)) {
        for (const p of parsed) {
          const norm = normalizeActivatedChatPath(p);
          if (norm && norm.startsWith("/") && !isHomeUrlPath(norm)) state.activatedChatPaths.add(norm);
        }
      }
    }
  } catch {}

  function persistActivatedPaths() {
    try {
      const arr = [...state.activatedChatPaths].slice(-50);
      globalThis.sessionStorage?.setItem(ACTIVATED_PATHS_KEY, JSON.stringify(arr));
    } catch {}
  }

  function markChatPathActivated(pathname) {
    const norm = normalizeActivatedChatPath(pathname);
    if (!norm || isHomeUrlPath(norm)) return;
    if (!state.activatedChatPaths.has(norm)) {
      addBoundedSet(state.activatedChatPaths, norm, 200);
      persistActivatedPaths();
    }
  }

  function unmarkChatPathActivated(pathname) {
    if (!pathname) return;
    const norm = normalizeActivatedChatPath(pathname);
    let changed = state.activatedChatPaths.delete(pathname);
    if (norm && state.activatedChatPaths.delete(norm)) changed = true;
    if (changed) persistActivatedPaths();
  }

  function isConnectorActiveNow() {
    if (state.connectorDraftActive) return true;
    const curPath = location.pathname || "/";
    const norm = normalizeActivatedChatPath(curPath);
    if (!isHomeUrlPath(curPath) && (state.activatedChatPaths.has(curPath) || (norm && state.activatedChatPaths.has(norm)))) {
      return true;
    }
    if (
      isHomeUrlPath(curPath) &&
      state.pendingHomeActivatedAt > 0 &&
      Date.now() - state.pendingHomeActivatedAt < 10 * 60 * 1000
    ) {
      return true;
    }
    return false;
  }

  function syncConnectorActiveState(triggerRender = true, options = {}) {
    const prev = isConnectorActiveNow();
    const prevDraftActive = state.connectorDraftActive;
    const editor = findComposerEditor(doc, ctx.layout.getCachedFound()?.pill || null);
    const inDraft = Boolean(editor && hasConnectorMentionInEditor(editor, effectiveConnectorName()));
    const curPath = location.pathname || "/";
    const now = Date.now();

    if (options?.fromNavigation) {
      deactivateResidualPath = "";
      deactivatedBounceGuard = null;
      state.navigatingTransitionUntil = now + 1200;
      state.staleNavEditor = inDraft ? editor : null;
      state.staleNavPath = inDraft ? String(options?.prevPath || "") : "";
      state.connectorDraftActive = false;
      const normNew = ctx.chat.getNormalizedSessionPath?.(curPath) || "";
      if (state.dashboard?.chatSession && state.dashboard.chatSession.path !== normNew) {
        state.dashboard.chatSession = null;
      }
      if (state.dashboard && !state.loading && options?.prevPath && options.prevPath !== curPath) {
        Promise.resolve().then(() => {
          if (!ctx.isDestroyed() && !state.loading) ctx.refreshAll(false, true);
        });
      }
      const next = isConnectorActiveNow();
      if (triggerRender && next !== prev) ctx.renderBottom();
      return next;
    }

    if (!inDraft) {
      deactivateResidualPath = "";
      if (state.staleNavEditor || state.navigatingTransitionUntil > 0) {
        state.staleNavEditor = null;
        state.staleNavPath = "";
        state.navigatingTransitionUntil = 0;
      }
    } else {
      const inNavCooldown =
        state.navigatingTransitionUntil > 0 &&
        now < state.navigatingTransitionUntil &&
        (editor === state.staleNavEditor || (state.staleNavPath && state.staleNavPath !== curPath));
      if (inNavCooldown) {
        state.connectorDraftActive = false;
        const next = isConnectorActiveNow();
        if (triggerRender && next !== prev) ctx.renderBottom();
        return next;
      }
      if (deactivatingConnector) {
        return isConnectorActiveNow();
      }
      state.staleNavEditor = null;
      state.staleNavPath = "";
      state.navigatingTransitionUntil = 0;
      const normCur = normalizeActivatedChatPath(curPath);
      const bounceHit = Boolean(deactivatedBounceGuard && deactivatedBounceGuard.path === normCur && now < deactivatedBounceGuard.until);
      if (bounceHit || (deactivateResidualPath && deactivateResidualPath === normCur)) {
        if (bounceHit) {
          deactivateResidualPath = normCur;
          deactivatedBounceGuard = null;
          ctx.appendWebTrace?.("deactivate_bounce", { path: normCur });
          ctx.showToast?.(`「${effectiveConnectorName()}」标签被编辑器恢复，请按 Backspace 手动删除`, "error");
        }
        state.connectorDraftActive = true;
        const next = isConnectorActiveNow();
        if (triggerRender && next !== prev) ctx.renderBottom();
        return next;
      }
    }

    state.connectorDraftActive = inDraft;
    if (inDraft) {
      if (isHomeUrlPath(curPath)) {
        state.userDeactivatedHome = false;
        state.pendingHomeDeactivatedTransferAt = 0;
        state.pendingHomeActivatedAt = Date.now();
      } else {
        ctx.chat.unmarkChatPathDeactivated(curPath);
        markChatPathActivated(curPath);
        ctx.chat.ensureSessionTicketForCurrentPath?.({ pathname: curPath });
      }
    } else if (
      prevDraftActive &&
      editor &&
      editor.isConnected &&
      !options?.fromSend &&
      !state.activatingConnector &&
      !state.pendingNextTurnActivate &&
      !(state.turnSendAt > 0 && Date.now() - state.turnSendAt < 3000) &&
      isHomeUrlPath(curPath)
    ) {
      state.pendingHomeActivatedAt = 0;
    }
    const next = isConnectorActiveNow();
    if (triggerRender && next !== prev) ctx.renderBottom();
    return next;
  }

  function triggerDeactivateConnector() {
    const targetName = effectiveConnectorName();
    const curPath = location.pathname || "/";
    const normCur = normalizeActivatedChatPath(curPath);
    const lock = ctx.composerLock || null;
    const mySeq = ++deactivateSeq;
    // 先同步落地用户取消意图，防止异步清理/框架回弹期间丢失取消态
    state.connectorDraftActive = false;
    state.pendingHomeActivatedAt = 0;
    if (isHomeUrlPath(curPath)) state.userDeactivatedHome = true;
    else ctx.chat.markChatPathDeactivated(curPath);
    state.pendingNextTurnActivate = false;
    unmarkChatPathActivated(curPath);
    state.connectorPicker = null;
    deactivateResidualPath = normCur;
    deactivatedBounceGuard = null;
    ctx.activationFsm?.onUserDeactivated?.("button_click");
    const initPill = ctx.layout.getCachedFound()?.pill || findComposerPill(doc)?.pill || null;
    const initEditor = findComposerEditor(doc, initPill);
    const hasChipNow = Boolean(initEditor && targetName && hasConnectorMentionInEditor(initEditor, targetName));
    if (!hasChipNow) {
      deactivatingConnector = false;
      deactivateResidualPath = "";
      ctx.showToast(`已取消激活「${targetName}」`, "info");
      ctx.renderAll();
      return { status: "deactivated", removedFromEditor: false, stillPresent: false, method: "none", name: targetName };
    }
    deactivatingConnector = true;
    ctx.renderAll();
    const runDeactWithLease = async (lease) => {
      const runScope = (fn) =>
        ctx.automationGuard ? ctx.automationGuard.runAutomated("connector_deactivate", fn) : fn();
      try {
        if (ctx.isDestroyed() || deactivateSeq !== mySeq || (location.pathname || "/") !== curPath || lease?.signal?.aborted) {
          return { status: "aborted", reason: "superseded" };
        }
        const res = await runScope(() =>
          deactivateGeminiConnectorAsync({
            doc,
            pillEl: ctx.layout.getCachedFound()?.pill || findComposerPill(doc)?.pill || null,
            targetName,
            editorAdapter: ctx.editorAdapter || null,
            signal: lease?.signal || null,
          })
        );
        if (ctx.isDestroyed() || deactivateSeq !== mySeq || (location.pathname || "/") !== curPath) {
          return res;
        }
        ctx.appendWebTrace?.("deactivate_diag", {
          engine: res?.engine || "unknown",
          method: res?.method || "none",
          removed: Boolean(res?.removedFromEditor),
          stillPresent: Boolean(res?.stillPresent),
          aborted: Boolean(res?.aborted),
          steps: Array.isArray(res?.steps) ? res.steps.slice(0, 8) : [],
        });
        if (res?.aborted) return res;
        if (res?.stillPresent) {
          deactivateResidualPath = normCur;
          state.connectorDraftActive = true;
          ctx.showToast(`未能自动移除「${targetName}」标签，请按 Backspace 手动删除`, "error");
        } else {
          deactivateResidualPath = "";
          if (res?.removedFromEditor) deactivatedBounceGuard = { path: normCur, until: Date.now() + 1000 };
          state.connectorDraftActive = false;
          ctx.showToast(
            res?.removedFromEditor ? `已取消激活并移除「${targetName}」` : `已取消激活「${targetName}」`,
            "info"
          );
        }
        ctx.renderAll();
        return res;
      } finally {
        if (deactivateSeq === mySeq) deactivatingConnector = false;
        lease?.release();
      }
    };
    if (lock?.getHolder?.() === "auto_mount") {
      return lock.acquireWithPreempt("manual_deactivate", { reason: "manual_deactivate" }).then((acq) => {
        if (!acq.acquired) {
          if (deactivateSeq === mySeq) deactivatingConnector = false;
          return { status: "aborted", reason: acq.reason };
        }
        return runDeactWithLease(acq.lease);
      });
    }
    const acq = lock?.tryAcquireSync?.("manual_deactivate") || null;
    if (lock && !acq?.acquired) {
      deactivatingConnector = false;
      return { status: "aborted", reason: acq?.reason || "locked" };
    }
    return runDeactWithLease(acq?.lease || null);
  }

  async function triggerActivateConnector(overrideName = "", options = {}) {
    if (state.activatingConnector) return { status: "busy" };
    const silent = Boolean(options?.silent);
    const lock = ctx.composerLock || null;
    let lease = null;
    if (lock) {
      const owner = silent ? "auto_mount" : "manual_mount";
      const acq = silent
        ? lock.tryAcquireSync(owner)
        : await lock.acquireWithPreempt(owner, { reason: "manual_preempt" });
      if (!acq.acquired) return { status: "aborted", reason: acq.reason || "locked_by_send" };
      lease = acq.lease;
    }
    const runScope = (fn) =>
      ctx.automationGuard ? ctx.automationGuard.runAutomated("connector_mount", fn) : fn();
    try {
      return await runScope(async () => {
        const expectedPath = typeof options?.expectedPath === "string" ? options.expectedPath : "";
        const targetName = normalizeConnectorName(overrideName) || effectiveConnectorName();
        state.activatingConnector = true;
        state.connectorPicker = null;
        if (!silent) {
          deactivateResidualPath = "";
          deactivatedBounceGuard = null;
          ctx.activationFsm?.onManualActivate?.();
        }
        ctx.renderBottom();
        ctx.renderTop();
        try {
          const res = await activateGeminiConnector({
            doc,
            pillEl: ctx.layout.getCachedFound()?.pill || findComposerPill(doc)?.pill || null,
            targetName,
            shouldAbortBeforeInsert: options?.shouldAbortBeforeInsert || null,
            shouldAbort: options?.shouldAbort || null,
            abortOnUserInput: Boolean(options?.abortOnUserInput),
            editorAdapter: ctx.editorAdapter || null,
            signal: lease?.signal || null,
            onInsertInfo: (info) => { state.activeAutoMountInsertInfo = info; },
          });
        if (ctx.isDestroyed()) return res;
        state.lastActivateDiag = {
          ts: new Date().toISOString(),
          silent,
          targetName,
          status: String(res?.status || ""),
          matchedName: String(res?.name || ""),
          ...(res?.diag || {}),
        };
        if (res.status === "aborted") {
          if (!silent) {
          deactivateResidualPath = "";
          deactivatedBounceGuard = null;
          ctx.activationFsm?.onActivateResult?.(res, { silent: false, expectedPath });
        }
          return res;
        }
        if (res.status === "activated" || res.status === "already_active") {
          const curPath = location.pathname || "/";
          if (expectedPath && curPath !== expectedPath) {
            return { status: "aborted" };
          }
          if (res.autoDetected && res.name) {
            setConnectorName(res.name);
          }
          state.connectorDraftActive = true;
          state.staleNavEditor = null;
          state.staleNavPath = "";
          state.navigatingTransitionUntil = 0;
          if (isHomeUrlPath(curPath)) {
            state.userDeactivatedHome = false;
            state.pendingHomeDeactivatedTransferAt = 0;
            state.pendingHomeActivatedAt = Date.now();
          } else if (!silent || ctx.chat.hasBridgeEvidenceForChat(curPath, doc)) {
            if (!silent) ctx.chat.unmarkChatPathDeactivated(curPath);
            markChatPathActivated(curPath);
            ctx.chat.ensureSessionTicketForCurrentPath?.({ pathname: curPath });
          }
          if (res.status === "already_active") {
            ctx.showToast(`当前输入框已挂载「${res.name}」，可直接发送`, "ok");
          } else if (res.autoDetected) {
            ctx.showToast(`已自动识别并激活「${res.name}」（已记住）`, "ok");
          } else {
            ctx.showToast(`已激活「${res.name}」，可直接提问`, "ok");
          }
        } else if (res.status === "needs_choice") {
          if (!silent) {
            state.connectorPicker = {
              candidates: res.candidates || [],
              draft: effectiveConnectorName(),
              error: "",
            };
            ctx.showToast("检测到多个自定义连接，请点选一次以记住", "info");
          }
        } else if (res.status === "no_editor") {
          if (!silent) ctx.showToast("未找到 Gemini 输入框，请先切到对话输入区域", "error");
        } else if (res.status === "menu_timeout") {
          if (!silent) ctx.showToast("未能唤起 Gemini @ 菜单，请先点一下输入框后再试", "error");
        } else if (res.status === "click_no_effect") {
          if (!silent) ctx.showToast(`选中「${res.name || targetName}」后未生效，请重试`, "error");
        } else {
          const avail =
            Array.isArray(res.availableApps) && res.availableApps.length > 0
              ? `（实际菜单项：${res.availableApps.slice(0, 6).join("、")}）`
              : "";
          if (!silent) {
            state.connectorPicker = {
              candidates: [],
              draft: effectiveConnectorName(),
              error: `菜单中未找到「${targetName}」${avail}，请确认已在 Gemini 关联本机 MCP（或前往 gemini.google.com/apps 找到「${targetName}」点 … →「立即使用」唤醒），或在下方核对连接名称。`,
            };
          }
        }
        if (!silent) {
          deactivateResidualPath = "";
          deactivatedBounceGuard = null;
          ctx.activationFsm?.onActivateResult?.(res, { silent: false, expectedPath });
        }
        return res;
      } catch (err) {
        if (!ctx.isDestroyed() && !silent) ctx.showToast(err?.message || "激活工具失败", "error");
        return { status: "error", message: err?.message || "" };
        } finally {
          state.activeAutoMountInsertInfo = null;
          if (!ctx.isDestroyed()) {
            state.activatingConnector = false;
            ctx.renderAll();
          }
        }
      });
    } finally {
      lease?.release();
    }
  }

  return {
    effectiveConnectorName,
    setConnectorName,
    isConnectorActiveNow,
    syncConnectorActiveState,
    markChatPathActivated,
    triggerDeactivateConnector,
    triggerActivateConnector,
    destroy: () => {
      unsubConnectorStorage?.();
    },
  };
}
