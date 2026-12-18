import { el } from "../../renderers.js";
import { svgIcon } from "../styles.js";

export function createWebConsentUiPanel(ctx) {
  const { doc, state } = ctx;
  const pendingTimers = new Set();

  function trackTimer(fn, ms) {
    const id = setTimeout(() => {
      pendingTimers.delete(id);
      if (ctx.isDestroyed?.()) return;
      fn();
    }, ms);
    pendingTimers.add(id);
    return id;
  }

  function syncHijackedCards(cards) {
    const shouldHide = new Set();
    for (const c of cards) {
      const hostEl = c.hideEl || c.cardEl;
      if (hostEl && hostEl.isConnected && !state.revealedCardEls.has(hostEl)) {
        shouldHide.add(hostEl);
      }
    }
    for (const elNode of doc.querySelectorAll('[data-gb-hijacked="1"]')) {
      if (!shouldHide.has(elNode)) {
        elNode.removeAttribute("data-gb-hijacked");
      }
    }
    for (const hostEl of shouldHide) {
      if (hostEl.getAttribute("data-gb-hijacked") !== "1" && hostEl.getAttribute("data-gb-hijacked") !== "clicking") {
        hostEl.setAttribute("data-gb-hijacked", "1");
      }
    }
  }

  function resolveWebConsentTargetBtn(card, kind) {
    if (!card?.buttons) return null;
    if (kind === "once") return card.buttons.onceEl || card.buttons.unspecifiedEl || null;
    if (kind === "persistent") return card.buttons.persistentEl || null;
    return card.buttons.denyEl || null;
  }

  function isButtonStillActionable(btn) {
    return Boolean(btn && btn.isConnected && !btn.disabled && btn.getAttribute("aria-disabled") !== "true");
  }

  function dispatchRealisticButtonClick(targetBtn, options = {}) {
    if (!targetBtn) return;
    const preserveFocus = Boolean(options?.preserveFocus);
    let cx = 1;
    let cy = 1;
    try {
      const rect = targetBtn.getBoundingClientRect?.();
      if (rect && rect.width > 0 && rect.height > 0) {
        cx = Math.round(rect.left + rect.width / 2);
        cy = Math.round(rect.top + rect.height / 2);
      }
    } catch {}
    if (!preserveFocus && typeof targetBtn.focus === "function") {
      try {
        targetBtn.focus({ preventScroll: true });
      } catch {}
    }
    const common = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: typeof window !== "undefined" ? window : undefined,
      clientX: cx,
      clientY: cy,
    };
    if (typeof PointerEvent === "function" && typeof targetBtn.dispatchEvent === "function") {
      targetBtn.dispatchEvent(
        new PointerEvent("pointerover", { ...common, pointerId: 1, pointerType: "mouse", isPrimary: true })
      );
      targetBtn.dispatchEvent(
        new PointerEvent("pointerdown", { ...common, pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, buttons: 1 })
      );
    }
    if (typeof MouseEvent === "function" && typeof targetBtn.dispatchEvent === "function") {
      targetBtn.dispatchEvent(new MouseEvent("mouseover", common));
      targetBtn.dispatchEvent(new MouseEvent("mousedown", { ...common, button: 0, buttons: 1 }));
    }
    if (typeof PointerEvent === "function" && typeof targetBtn.dispatchEvent === "function") {
      targetBtn.dispatchEvent(
        new PointerEvent("pointerup", { ...common, pointerId: 1, pointerType: "mouse", isPrimary: true, button: 0, buttons: 0 })
      );
    }
    if (typeof MouseEvent === "function" && typeof targetBtn.dispatchEvent === "function") {
      targetBtn.dispatchEvent(new MouseEvent("mouseup", { ...common, button: 0, buttons: 0 }));
    }
    targetBtn.click();
  }

  function safeClickHiddenCardButton(card, targetBtn, options = {}) {
    const hostEl = card.hideEl || card.cardEl;
    const wasHidden = Boolean(hostEl && hostEl.getAttribute("data-gb-hijacked") === "1");
    if (hostEl) {
      hostEl.setAttribute("data-gb-hijacked", "clicking");
      // 解除 display:none 后先触发同步布局，确保视口内盒模型就绪再派发点击
      void hostEl.offsetHeight;
    }
    dispatchRealisticButtonClick(targetBtn, options);
    if (wasHidden && hostEl && typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (ctx.isDestroyed?.()) return;
        requestAnimationFrame(() => {
          if (ctx.isDestroyed?.()) return;
          if (hostEl.getAttribute("data-gb-hijacked") === "clicking" && isButtonStillActionable(targetBtn)) {
            dispatchRealisticButtonClick(targetBtn, options);
          }
        });
      });
    }
    if (hostEl) {
      trackTimer(() => {
        if (hostEl.getAttribute("data-gb-hijacked") === "clicking") {
          hostEl.removeAttribute("data-gb-hijacked");
          if (wasHidden) ctx.scanWebConsent();
        }
      }, 900);
    }
  }

  function actOnWebConsentCard(card, kind) {
    if (!card) return;
    let activeCard = card;
    let targetBtn = resolveWebConsentTargetBtn(activeCard, kind);
    if (!isButtonStillActionable(targetBtn)) {
      ctx.scanWebConsent();
      const freshList = state.detectedConsentCards || [];
      const matched =
        freshList.find((c) => c.fingerprint === card.fingerprint) ||
        (freshList.length === 1 ? freshList[0] : null);
      const freshBtn = resolveWebConsentTargetBtn(matched, kind);
      const reboundOk = Boolean(matched && isButtonStillActionable(freshBtn));
      ctx.appendWebTrace?.("web_consent_action", {
        action: "stale_rebind",
        fp: String(matched?.fingerprint || card.fingerprint || "").slice(0, 12),
        kind: String(kind || ""),
        verified: reboundOk ? "ok" : "unconsumed",
      });
      if (!reboundOk) {
        ctx.renderTop();
        ctx.renderBottom();
        return;
      }
      activeCard = matched;
      targetBtn = freshBtn;
    }
    const hostEl = activeCard.hideEl || activeCard.cardEl;
    state.handledCardEls.add(activeCard.cardEl);
    if (hostEl) state.handledCardEls.add(hostEl);
    state.handledFingerprints.set(activeCard.fingerprint, Date.now());
    if (kind === "once" || kind === "persistent") {
      ctx.recordWebConsentTurn?.(globalThis.location?.pathname || "/", Date.now());
    }
    state.detectedConsentCards = state.detectedConsentCards.filter(
      (c) => c.cardEl !== activeCard.cardEl && (c.hideEl || c.cardEl) !== hostEl
    );
    ctx.appendWebTrace?.("web_consent_action", {
      action: "manual_click",
      fp: String(activeCard.fingerprint || "").slice(0, 12),
      kind: String(kind || ""),
    });
    safeClickHiddenCardButton(activeCard, targetBtn);
    syncHijackedCards(state.detectedConsentCards);
    ctx.renderTop();
    ctx.renderBottom();
    // 网页卡放行后，后端可能会在 0.5~1.3 秒内生成需要本机确认的二次审批卡，主动快刷衔接；
    // 若 1200ms 后原按钮仍未消失也未变灰禁用，自动展开原卡并解除接管锁定，避免用户反复点替代卡无反应
    trackTimer(() => {
      if (isButtonStillActionable(targetBtn) && (!hostEl || !state.revealedCardEls.has(hostEl))) {
        if (hostEl && hostEl.isConnected) {
          state.revealedCardEls.add(hostEl);
        }
        state.handledCardEls.delete(activeCard.cardEl);
        if (hostEl) state.handledCardEls.delete(hostEl);
        state.handledFingerprints.delete(activeCard.fingerprint);
        ctx.appendWebTrace?.("web_consent_action", {
          action: "fallback_reveal",
          fp: String(activeCard.fingerprint || "").slice(0, 12),
          kind: String(kind || ""),
          verified: "unconsumed",
        });
        ctx.scanWebConsent();
        if (hostEl && hostEl.isConnected) {
          hostEl.scrollIntoView?.({ behavior: "smooth", block: "center" });
          ctx.showToast?.("网页组件未响应代点，已为你展开下方原卡，请直接在原卡点击确认", "info");
        }
      }
    }, 1200);
    if (kind === "once" || kind === "persistent") {
      trackTimer(() => ctx.refreshAll(false, true), 450);
      trackTimer(() => ctx.refreshAll(false, true), 1300);
    }
  }

  function renderWebConsentCard() {
    const queue = state.detectedConsentCards;
    if (queue.length === 0 || state.webCardMinimized) {
      state.lastAnimatedWebFp = null;
      return null;
    }
    if (state.webConsentIndex >= queue.length) state.webConsentIndex = 0;
    const cardData = queue[state.webConsentIndex];
    const highRisk = Boolean(cardData.risky);
    const shouldAnimateEnter = state.lastAnimatedWebFp !== cardData.fingerprint;
    state.lastAnimatedWebFp = cardData.fingerprint;

    const durMs = 5600;
    const delayStr = `-${((performance.now() % durMs) / 1000).toFixed(3)}s`;
    const haloOrbit = el("div", { class: "gb-approval-orbit" });
    haloOrbit.style.animationDelay = delayStr;
    const ringOrbit = el("div", { class: "gb-approval-orbit" });
    ringOrbit.style.animationDelay = delayStr;

    const inner = el("div", { class: "gb-approval-body" });
    const card = el(
      "section",
      {
        class: "gb-approval",
        "data-risk": highRisk ? "high" : "normal",
        "data-status": "pending",
        "data-animate": String(shouldAnimateEnter),
        role: "region",
        "aria-label": `网页确认：${cardData.title}`,
      },
      [
        el("div", { class: "gb-approval-halo", "aria-hidden": "true" }, [haloOrbit]),
        el("div", { class: "gb-approval-ring", "aria-hidden": "true" }, [ringOrbit]),
        inner,
      ]
    );

    const headRight = el("div", { class: "gb-apr-right" }, [
      el("span", { class: "gb-chip", "data-tone": highRisk ? "danger" : "warn", text: "网页确认" }),
    ]);

    if (queue.length > 1) {
      const prevBtn = el("button", { type: "button", class: "gb-mini-btn", title: "上一条", "aria-label": "上一条" }, [
        svgIcon("chevLeft", 13),
      ]);
      prevBtn.addEventListener("click", () => {
        state.webConsentIndex = (state.webConsentIndex - 1 + queue.length) % queue.length;
        ctx.renderTop();
      });
      const nextBtn = el("button", { type: "button", class: "gb-mini-btn", title: "下一条", "aria-label": "下一条" }, [
        svgIcon("chevRight", 13),
      ]);
      nextBtn.addEventListener("click", () => {
        state.webConsentIndex = (state.webConsentIndex + 1) % queue.length;
        ctx.renderTop();
      });
      headRight.append(
        el("div", { class: "gb-pager" }, [
          prevBtn,
          el("span", { class: "gb-pager-num", text: `${state.webConsentIndex + 1}/${queue.length}` }),
          nextBtn,
        ])
      );
    }

    const collapseBtn = el("button", { type: "button", class: "gb-mini-btn", title: "收起", "aria-label": "收起" }, [
      svgIcon("minus", 14),
    ]);
    collapseBtn.addEventListener("click", () => {
      state.webCardMinimized = true;
      ctx.renderTop();
      ctx.renderBottom();
    });
    headRight.append(collapseBtn);

    inner.append(
      el("div", { class: "gb-apr-head" }, [
        el("div", { class: "gb-apr-title-wrap" }, [
          el("span", { class: "gb-icon-badge", "data-tone": highRisk ? "danger" : "cobalt" }, [
            svgIcon(highRisk ? "alert" : "cloud", 13),
          ]),
          el("h3", { class: "gb-apr-title", text: cardData.title }),
        ]),
        headRight,
      ])
    );

    const cmdBox = el("div", { class: "gb-cmd-box" });
    if (cardData.source) {
      cmdBox.append(el("div", { class: "gb-cmd-path", text: cardData.source }));
    }
    cmdBox.append(
      el("p", {
        class: "gb-cmd-impact",
        text: cardData.detailText || "放行后由本机服务按规则执行或发起二次审批。",
      })
    );
    inner.append(cmdBox);

    const hostEl = cardData.hideEl || cardData.cardEl;
    const isRevealed = Boolean(hostEl && state.revealedCardEls.has(hostEl));
    const leftFoot = el("div", { class: "gb-apr-left" });
    const locateBtn = el("button", {
      type: "button",
      class: "gb-link-btn",
      text: isRevealed ? "隐藏原卡" : "显示原卡",
    });
    locateBtn.addEventListener("click", () => {
      if (!hostEl) return;
      if (state.revealedCardEls.has(hostEl)) {
        state.revealedCardEls.delete(hostEl);
        syncHijackedCards(state.detectedConsentCards);
      } else {
        state.revealedCardEls.add(hostEl);
        syncHijackedCards(state.detectedConsentCards);
        hostEl.scrollIntoView?.({ behavior: "smooth", block: "center" });
      }
      ctx.renderTop();
    });
    leftFoot.append(locateBtn);

    const actions = el("div", { class: "gb-apr-actions" });
    if (cardData.buttons.onceEl || cardData.buttons.unspecifiedEl) {
      const onceBtn = el("button", {
        type: "button",
        class: "gb-btn-primary",
        text: cardData.buttons.onceEl ? "允许一次" : "允许",
      });
      onceBtn.addEventListener("click", () => actOnWebConsentCard(cardData, "once"));
      actions.append(onceBtn);
    }
    if (cardData.buttons.persistentEl) {
      const persistBtn = el("button", {
        type: "button",
        class: "gb-btn-tonal",
        text: "始终允许",
      });
      persistBtn.addEventListener("click", () => actOnWebConsentCard(cardData, "persistent"));
      actions.append(persistBtn);
    }
    if (cardData.buttons.denyEl) {
      const denyBtn = el("button", {
        type: "button",
        class: "gb-btn-danger",
        text: "拒绝",
      });
      denyBtn.addEventListener("click", () => actOnWebConsentCard(cardData, "deny"));
      actions.append(denyBtn);
    }

    inner.append(el("div", { class: "gb-apr-foot" }, [leftFoot, actions]));
    return card;
  }

  return {
    syncHijackedCards,
    isButtonStillActionable,
    safeClickHiddenCardButton,
    actOnWebConsentCard,
    renderWebConsentCard,
    destroy: () => {
      for (const id of pendingTimers) clearTimeout(id);
      pendingTimers.clear();
    },
  };
}
