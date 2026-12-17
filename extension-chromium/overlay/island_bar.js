import { describePolicySummary, el } from "../renderers.js";
import { SESSION_MODE_OPTIONS, svgIcon } from "./styles.js";

export function createIslandBarController(ctx) {
  const { transport, topRoot, bottomRoot, state } = ctx;

  let lastRenderedDrawerTab = null;
  let glowFadeTimer = null;
  let islandHoverTimer = null;
  let islandHovered = false;

  function clearHoverTimer() {
    clearTimeout(islandHoverTimer);
    islandHoverTimer = null;
  }

  function applyIslandCompactInPlace(compact) {
    compact = false;
    const curBar = bottomRoot.querySelector(".gb-bar");
    const extraEl = curBar?.querySelector(".gb-island-extra");
    if (!curBar || !extraEl || curBar.getAttribute("data-island") !== "true") return false;
    curBar.setAttribute("data-island-compact", String(compact));
    curBar.setAttribute("aria-expanded", String(!compact));
    curBar.setAttribute("aria-label", compact ? "展开 Gemini Bridge 控制台" : "Gemini Bridge 控制台");
    if (compact) {
      curBar.setAttribute("role", "button");
      curBar.setAttribute("tabindex", "0");
    } else {
      curBar.removeAttribute("role");
      curBar.removeAttribute("tabindex");
    }
    extraEl.setAttribute("aria-hidden", String(compact));
    return true;
  }

  function setIslandExpanded() {
    const val = true;
    if (state.islandExpanded === val) return;
    state.islandExpanded = val;
    const islandMode = !ctx.layout.getCachedFound()?.explicit && ctx.layout.getLastIsHomeMode();
    if (islandMode && !ctx.layout.getShuttleState().active && !ctx.layout.hasUrgentIslandActivityNow()) {
      if (applyIslandCompactInPlace(!val)) {
        ctx.layout.syncAnchors(false);
        return;
      }
    }
    renderBottom();
  }

  const onIslandMouseEnter = () => {
    islandHovered = true;
    if (ctx.isDestroyed() || !ctx.layout.getLastIsHomeMode() || ctx.layout.getCachedFound()?.explicit || ctx.layout.getShuttleState().active) {
      return;
    }
    clearTimeout(islandHoverTimer);
    islandHoverTimer = setTimeout(() => {
      if (!ctx.isDestroyed() && ctx.layout.getLastIsHomeMode() && !state.islandExpanded) setIslandExpanded(true);
    }, 80);
  };

  const onIslandMouseLeave = () => {
    islandHovered = false;
    clearTimeout(islandHoverTimer);
    if (ctx.isDestroyed() || !state.islandExpanded) return;
    islandHoverTimer = setTimeout(() => {
      if (!ctx.isDestroyed() && !islandHovered && state.islandExpanded) setIslandExpanded(false);
    }, 340);
  };

  bottomRoot.addEventListener("mouseenter", onIslandMouseEnter);
  bottomRoot.addEventListener("mouseleave", onIslandMouseLeave);

  function renderTop() {
    const prevDrawerBody = topRoot.querySelector(".gb-drawer-body");
    const prevScrollTop =
      prevDrawerBody && lastRenderedDrawerTab && lastRenderedDrawerTab === state.drawerTab ? prevDrawerBody.scrollTop : 0;
    const stack = el("div", { class: "gb-stack" });
    if (state.toast) {
      stack.append(el("div", { class: "gb-toast", "data-tone": state.toast.tone, text: state.toast.text }));
    } else {
      const recentAlert = ctx.ui.formatRecentAlert(state.activities?.[0]);
      if (recentAlert) {
        const alertBtn = el("button", {
          type: "button",
          class: "gb-toast gb-alert-pill",
          "data-tone": "error",
          text: `${recentAlert.text} · 点击查看`,
        });
        alertBtn.addEventListener("click", () => ctx.openOrToggleDrawer(recentAlert.drawer, false));
        stack.append(alertBtn);
      }
    }
    for (const badgeNode of ctx.featureRegistry?.renderSlot?.("top-badge") || []) {
      if (badgeNode) stack.append(badgeNode);
    }
    for (const node of [
      ctx.ui.renderConnectorPickerCard(),
      ctx.ui.renderProjectMismatchCard(),
      ctx.ui.renderQuickProjectMenu(),
      ctx.ui.renderDrawer(),
    ]) {
      if (node) stack.append(node);
    }
    const approvalNode = ctx.ui.renderApprovalCard();
    if (approvalNode) stack.append(approvalNode);
    else {
      const webNode = ctx.ui.renderWebConsentCard();
      if (webNode) stack.append(webNode);
    }
    topRoot.replaceChildren(stack);
    const nextDrawerBody = topRoot.querySelector(".gb-drawer-body");
    lastRenderedDrawerTab = nextDrawerBody ? state.drawerTab : null;
    if (nextDrawerBody && prevScrollTop > 0) nextDrawerBody.scrollTop = prevScrollTop;
    ctx.layout.syncChatBottomClearance();
  }

  function buildMidExtras(dash, svcState, needsPair, active, mcpSignal) {
    const midExtras = [];
    const isBridgePaused = Boolean(dash?.paused);
    if (svcState === "ready" && isBridgePaused && typeof transport.setBridgePaused === "function") {
      const resumeBtn = el("button", {
        type: "button",
        class: "gb-bar-btn",
        "data-tone": "warn",
        disabled: state.togglingPause,
        title: "本机工具调用已暂停，所有云端工具请求都会被拦截；点击恢复",
        text: state.togglingPause ? "恢复中…" : "已暂停 · 恢复",
      });
      resumeBtn.addEventListener("click", () => ctx.toggleBridgePaused(false));
      midExtras.push(resumeBtn);
    } else if (mcpSignal.active && mcpSignal.label) {
      const tipLabel = mcpSignal.fullLabel || mcpSignal.label;
      midExtras.push(
        el(
          "span",
          {
            class: "gb-bar-live",
            "data-risk": mcpSignal.background ? "high" : mcpSignal.risk,
            title: mcpSignal.background ? `${tipLabel}（当前页已停止，检测到后台旧任务或其他会话仍在调用本机工具）` : tipLabel,
          },
          [el("span", { class: "gb-bar-live-dot", "aria-hidden": "true" }), el("span", { class: "gb-bar-live-text", text: mcpSignal.label })]
        )
      );
      if (mcpSignal.stopCallId && typeof transport.stopCall === "function") {
        const stopping = state.stoppingCallIds.has(mcpSignal.stopCallId);
        const stopBtn = el(
          "button",
          {
            type: "button",
            class: "gb-stop-pill",
            disabled: stopping,
            "data-call-id": mcpSignal.stopCallId,
            title: "直接在本机停止当前正在执行的命令",
            "aria-label": "停止当前本机命令",
          },
          [el("span", { class: "gb-stop-sq", "aria-hidden": "true" }), el("span", { text: stopping ? "停止中…" : "停止" })]
        );
        stopBtn.addEventListener("click", () => ctx.submitStopCall(mcpSignal.stopCallId));
        midExtras.push(stopBtn);
      }
      if (svcState === "ready" && typeof transport.setBridgePaused === "function") {
        const pauseBtn = el("button", {
          type: "button",
          class: "gb-bar-btn",
          "data-tone": mcpSignal.background ? "warn" : "cobalt",
          disabled: state.togglingPause,
          title: "暂停本机所有工具调用，立刻掐断后台残留任务",
          text: state.togglingPause ? "暂停中…" : "暂停",
        });
        pauseBtn.addEventListener("click", () => ctx.toggleBridgePaused(true));
        midExtras.push(pauseBtn);
      }
    }

    if (svcState === "error" || svcState === "offline" || needsPair) {
      const guideBtn = el(
        "button",
        { type: "button", class: "gb-bar-btn", "data-tone": "cobalt", "data-active": String(state.drawerTab === "setup") },
        [svgIcon("terminal", 12), el("span", { text: needsPair ? "配对 Gemini" : "连接本机" })]
      );
      guideBtn.addEventListener("click", () => ctx.openOrToggleDrawer("setup"));
      midExtras.push(el("span", { class: "gb-bar-sep", "aria-hidden": "true" }), guideBtn);
    }

    if (active.length > 0) {
      const pendingBtn = el("button", { type: "button", class: "gb-bar-btn", "data-tone": "cobalt", text: `${active.length} 待确认` });
      pendingBtn.addEventListener("click", () => {
        state.cardMinimized = !state.cardMinimized;
        ctx.renderAll();
      });
      midExtras.push(pendingBtn);
    }

    if (state.detectedConsentCards.length > 0) {
      const count = state.detectedConsentCards.length;
      const consentChip = el("button", {
        type: "button",
        class: "gb-bar-btn",
        "data-tone": "warn",
        text: count > 1 ? `网页确认 ${count}` : "网页确认",
      });
      consentChip.addEventListener("click", () => {
        if (state.drawerTab) {
          state.drawerTab = null;
          state.webCardMinimized = false;
        } else {
          state.webCardMinimized = !state.webCardMinimized;
        }
        renderTop();
        renderBottom();
      });
      midExtras.push(consentChip);
    }
    return midExtras;
  }

  function buildRightBar(dash, svcState, needsPair) {
    const right = el("div", { class: "gb-bar-right" });
    if (svcState === "ready" && !needsPair) {
      const isActivated = ctx.isConnectorActiveNow();
      const targetConnName = ctx.effectiveConnectorName();
      const activateBtn = el(
        "button",
        {
          type: "button",
          class: "gb-bar-btn",
          "data-action": "activate-connector",
          "data-tone": isActivated ? "ok" : "cobalt",
          "data-activated": String(isActivated),
          disabled: state.activatingConnector,
          title: isActivated ? `「${targetConnName}」已激活（点击取消激活并移除输入框工具芯片）` : `把「${targetConnName}」挂载到当前 Gemini 输入框`,
          "aria-label": isActivated ? `取消激活：${targetConnName}` : `激活工具：${targetConnName}`,
        },
        [svgIcon(isActivated ? "check" : "plug", 13), el("span", { text: state.activatingConnector ? "激活中…" : isActivated ? "已激活" : "激活" })]
      );
      activateBtn.addEventListener("click", () => (ctx.isConnectorActiveNow() ? ctx.triggerDeactivateConnector() : ctx.triggerActivateConnector()));
      right.append(activateBtn);

      const recordsBtn = el(
        "button",
        {
          type: "button",
          class: "gb-bar-btn",
          "data-action": "open-records",
          "data-active": String(state.drawerTab === "records"),
          title: "查看本机工具调用记录",
          "aria-label": "记录",
        },
        [svgIcon("clock", 13), el("span", { class: "gb-bar-btn-label", text: "记录" })]
      );
      recordsBtn.addEventListener("click", () => ctx.openOrToggleDrawer("records"));
      right.append(recordsBtn);

      if (dash?.capabilities?.ownerNotes) {
        const queuedCount = (dash.ownerNotes ?? []).filter((n) => n?.status === "queued").length;
        const notesBtnChildren = [svgIcon("message", 13), el("span", { class: "gb-bar-btn-label", text: "插话" })];
        if (queuedCount > 0) notesBtnChildren.push(el("span", { class: "gb-bar-count", text: String(queuedCount) }));
        const notesBtn = el(
          "button",
          {
            type: "button",
            class: "gb-bar-btn",
            "data-action": "open-notes",
            "data-active": String(state.drawerTab === "notes"),
            title: "向当前执行中的任务发送中途补充或转向指令",
            "aria-label": "插话",
          },
          notesBtnChildren
        );
        notesBtn.addEventListener("click", () => ctx.openOrToggleDrawer("notes"));
        right.append(notesBtn);
      }

      const normSessionPath = ctx.chat.getNormalizedSessionPath?.(location.pathname || "/") || "";
      if (dash?.capabilities?.sessionModes && normSessionPath) {
        const sessMode = ctx.chat.getSessionModeForPath?.(normSessionPath) || "inherit";
        const modeMeta = SESSION_MODE_OPTIONS.find((o) => o.value === sessMode);
        if (sessMode !== "inherit" && modeMeta?.badge) {
          const modeTone = sessMode === "disabled" ? "danger" : sessMode === "ask" ? "warn" : "cobalt";
          const sessBadge = el("button", {
            type: "button",
            class: "gb-bar-btn",
            "data-role": "session-mode-badge",
            "data-tone": modeTone,
            title: `当前会话已设为「${modeMeta.label}」（点击调整）`,
            text: modeMeta.badge,
          });
          sessBadge.addEventListener("click", () => ctx.openOrToggleDrawer("settings", false));
          right.append(sessBadge);
        }
      }

      if (state.selectedProjectId && dash) {
        const proj = dash.projects.find((p) => p.id === state.selectedProjectId);
        const projDisplay = ctx.chat.getProjectDisplayName(proj) || state.selectedProjectId;
        const projColorIdx = ctx.chat.getProjectColorIndex?.(proj?.id || state.selectedProjectId, dash.projects) ?? 0;
        const summary = describePolicySummary(state.policyBaseline || state.policyDraft, proj, dash.plugins ?? []);
        const quickBtn = el(
          "button",
          {
            type: "button",
            class: "gb-bar-btn",
            "data-role": "project",
            "data-proj-color": String(projColorIdx),
            "data-active": String(state.quickProjMenuOpen || state.drawerTab === "settings"),
            "data-tone": summary.mode === "auto" || summary.elevated ? "auto" : null,
            title: summary.detail ? `当前项目：${projDisplay} · ${summary.detail}` : `切换项目或打开设置（当前项目：${projDisplay}）`,
          },
          [
            el("span", { class: "gb-proj-dot", "data-proj-color": String(projColorIdx), "aria-hidden": "true" }),
            el("span", { class: "gb-bar-btn-text-cap", text: projDisplay }),
            el("span", { class: "gb-bar-caret", "aria-hidden": "true", text: "▾" }),
          ]
        );
        quickBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          state.drawerTab = null;
          state.quickProjMenuOpen = !state.quickProjMenuOpen;
          state.usageMenuOpen = false;
          ctx.renderAll();
        });
        right.append(quickBtn);
      } else if (dash && dash.projects.length === 0 && ctx.ui.canAddWorkspace(dash)) {
        const addFirstBtn = el(
          "button",
          { type: "button", class: "gb-bar-btn", "data-active": String(state.drawerTab === "settings"), title: "打开设置添加第一个工作区" },
          [svgIcon("sliders", 13), el("span", { class: "gb-bar-btn-text-cap", text: "＋ 添加工作区" })]
        );
        addFirstBtn.addEventListener("click", () => ctx.openOrToggleDrawer("settings", false));
        right.append(addFirstBtn);
      }
    }

    for (const slotNode of ctx.featureRegistry?.renderSlot?.("bottom-before-usage") || []) {
      if (slotNode) right.append(slotNode);
    }

    const usagePctText = state.usageData?.current ? `用量 ${state.usageData.current.pct}%` : "用量";
    const usageBtn = el(
      "button",
      {
        type: "button",
        class: "gb-bar-btn",
        "data-role": "usage",
        "data-active": String(state.usageMenuOpen),
        title: "点击手动刷新并查看当前 Gemini 用量限额",
      },
      [el("span", { text: state.usageLoading ? "用量…" : usagePctText })]
    );
    usageBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (state.drawerTab) state.drawerTab = null;
      state.quickProjMenuOpen = false;
      state.usageMenuOpen = !state.usageMenuOpen;
      if (state.usageMenuOpen) {
        ctx.featureRegistry?.emit?.("onUsagePopoverOpen", { source: "usage_btn" });
      }
      if (state.usageMenuOpen && !state.usageData) ctx.usage.refreshUsageQuota();
      else ctx.renderAll();
    });
    right.append(usageBtn);
    return right;
  }

  function wrapGlowShell(barNode, mcpSignal, hasPoppedCard) {
    let glowPhase = "off";
    let glowMode = "idle";
    let glowRisk = "normal";
    let glowFadeDelay = "0s";
    const nowPerf = performance.now();

    if (mcpSignal.active) {
      if (!state.glowActiveSince) state.glowActiveSince = nowPerf;
      if (state.glowFade) {
        state.glowFade = null;
        clearTimeout(glowFadeTimer);
        glowFadeTimer = null;
      }
      state.lastGlowMeta = { mode: mcpSignal.mode, risk: mcpSignal.risk };
      glowPhase = "on";
      glowMode = mcpSignal.mode;
      glowRisk = mcpSignal.risk;
      glowFadeDelay = `-${(Math.min(340, Math.max(0, nowPerf - state.glowActiveSince)) / 1000).toFixed(3)}s`;
    } else {
      if (state.glowActiveSince && state.lastGlowMeta) {
        state.glowActiveSince = 0;
        state.glowFade = { mode: state.lastGlowMeta.mode, risk: state.lastGlowMeta.risk, startedAt: nowPerf };
        clearTimeout(glowFadeTimer);
        glowFadeTimer = setTimeout(() => {
          state.glowFade = null;
          state.lastGlowMeta = null;
          glowFadeTimer = null;
          renderBottom();
        }, 1140);
      }
      if (state.glowFade) {
        const fadeElapsed = Math.max(0, nowPerf - state.glowFade.startedAt);
        if (fadeElapsed < 1120) {
          glowPhase = "fading";
          glowMode = state.glowFade.mode;
          glowRisk = state.glowFade.risk;
          glowFadeDelay = `-${(fadeElapsed / 1000).toFixed(3)}s`;
        } else {
          state.glowFade = null;
          state.lastGlowMeta = null;
        }
      }
    }

    const shellChildren = [];
    if (glowPhase !== "off") {
      const durMs = glowMode === "pending" ? 5600 : 3400;
      const orbitDelay = `-${((nowPerf % durMs) / 1000).toFixed(3)}s`;
      const haloOrbit = el("div", { class: "gb-bar-orbit" });
      haloOrbit.style.animationDelay = orbitDelay;
      const ringOrbit = el("div", { class: "gb-bar-orbit" });
      ringOrbit.style.animationDelay = orbitDelay;
      const haloWrap = el("div", { class: "gb-bar-halo", "aria-hidden": "true" }, [haloOrbit]);
      haloWrap.style.animationDelay = glowFadeDelay;
      const ringWrap = el("div", { class: "gb-bar-ring", "aria-hidden": "true" }, [ringOrbit]);
      ringWrap.style.animationDelay = glowFadeDelay;
      if (glowPhase === "fading") barNode.style.animationDelay = glowFadeDelay;
      shellChildren.push(haloWrap, ringWrap);
    }
    shellChildren.push(barNode);
    return el(
      "div",
      {
        class: "gb-bar-shell",
        "data-calling": String(mcpSignal.active),
        "data-glow": glowPhase,
        "data-glow-paused": String(hasPoppedCard),
        "data-call-mode": glowMode,
        "data-risk": glowRisk,
      },
      shellChildren
    );
  }

  function renderBottom(skipSync = false) {
    const dash = state.dashboard;
    const svcState = state.transportError ? "error" : !dash ? "loading" : dash.service?.state === "ready" ? "ready" : "offline";
    const active = ctx.activeApprovals();
    const mcpSignal = ctx.mcpActivity.getActiveMcpSignal();
    const hasPoppedCard = Boolean(
      state.drawerTab ||
        state.connectorPicker ||
        state.projectMismatchPrompt ||
        (active.length > 0 && !state.cardMinimized) ||
        (state.detectedConsentCards.length > 0 && !state.webCardMinimized)
    );
    const dotState =
      svcState === "ready" && mcpSignal.active
        ? mcpSignal.risk === "high" ? "calling-high" : hasPoppedCard ? "calling-paused" : "calling"
        : svcState;

    const islandMode = !ctx.layout.getCachedFound()?.explicit && ctx.layout.getLastIsHomeMode();
    const shuttleState = ctx.layout.getShuttleState();
    const visualIsland = shuttleState.active && shuttleState.holdFrames > 0 ? !shuttleState.targetIsHome : islandMode;
    const hasUrgentIslandActivity = Boolean(
      (mcpSignal.active && !mcpSignal.passiveGlow) ||
        active.length > 0 ||
        state.detectedConsentCards.length > 0 ||
        state.drawerTab ||
        state.connectorPicker ||
        state.projectMismatchPrompt
    );
    const isShuttleReturning = Boolean(
      shuttleState.active && shuttleState.targetIsHome && shuttleState.holdFrames === 0 && !shuttleState.compactSwitched && !state.islandExpanded && !hasUrgentIslandActivity
    );
    const brandIcon = transport.iconUrl
      ? el("img", { src: transport.iconUrl, alt: "", width: visualIsland ? "15" : "14", height: visualIsland ? "15" : "14" })
      : svgIcon("spark", visualIsland ? 14 : 13);
    const statusDotEl = el("span", { class: "gb-dot", "data-s": dotState });
    const statusTextEl = state.contextInvalidated
      ? el("span", { style: "color:var(--warn);font-weight:450;", text: "扩展已更新，请刷新" })
      : svcState === "offline"
        ? el("span", { style: "color:var(--warn);font-weight:450;", text: "离线" })
        : svcState === "error"
          ? el("span", { style: "color:var(--danger);font-weight:450;", text: "未连接" })
          : null;

    const needsPair = svcState === "ready" && dash?.enforcement === "active" && (dash?.connections?.length ?? 0) === 0;
    const midExtras = buildMidExtras(dash, svcState, needsPair, active, mcpSignal);
    const right = buildRightBar(dash, svcState, needsPair);

    let barNode;
    if (visualIsland) {
      const brandTitle =
        svcState === "offline"
          ? "Gemini Bridge（本机离线，悬停或点击展开）"
          : svcState === "error"
            ? "Gemini Bridge（未连接，悬停或点击展开）"
            : "Gemini Bridge（悬停或点击展开）";
      const extraChildren = [statusDotEl, statusTextEl, ...midExtras];
      if (right.children.length > 0) extraChildren.push(el("span", { class: "gb-island-sep", "aria-hidden": "true" }), right);
      barNode = el(
        "div",
        {
          class: "gb-bar",
          "aria-label": "Gemini Bridge 控制台",
          "aria-expanded": "true",
          "data-island": "true",
          "data-island-compact": "false",
          "data-shuttle-returning": isShuttleReturning ? "true" : null,
        },
        [el("span", { class: "gb-brand-pill", title: brandTitle }, [brandIcon, el("span", { text: "Gemini Bridge" })]), el("div", { class: "gb-island-extra", "aria-hidden": "false" }, extraChildren)]
      );
    } else {
      const isBusyBar = Boolean(
        !visualIsland &&
          ((mcpSignal.active && Boolean(mcpSignal.label)) ||
            active.length > 0 ||
            state.detectedConsentCards.length > 0 ||
            (svcState === "ready" && Boolean(dash?.paused)))
      );
      const left = el("div", { class: "gb-bar-left" }, [
        el("span", { class: "gb-brand-pill", title: "Gemini Bridge 本机服务状态" }, [
          brandIcon,
          el("span", { class: "gb-brand-text", text: "Gemini Bridge" }),
          statusDotEl,
          statusTextEl,
        ]),
        ...midExtras,
      ]);
      barNode = el(
        "div",
        {
          class: "gb-bar",
          "data-island": "false",
          "data-island-compact": "false",
          "data-busy": isBusyBar ? "true" : "false",
        },
        right.children.length > 0 ? [left, el("span", { class: "gb-island-sep", "aria-hidden": "true" }), right] : [left]
      );
    }

    const shell = wrapGlowShell(barNode, mcpSignal, hasPoppedCard);
    const usageNode = ctx.usage.renderUsagePopover(visualIsland ? "below" : "above");
    if (usageNode) bottomRoot.replaceChildren(usageNode, shell);
    else bottomRoot.replaceChildren(shell);

    if (!skipSync && islandMode && !shuttleState.active) ctx.layout.syncAnchors(false);
  }

  return {
    renderTop,
    renderBottom,
    applyIslandCompactInPlace,
    setIslandExpanded,
    onIslandMouseEnter,
    onIslandMouseLeave,
    clearHoverTimer,
    isHovered: () => islandHovered,
    destroy: () => {
      bottomRoot.removeEventListener("mouseenter", onIslandMouseEnter);
      bottomRoot.removeEventListener("mouseleave", onIslandMouseLeave);
      clearTimeout(islandHoverTimer);
      islandHoverTimer = null;
      clearTimeout(glowFadeTimer);
      glowFadeTimer = null;
    },
  };
}
