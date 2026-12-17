import { scanGeminiConsentCards } from "../consent_detector.js";
import { isBridgeConsentCard, isHomeUrlPath, pickAutoWebConsentButton } from "./dom_helpers.js";

export function createWebConsentController(ctx) {
  const { state, doc, topHost, bottomHost } = ctx;

  let lastConsentPath = globalThis.location?.pathname || "/";
  let consentCooldownTimer = null;
  const autoConsentVerifyTimers = new Set();
  const loggedAutoBlockedKeys = new Set();
  const loggedCooldownKeys = new Set();

  function consentCardButtonsChanged(prevList, nextList) {
    if (prevList.length !== nextList.length) return true;
    for (let i = 0; i < prevList.length; i++) {
      const a = prevList[i]?.buttons;
      const b = nextList[i]?.buttons;
      if (!a || !b) return true;
      if (
        a.onceEl !== b.onceEl ||
        a.unspecifiedEl !== b.unspecifiedEl ||
        a.persistentEl !== b.persistentEl ||
        a.denyEl !== b.denyEl
      ) {
        return true;
      }
    }
    return false;
  }

  function scanWebConsent() {
    const curPathNow = globalThis.location?.pathname || "/";
    if (curPathNow !== lastConsentPath) {
      const prevConsentPath = lastConsentPath;
      lastConsentPath = curPathNow;
      const nowNav = Date.now();
      const fromHomeSendRedirect =
        isHomeUrlPath(prevConsentPath) &&
        !isHomeUrlPath(curPathNow) &&
        ((state.pendingHomeSendAt > 0 && nowNav - state.pendingHomeSendAt < 10 * 60 * 1000) ||
          (state.recentHomeRedirectPath === curPathNow && nowNav - state.recentHomeRedirectAt < 10 * 60 * 1000));
      // 切换到其他历史会话时重置发消息时间戳，避免自动点击旧会话残留确认卡；首页发首条消息思考后正常跳转至新会话则保留
      if (!fromHomeSendRedirect && (!state.turnSendAt || nowNav - state.turnSendAt > 15000)) {
        const hadTurn = Boolean(state.turnSendAt || state.recentHomeRedirectPath);
        state.turnSendAt = 0;
        state.recentHomeRedirectPath = "";
        state.recentHomeRedirectAt = 0;
        if (hadTurn) {
          ctx.appendWebTrace?.("web_consent_nav", {
            from: prevConsentPath,
            to: curPathNow,
            fromHomeSendRedirect: false,
            keptTurnSendAt: false,
          });
        }
      } else if (fromHomeSendRedirect && state.turnSendAt) {
        ctx.appendWebTrace?.("web_consent_nav", {
          from: prevConsentPath,
          to: curPathNow,
          fromHomeSendRedirect: true,
          keptTurnSendAt: true,
        });
      }
    }
    const cards = scanGeminiConsentCards(doc, topHost).filter((c) => !bottomHost?.contains?.(c.cardEl));

    // 仅处理属于当前已配置 Bridge 连接的网页确认卡；其他云端应用（如日历、邮件）保留原生网页确认，绝不自动放行或隐藏
    const allowedConsentSources = [ctx.effectiveConnectorName?.() || ""];
    const now = Date.now();
    const COOLDOWN_MS = 500;
    const hasTurn = Boolean(state.turnSendAt);
    const inWin = Boolean(state.turnSendAt && now - state.turnSendAt < 30 * 60 * 1000);
    const canAutoApprove =
      Boolean(state.skipWebConsent) &&
      !state.dashboard?.paused &&
      hasTurn &&
      inWin;
    const autoBlockReason = !state.skipWebConsent
      ? "skip_off"
      : state.dashboard?.paused
        ? "paused"
        : !hasTurn
          ? "no_turn"
          : !inWin
            ? "turn_expired"
            : "";

    const remaining = [];
    const prevCards = state.detectedConsentCards;
    const prevSig = prevCards.map((c) => c.fingerprint).join("|");
    const prevCount = prevCards.length;
    let minCooldownWaitMs = null;
    for (const card of cards) {
      if (!isBridgeConsentCard(card, allowedConsentSources)) continue;
      const hostEl = card.hideEl || card.cardEl;
      if (state.handledCardEls.has(card.cardEl) || (hostEl && state.handledCardEls.has(hostEl))) continue;
      const lastHandledAt = state.handledFingerprints.get(card.fingerprint) ?? 0;
      const elapsedSinceHandled = now - lastHandledAt;
      const recentlyHandled = elapsedSinceHandled < COOLDOWN_MS;
      const fpShort = String(card.fingerprint || "").slice(0, 12);
      if (canAutoApprove && !recentlyHandled) {
        const targetBtn = pickAutoWebConsentButton(card.buttons);
        if (targetBtn) {
          state.handledCardEls.add(card.cardEl);
          if (hostEl) state.handledCardEls.add(hostEl);
          state.handledFingerprints.set(card.fingerprint, now);
          const preserveFocus = Boolean(ctx.isUserTypingInComposer?.(900));
          ctx.appendWebTrace?.("web_consent_action", {
            action: "auto_click",
            fp: fpShort,
            skip: Boolean(state.skipWebConsent),
            paused: Boolean(state.dashboard?.paused),
            hasTurn,
            inWin,
            preserveFocus,
          });
          ctx.ui.safeClickHiddenCardButton(card, targetBtn, { preserveFocus });
          const verifyTimer = setTimeout(() => {
            autoConsentVerifyTimers.delete(verifyTimer);
            if (ctx.isDestroyed?.()) return;
            if (
              ctx.ui.isButtonStillActionable?.(targetBtn) &&
              (!hostEl || !state.revealedCardEls.has(hostEl))
            ) {
              if (hostEl && hostEl.isConnected) {
                state.revealedCardEls.add(hostEl);
              }
              state.handledCardEls.delete(card.cardEl);
              if (hostEl) state.handledCardEls.delete(hostEl);
              state.handledFingerprints.delete(card.fingerprint);
              ctx.appendWebTrace?.("web_consent_action", {
                action: "fallback_reveal",
                fp: fpShort,
                verified: "unconsumed",
              });
              scanWebConsent();
              if (hostEl && hostEl.isConnected) {
                hostEl.scrollIntoView?.({ behavior: "smooth", block: "center" });
                ctx.showToast?.("网页工具首次授权需在下方原生卡片手动点一次「始终允许」", "info");
              }
            }
          }, 1200);
          autoConsentVerifyTimers.add(verifyTimer);
          continue;
        }
      } else if (canAutoApprove && recentlyHandled) {
        const waitMs = Math.max(30, COOLDOWN_MS - elapsedSinceHandled + 25);
        minCooldownWaitMs = minCooldownWaitMs === null ? waitMs : Math.min(minCooldownWaitMs, waitMs);
        const cooldownKey = `${card.fingerprint}|${lastHandledAt}`;
        if (!loggedCooldownKeys.has(cooldownKey)) {
          if (loggedCooldownKeys.size >= 200) loggedCooldownKeys.clear();
          loggedCooldownKeys.add(cooldownKey);
          ctx.appendWebTrace?.("web_consent_action", {
            action: "cooldown_rescan",
            fp: fpShort,
            skip: Boolean(state.skipWebConsent),
            paused: Boolean(state.dashboard?.paused),
            hasTurn,
            inWin,
          });
        }
      } else if (!canAutoApprove) {
        const blockKey = `${card.fingerprint}|${autoBlockReason}`;
        if (!loggedAutoBlockedKeys.has(blockKey)) {
          if (loggedAutoBlockedKeys.size >= 200) loggedAutoBlockedKeys.clear();
          loggedAutoBlockedKeys.add(blockKey);
          ctx.appendWebTrace?.("web_consent_action", {
            action: "auto_blocked",
            fp: fpShort,
            skip: Boolean(state.skipWebConsent),
            paused: Boolean(state.dashboard?.paused),
            hasTurn,
            inWin,
          });
        }
      }
      remaining.push(card);
    }
    if (minCooldownWaitMs !== null) {
      clearTimeout(consentCooldownTimer);
      consentCooldownTimer = setTimeout(() => {
        consentCooldownTimer = null;
        if (!ctx.isDestroyed?.()) scanWebConsent();
      }, minCooldownWaitMs);
    }
    const nextSig = remaining.map((c) => c.fingerprint).join("|");
    const buttonsChanged = consentCardButtonsChanged(prevCards, remaining);
    state.detectedConsentCards = remaining;
    ctx.ui.syncHijackedCards(remaining);
    if (remaining.length > prevCount) state.webCardMinimized = false;
    if (nextSig !== prevSig || buttonsChanged) {
      ctx.renderTop?.();
      ctx.renderBottom?.();
    }
  }

  function getConsentDiag(now = Date.now()) {
    const curPathSnap = globalThis.location?.pathname || "/";
    return {
      skipWebConsent: Boolean(state.skipWebConsent),
      paused: Boolean(state.dashboard?.paused),
      turnSendAgeMs: state.turnSendAt ? Math.max(0, now - state.turnSendAt) : null,
      pendingHomeSendAgeMs: state.pendingHomeSendAt ? Math.max(0, now - state.pendingHomeSendAt) : null,
      recentHomeRedirectMatched: Boolean(
        state.recentHomeRedirectPath &&
          state.recentHomeRedirectPath === curPathSnap &&
          now - state.recentHomeRedirectAt < 10 * 60 * 1000
      ),
      detectedConsentCount: state.detectedConsentCards.length,
      hijackedDomCount: doc.querySelectorAll?.("[data-gb-hijacked]")?.length ?? 0,
    };
  }

  function destroy() {
    clearTimeout(consentCooldownTimer);
    consentCooldownTimer = null;
    for (const tid of autoConsentVerifyTimers) clearTimeout(tid);
    autoConsentVerifyTimers.clear();
  }

  return {
    consentCardButtonsChanged,
    scanWebConsent,
    getConsentDiag,
    destroy,
  };
}
