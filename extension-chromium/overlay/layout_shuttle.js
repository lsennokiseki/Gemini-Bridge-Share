import {
  SHUTTLE_Z,
  computeSafeZIndex,
  consumeDockHandoff,
  detectPageTheme,
  estimateMainCenterX,
  findChatScroller,
  findComposerPill,
  findHomeHeadingEl,
  findModesInfo,
  hasVisibleChatTurn,
  isAutoActivateChatPath,
  isHomePage,
  isHomeUrlPath,
  isVisibleRect,
  redactGeminiPath,
  saveDockHandoff,
} from "./dom_helpers.js";
import {
  findComposerEditor,
  hasConnectorMentionInEditor,
  isEditorEmptyForAutoActivate,
} from "./connector.js";

export function createLayoutShuttleController(ctx) {
  const { transport, doc, win, topHost, bottomHost, topRoot, bottomRoot, state } = ctx;

  let observedPill = null;
  let paddedContainer = null;
  let paddedOrigBottom = "";
  let topPadContainer = null;
  let topPadOrig = "";
  let topPadBasePx = 0;
  let cachedScroller = null;
  let lastChatClearance = 0;
  let lastIsHomeMode = isHomePage(doc, null);
  let lastPathname = location.pathname || "/";
  let hasNavigatedRoute = false;
  let lastStableRect = null;
  let lastAutoSkipKey = "";
  let autoActivateTimer = null;
  const clearAutoActivateTimer = () => {
    if (autoActivateTimer) {
      clearTimeout(autoActivateTimer);
      autoActivateTimer = null;
    }
  };
  const shuttleState = {
    active: false,
    targetIsHome: lastIsHomeMode,
    rafId: 0,
    cx: 0,
    y: 0,
    w: 0,
    startY: 0,
    vcx: 0,
    vy: 0,
    vwVel: 0,
    dirY: 1,
    minSafeW: 220,
    passedTarget: false,
    compactSwitched: false,
    lastTs: 0,
    elapsedMs: 0,
    holdFrames: 0,
  };
  let hasInitialAnchor = false;
  let handoffChecked = false;
  let bottomBaseStyled = false;
  let lastSavedHandoffSig = "";
  let trackRaf = 0;
  let trackUntil = 0;

  // 节点与样式缓存：避免动画期间每帧全页 querySelectorAll 与 getComputedStyle 导致主线程掉帧
  let cachedFound = null;
  let cachedModes = null;
  let cachedHeadingEl = null;
  let cachedBaseZ = 992;
  let lastDomScanAt = 0;
  let lastModesScanAt = 0;
  let lastMetaScanAt = 0;

  const pillResizeObserver =
    typeof ResizeObserver === "function"
      ? new ResizeObserver(() => {
          syncAnchors(false);
        })
      : null;

  const topResizeObserver =
    typeof ResizeObserver === "function"
      ? new ResizeObserver(() => {
          syncChatBottomClearance();
        })
      : null;
  topResizeObserver?.observe(topHost);

  function restorePaddedContainer() {
    if (!paddedContainer) return;
    paddedContainer.style.paddingBottom = paddedOrigBottom;
    paddedContainer.removeAttribute("data-gb-padded");
    paddedContainer = null;
    paddedOrigBottom = "";
  }

  function restoreChatClearance() {
    if (topPadContainer) {
      topPadContainer.style.paddingTop = topPadOrig;
      topPadContainer = null;
      topPadOrig = "";
      topPadBasePx = 0;
    }
    if (cachedScroller) {
      cachedScroller.removeAttribute("data-gb-chat-scroller");
      cachedScroller.style.removeProperty("--gb-chat-clearance");
    }
    lastChatClearance = 0;
  }

  function syncChatBottomClearance() {
    // 仅会话页（非本地预览页、非首页）需要给聊天滚动区腾出卡片高度留白，避免最新回答藏在卡片后面
    if (cachedFound?.explicit || lastIsHomeMode || !cachedFound?.pill?.isConnected) {
      if (lastChatClearance !== 0 || topPadContainer) restoreChatClearance();
      return;
    }

    const topRect = topHost.getBoundingClientRect();
    const topH = Math.ceil(topRect.height);
    const desired = topH > 4 ? topH + 22 : 0;

    if (!cachedScroller || !cachedScroller.isConnected) {
      cachedScroller = findChatScroller(doc);
    }
    const scroller = cachedScroller;

    if (desired === 0) {
      if (lastChatClearance !== 0 || topPadContainer) restoreChatClearance();
      return;
    }

    if (
      desired === lastChatClearance &&
      (topPadContainer?.isConnected || scroller?.getAttribute("data-gb-chat-scroller") === "1")
    ) {
      return;
    }

    const prevClearance = lastChatClearance;
    const wasNearBottom = Boolean(
      scroller &&
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight <= Math.max(150, prevClearance + 48)
    );

    const pill = cachedFound.pill;
    const inputWrap = pill.closest("input-container") || pill.closest(".input-area-container");
    let usedPaddingTop = false;

    // 方案 1：优先给流内底部输入容器加 padding-top，直接把聊天滚动区物理底边抬到审批卡上方
    if (inputWrap && inputWrap.isConnected) {
      const pos = getComputedStyle(inputWrap).position;
      if (pos !== "absolute" && pos !== "fixed") {
        const pillTopBefore = pill.getBoundingClientRect().top;
        if (topPadContainer !== inputWrap) {
          if (topPadContainer) topPadContainer.style.paddingTop = topPadOrig;
          topPadContainer = inputWrap;
          topPadOrig = inputWrap.style.paddingTop || "";
          topPadBasePx = parseFloat(getComputedStyle(inputWrap).paddingTop) || 0;
        }
        inputWrap.style.paddingTop = `${Math.round(topPadBasePx + desired)}px`;

        const pillTopAfter = pill.getBoundingClientRect().top;
        const scrollerBottomAfter = scroller ? scroller.getBoundingClientRect().bottom : 0;
        const topHostTop = topHost.getBoundingClientRect().top;
        const pushedPill = Math.abs(pillTopAfter - pillTopBefore) > 6;
        const stillOverlaps = Boolean(scroller && scrollerBottomAfter > topHostTop + 14);

        if (!pushedPill && !stillOverlaps) {
          usedPaddingTop = true;
          if (scroller) {
            scroller.removeAttribute("data-gb-chat-scroller");
            scroller.style.removeProperty("--gb-chat-clearance");
          }
        } else {
          // 若页面改为绝对定位叠层或挤动输入框，立刻还原并切到方案 2
          inputWrap.style.paddingTop = topPadOrig;
          topPadContainer = null;
          topPadOrig = "";
          topPadBasePx = 0;
        }
      }
    }

    // 方案 2（通用兜底）：通过聊天滚动容器 ::after 末尾占位撑开滚动底部，绝不漏挡最新回答
    if (!usedPaddingTop && scroller) {
      scroller.setAttribute("data-gb-chat-scroller", "1");
      scroller.style.setProperty("--gb-chat-clearance", `${desired}px`);
    }

    lastChatClearance = desired;

    // 若用户原本正在看最底部最新回答，卡片弹出或变高时自动顺滑把回答顶出卡片上方
    if (scroller && wasNearBottom && desired > prevClearance) {
      scroller.scrollTop += desired - prevClearance;
    }
  }

  // 清理旧版本在首页「对话 / 任务」旁挂载的独立 Bridge 按钮，保持首页原有居中对称排版
  for (const staleBtn of doc.querySelectorAll("[data-gb-bridge-mode-btn]")) {
    staleBtn.remove();
  }

  function hasUrgentIslandActivityNow() {
    const mcpSignal = ctx.getActiveMcpSignal();
    const active = ctx.activeApprovals();
    return Boolean(
      (mcpSignal.active && !mcpSignal.passiveGlow) ||
        active.length > 0 ||
        state.detectedConsentCards.length > 0 ||
        state.drawerTab ||
        state.connectorPicker
    );
  }

  function persistDockState(rect, isHome, force = false) {
    if (!rect || cachedFound?.explicit) return;
    const sig = `${Math.round(rect.left)}:${Math.round(rect.top)}:${Math.round(rect.width)}:${isHome ? 1 : 0}`;
    if (!force && sig === lastSavedHandoffSig) return;
    lastSavedHandoffSig = sig;
    saveDockHandoff(rect, isHome);
  }

  function applyBottomRestStyle({
    left,
    top,
    width,
    zIndex,
    opacity = 1,
    pointerEvents = "auto",
    withTransition = false,
  }) {
    if (!bottomBaseStyled) {
      bottomHost.style.cssText =
        "position:fixed;left:0;top:0;margin:0;box-sizing:border-box;transform-origin:50% 50%;will-change:transform,width;";
      bottomBaseStyled = true;
    }
    const shrinking = Boolean(lastStableRect && width < lastStableRect.width - 4);
    const nextTransition = withTransition
      ? shrinking
        ? "transform 320ms cubic-bezier(0.22,1,0.36,1), width 320ms cubic-bezier(0.22,1,0.36,1), opacity 180ms ease"
        : "transform 360ms cubic-bezier(0.32,1.24,0.62,1), width 360ms cubic-bezier(0.32,1.24,0.62,1), opacity 180ms ease"
      : "none";
    const nextTransform = `translate3d(${left}px,${top}px,0)`;
    const nextWidth = `${width}px`;
    const nextZ = String(zIndex);
    const nextOpacity = String(opacity);
    if (bottomHost.style.transition !== nextTransition) bottomHost.style.transition = nextTransition;
    if (bottomHost.style.transform !== nextTransform) bottomHost.style.transform = nextTransform;
    if (bottomHost.style.width !== nextWidth) bottomHost.style.width = nextWidth;
    if (bottomHost.style.zIndex !== nextZ) bottomHost.style.zIndex = nextZ;
    if (bottomHost.style.opacity !== nextOpacity) bottomHost.style.opacity = nextOpacity;
    if (bottomHost.style.pointerEvents !== pointerEvents) bottomHost.style.pointerEvents = pointerEvents;
  }

  function measureIslandWidth(maxWidth, forceCompact = false) {
    const bar = bottomRoot.querySelector(".gb-bar");
    const domCompact = bar?.getAttribute("data-island-compact") === "true";
    const isCompact = forceCompact || domCompact;
    const brandEl = bar?.querySelector(".gb-brand-pill");
    const extraEl = bar?.querySelector(".gb-island-extra");
    let natural = isCompact ? 142 : 344;
    if (brandEl && extraEl) {
      // 首页顶部灵动岛统一单结构：严格按品牌宽与右侧抽屉宽精准计算，紧凑态左右 14px+1px 完全对称
      const bw = brandEl.scrollWidth || brandEl.getBoundingClientRect().width;
      const ew = extraEl.scrollWidth || extraEl.getBoundingClientRect().width;
      if (bw > 20) {
        if (isCompact) {
          natural = Math.ceil(bw + 30);
        } else {
          natural = ew > 4 ? Math.ceil(bw + ew + 28) : Math.ceil(bw + 30);
        }
      }
    } else {
      const leftEl = bar?.querySelector(".gb-bar-left");
      const rightEl = bar?.querySelector(".gb-bar-right");
      if (leftEl) {
        const lw = leftEl.scrollWidth || leftEl.getBoundingClientRect().width;
        const rw = rightEl ? rightEl.scrollWidth || rightEl.getBoundingClientRect().width : 0;
        if (lw > 20) {
          natural = rw > 8 ? Math.ceil(lw + rw + 48) : Math.ceil(lw + 32);
        }
      }
    }
    const minW = isCompact ? Math.min(126, maxWidth) : Math.min(200, maxWidth);
    return Math.round(Math.min(Math.max(natural, minW), maxWidth));
  }

  function cancelShuttle() {
    if (shuttleState.rafId) {
      cancelAnimationFrame(shuttleState.rafId);
      shuttleState.rafId = 0;
    }
    shuttleState.active = false;
  }

  function snapshotBottomRect() {
    const r = bottomHost.getBoundingClientRect();
    if (r.width >= 120 && r.height >= 20 && r.bottom > -20 && r.top < win.innerHeight + 20) {
      return { left: r.left, top: r.top, width: r.width };
    }
    return lastStableRect ? { ...lastStableRect } : null;
  }

  function resolveLiveTarget(targetIsHome) {
    const vw = win.innerWidth;
    const vh = win.innerHeight;
    let found = cachedFound;
    const pillRectNow = found?.pill?.isConnected ? found.pill.getBoundingClientRect() : null;
    if (
      !found?.pill?.isConnected ||
      !isVisibleRect(pillRectNow, 120, 24) ||
      (!targetIsHome && pillRectNow.bottom < vh * 0.78)
    ) {
      const fresh = findComposerPill(doc);
      if (fresh) {
        found = fresh;
        cachedFound = fresh;
      }
    }

    if (targetIsHome) {
      if (paddedContainer) restorePaddedContainer();
      let centerX = estimateMainCenterX(doc, vw);
      let maxW = Math.min(680, vw - 28);
      if (found?.pill) {
        const pr = found.pill.getBoundingClientRect();
        if (isVisibleRect(pr, 120, 24)) {
          maxW = Math.round(Math.min(Math.max(pr.width, 300), vw - 24));
          const pLeft = Math.round(Math.max(12, Math.min(pr.left, vw - maxW - 12)));
          centerX = pLeft + maxW / 2;
        }
      }
      const wantCompact = false;
      const barWidth = measureIslandWidth(maxW, wantCompact);
      const barLeft = Math.round(Math.max(12, Math.min(centerX - barWidth / 2, vw - barWidth - 12)));
      return { cx: barLeft + barWidth / 2, top: 14, width: barWidth, pillSettled: true };
    }

    if (found?.pill) {
      const pill = found.pill;
      let pillRect = pill.getBoundingClientRect();
      if (isVisibleRect(pillRect, 120, 24)) {
        const atBottom = pillRect.bottom >= vh * 0.78;
        if (atBottom) {
          const inputWrap = pill.closest("input-container") || pill.closest(".input-area-container");
          if (inputWrap && vh - pillRect.bottom < 46) {
            if (paddedContainer !== inputWrap || inputWrap.style.paddingBottom !== "48px") {
              if (paddedContainer !== inputWrap) {
                restorePaddedContainer();
                paddedContainer = inputWrap;
                paddedOrigBottom = inputWrap.style.paddingBottom || "";
                inputWrap.setAttribute("data-gb-padded", "1");
              }
              inputWrap.style.paddingBottom = "48px";
              pillRect = pill.getBoundingClientRect();
            }
          }
        }
        const pillWidth = Math.round(Math.min(Math.max(pillRect.width, 300), vw - 24));
        const pillLeft = Math.round(Math.max(12, Math.min(pillRect.left, vw - pillWidth - 12)));
        // 输入框未彻底落底前先直奔视口底边，绝不把屏幕中段/输入框上方误当终点；落底后精确锁在输入框下沿 +6px
        const bottomTop = atBottom
          ? Math.round(Math.min(pillRect.bottom + 6, vh - 42))
          : Math.round(Math.max(60, vh - 44));
        return {
          cx: pillLeft + pillWidth / 2,
          top: bottomTop,
          width: pillWidth,
          pillSettled: atBottom,
        };
      }
    }

    const centerX = estimateMainCenterX(doc, vw);
    const barWidth = Math.round(Math.min(720, vw - 28));
    const barLeft = Math.round(Math.max(12, Math.min(centerX - barWidth / 2, vw - barWidth - 12)));
    return {
      cx: barLeft + barWidth / 2,
      top: Math.round(Math.max(60, vh - 44)),
      width: barWidth,
      pillSettled: false,
    };
  }

  function startIslandShuttle(targetIsHome) {
    const fromRect = shuttleState.active
      ? { left: shuttleState.cx - shuttleState.w / 2, top: shuttleState.y, width: shuttleState.w }
      : lastStableRect || snapshotBottomRect();

    const wasActive = shuttleState.active;
    if (shuttleState.rafId) {
      cancelAnimationFrame(shuttleState.rafId);
      shuttleState.rafId = 0;
    }
    if (!fromRect) {
      shuttleState.active = false;
      return;
    }

    ctx.clearIslandHoverTimer();
    if (targetIsHome) state.islandExpanded = true;

    const barEl = bottomRoot.querySelector(".gb-bar");
    if (barEl) {
      // 保留起始形态 1 帧避免闪跳，起飞后切为目标形态随飞行平滑变色
      barEl.setAttribute("data-island", String(!targetIsHome));
    }

    shuttleState.active = true;
    shuttleState.targetIsHome = targetIsHome;
    shuttleState.cx = fromRect.left + fromRect.width / 2;
    shuttleState.y = fromRect.top;
    shuttleState.w = fromRect.width;
    shuttleState.startY = fromRect.top;
    shuttleState.compactSwitched = false;
    if (!wasActive) {
      shuttleState.vcx = 0;
      shuttleState.vy = 0;
      shuttleState.vwVel = 0;
    }
    shuttleState.dirY = targetIsHome ? -1 : 1;
    shuttleState.passedTarget = false;
    shuttleState.lastTs = 0;
    shuttleState.elapsedMs = 0;
    // 新会话 -> 旧会话跨过 1 帧让已缓存旧会话先完成大批量排版，保证飞行全程可见且不被主线程尖峰吞掉
    shuttleState.holdFrames = wasActive ? 0 : 1;

    // 切为逐帧实时弹簧控制（关闭 CSS transition 避免打架），飞行全程维持最顶层绝不被任何页面图层遮挡
    bottomBaseStyled = false;
    const startLeft = Math.round(shuttleState.cx - shuttleState.w / 2);
    const startTop = Math.round(shuttleState.y);
    const startWidth = Math.round(shuttleState.w);
    bottomHost.style.cssText =
      `position:fixed;left:0;top:0;margin:0;box-sizing:border-box;opacity:1;` +
      `transform-origin:50% 50%;will-change:transform,width;transition:none;z-index:${SHUTTLE_Z};`;
    bottomHost.style.width = `${startWidth}px`;
    bottomHost.style.transform = `translate3d(${startLeft}px,${startTop}px,0)`;

    // 去程保持畅快的展开过冲弹性；返程使用略高阻尼平滑收束，避免宽度收窄撞死限幅截平
    const kPos = targetIsHome ? 225 : 240;
    const cPos = targetIsHome ? 21.0 : 20.0;
    const kW = targetIsHome ? 210 : 220;
    const cW = targetIsHome ? 24.5 : 16.5;

    const step = (ts) => {
      shuttleState.rafId = 0;
      if (!shuttleState.active) return;

      if (shuttleState.holdFrames > 0) {
        shuttleState.holdFrames -= 1;
        shuttleState.lastTs = ts;
        shuttleState.rafId = requestAnimationFrame(step);
        return;
      }

      const target = resolveLiveTarget(shuttleState.targetIsHome);
      const curBar = bottomRoot.querySelector(".gb-bar");
      if (!shuttleState.targetIsHome) {
        if (curBar && curBar.getAttribute("data-island") !== "false") {
          ctx.renderBottom(true);
        }
      } else {
        // 返程前半程先切深色灵动岛材质并柔和淡出右侧按钮；飞过中段宽度缩窄时再切为对称紧凑小药丸
        if (curBar && curBar.getAttribute("data-island") !== "true") {
          ctx.renderBottom(true);
        } else if (!shuttleState.compactSwitched) {
          const spanY = Math.max(1, Math.abs(shuttleState.startY - target.top));
          const progY = Math.max(0, Math.min(1, Math.abs(shuttleState.startY - shuttleState.y) / spanY));
          if (progY >= 0.56 || shuttleState.w <= Math.max(target.width + 130, 270) || shuttleState.elapsedMs >= 160) {
            shuttleState.compactSwitched = true;
            curBar?.removeAttribute("data-shuttle-returning");
            if (!ctx.applyIslandCompactInPlace(true)) {
              ctx.renderBottom(true);
            }
          }
        }
      }

      const vw = win.innerWidth;
      const vh = win.innerHeight;
      const rawDt = shuttleState.lastTs ? (ts - shuttleState.lastTs) / 1000 : 1 / 60;
      shuttleState.lastTs = ts;
      // dt 限幅 <= 25ms：即使遇到已缓存会话 300ms 排版卡顿也不会跳过动画，且 60Hz/144Hz 手感完全一致
      const dt = Math.max(0.002, Math.min(0.025, rawDt));
      shuttleState.elapsedMs += dt * 1000;

      const minSafeW = shuttleState.targetIsHome
        ? Math.max(118, Math.min(fromRect.width, target.width) - 10)
        : Math.max(124, Math.min(fromRect.width, target.width) - 4);

      // 2 子步半隐式欧拉弹簧积分
      const h = dt / 2;
      for (let s = 0; s < 2; s++) {
        shuttleState.vy += (kPos * (target.top - shuttleState.y) - cPos * shuttleState.vy) * h;
        shuttleState.y += shuttleState.vy * h;

        shuttleState.vcx += (kPos * (target.cx - shuttleState.cx) - cPos * shuttleState.vcx) * h;
        shuttleState.cx += shuttleState.vcx * h;

        shuttleState.vwVel += (kW * (target.width - shuttleState.w) - cW * shuttleState.vwVel) * h;
        shuttleState.w += shuttleState.vwVel * h;
      }

      // 仅对“越过终点后的过冲”做软垫限幅：上飞不超顶边，下潜停在输入框下方软弹绝不撞进输入框
      if (shuttleState.dirY > 0) {
        const capY = Math.min(vh - 34, target.top + 11);
        if (shuttleState.y > capY) {
          shuttleState.y = capY;
          if (shuttleState.vy > 0) shuttleState.vy *= -0.05;
        }
        if (shuttleState.y >= target.top) shuttleState.passedTarget = true;
      } else {
        const capY = Math.max(4, target.top - 10);
        if (shuttleState.y < capY) {
          shuttleState.y = capY;
          if (shuttleState.vy < 0) shuttleState.vy *= -0.05;
        }
        if (shuttleState.y <= target.top) shuttleState.passedTarget = true;
      }

      const renderW = Math.max(minSafeW, Math.min(vw - 16, shuttleState.w));
      const renderX = Math.max(8, Math.min(vw - renderW - 8, shuttleState.cx - renderW / 2));
      const renderY = Math.max(4, Math.min(vh - 34, shuttleState.y));

      // 苹果灵动岛果冻形变：高速飞行纵向拉伸 + 撞停过冲横向轻压 + 回正
      const speedRatio = Math.min(1, Math.abs(shuttleState.vy) / 3000);
      const signedOver = shuttleState.passedTarget
        ? Math.max(-1, Math.min(1, ((shuttleState.y - target.top) * shuttleState.dirY) / 10))
        : 0;
      const sx = 1 - 0.052 * speedRatio + 0.058 * signedOver;
      const sy = 1 + 0.095 * speedRatio - 0.095 * signedOver;

      bottomHost.style.width = `${renderW.toFixed(1)}px`;
      bottomHost.style.transform = `translate3d(${renderX.toFixed(1)}px,${renderY.toFixed(1)}px,0) scale(${sx.toFixed(4)},${sy.toFixed(4)})`;

      const settled =
        target.pillSettled &&
        Math.abs(target.top - shuttleState.y) < 0.4 &&
        Math.abs(target.cx - shuttleState.cx) < 0.5 &&
        Math.abs(target.width - shuttleState.w) < 0.6 &&
        Math.abs(shuttleState.vy) < 4.5 &&
        Math.abs(shuttleState.vcx) < 4.5 &&
        Math.abs(shuttleState.vwVel) < 4.5;

      if (settled || shuttleState.elapsedMs > 1500) {
        shuttleState.active = false;
        shuttleState.compactSwitched = true;
        ctx.renderBottom(true);
        const finalTarget = resolveLiveTarget(shuttleState.targetIsHome);
        const finalLeft = Math.round(
          Math.max(12, Math.min(finalTarget.cx - finalTarget.width / 2, vw - finalTarget.width - 12))
        );
        lastStableRect = { left: finalLeft, top: finalTarget.top, width: finalTarget.width };
        persistDockState(lastStableRect, shuttleState.targetIsHome, true);
        // 落地后立刻降回安全层级（仍低于原生 @/+ 弹窗层）并锁定精确位置
        syncAnchors(false);
        return;
      }

      shuttleState.rafId = requestAnimationFrame(step);
    };

    shuttleState.rafId = requestAnimationFrame(step);
  }

  function syncAnchors(forceRescan = false) {
    const now = performance.now();
    const curPath = location.pathname || "/";
    const pathChanged = curPath !== lastPathname;
    if (pathChanged) {
      const prevPath = lastPathname;
      const prevActivated = ctx.isConnectorActiveNow();
      lastPathname = curPath;
      hasNavigatedRoute = true;
      state.projectMismatchPrompt = null;
      clearAutoActivateTimer();
      lastAutoSkipKey = "";
      forceRescan = true;
      cachedFound = null;
      cachedModes = null;
      const homeRedirect =
        isHomeUrlPath(prevPath) &&
        !isHomeUrlPath(curPath) &&
        isAutoActivateChatPath(curPath) &&
        state.pendingHomeSendAt > 0 &&
        Date.now() - state.pendingHomeSendAt < 10 * 60 * 1000;
      let inheritedAct = false;
      let inheritedDeact = false;
      let inheritedProj = false;
      // 仅当首页激活工具且确实发出首条消息跳进具体对话（/app/<id>）时，才将该会话记为已激活；
      // 若只是在首页挂载后直接点侧边栏切入其他会话，绝不把首页激活状态错绑到切入会话。
      if (
        homeRedirect &&
        !state.pendingHomeDeactivatedTransferAt
      ) {
        state.recentHomeRedirectPath = curPath;
        state.recentHomeRedirectAt = Date.now();
      } else {
        state.recentHomeRedirectPath = "";
        state.recentHomeRedirectAt = 0;
      }
      if (
        homeRedirect &&
        state.pendingHomeActivatedAt > 0 &&
        Date.now() - state.pendingHomeActivatedAt < 10 * 60 * 1000 &&
        !ctx.chat.isChatPathDeactivated(curPath)
      ) {
        ctx.markChatPathActivated(curPath);
        inheritedAct = true;
        state.pendingHomeActivatedAt = 0;
        state.pendingHomeSendAt = 0;
      } else if (
        isHomeUrlPath(prevPath) &&
        !isHomeUrlPath(curPath) &&
        isAutoActivateChatPath(curPath) &&
        state.pendingHomeDeactivatedTransferAt > 0 &&
        Date.now() - state.pendingHomeDeactivatedTransferAt < 10 * 60 * 1000
      ) {
        ctx.chat.markChatPathDeactivated(curPath);
        inheritedDeact = true;
        state.pendingHomeDeactivatedTransferAt = 0;
        state.pendingHomeSendAt = 0;
        state.userDeactivatedHome = false;
      } else if (isHomeUrlPath(curPath)) {
        if (!isHomeUrlPath(prevPath) || Date.now() - state.turnSendAt > 10000) {
          state.pendingHomeActivatedAt = 0;
          state.pendingHomeSendAt = 0;
          state.pendingHomeDeactivatedTransferAt = 0;
          state.pendingHomeProjectId = "";
          state.pendingHomeProjectTransferAt = 0;
          state.userDeactivatedHome = false;
        }
      } else {
        state.pendingHomeActivatedAt = 0;
        state.pendingHomeSendAt = 0;
        state.pendingHomeDeactivatedTransferAt = 0;
        state.userDeactivatedHome = false;
      }
      if (
        isHomeUrlPath(prevPath) &&
        !isHomeUrlPath(curPath) &&
        isAutoActivateChatPath(curPath) &&
        state.pendingHomeProjectId &&
        state.pendingHomeProjectTransferAt > 0 &&
        Date.now() - state.pendingHomeProjectTransferAt < 10 * 60 * 1000
      ) {
        const inheritedPid = state.pendingHomeProjectId;
        const normNew = ctx.chat.normalizeDeactivatedChatPath(curPath);
        ctx.chat.bindProjectToChatPath(curPath, inheritedPid);
        inheritedProj = true;
        if (normNew) state.chatProjectInjected[normNew] = inheritedPid;
        state.selectedProjectId = inheritedPid;
        state.pendingHomeProjectId = "";
        state.pendingHomeProjectTransferAt = 0;
        ctx.syncPolicySelection(true);
        ctx.renderAll();
      } else if (ctx.chat.applyBoundProjectForCurrentPath()) {
        ctx.renderAll();
      }
      state.autoActivateAttempted = false;
      state.pendingNextTurnActivate = false;
      const nextActivated = ctx.syncConnectorActiveState(false, { fromNavigation: true, prevPath });
      if (nextActivated !== prevActivated) {
        ctx.renderBottom(true);
      }
      ctx.appendWebTrace?.("nav_redirect", {
        from: redactGeminiPath(prevPath),
        to: redactGeminiPath(curPath),
        homeRedirect,
        inheritedAct,
        inheritedDeact,
        inheritedProj,
      });
    }

    // 发送消息后输入框重新变空时，重置单轮挂载标记以便下一轮自动补挂
    if (state.pendingNextTurnActivate) {
      const elapsed = Date.now() - state.turnSendAt;
      if (elapsed > 15000) {
        state.pendingNextTurnActivate = false;
      } else if (elapsed > 350) {
        const editorAfterSend = findComposerEditor(doc, cachedFound?.pill || null);
        if (
          editorAfterSend &&
          editorAfterSend.isConnected &&
          !hasConnectorMentionInEditor(editorAfterSend, ctx.effectiveConnectorName()) &&
          isEditorEmptyForAutoActivate(editorAfterSend)
        ) {
          ctx.syncConnectorActiveState(false, { fromSend: true });
          state.pendingNextTurnActivate = false;
          state.autoActivateAttempted = false;
        }
      }
    }

    // 在首页及已确认使用过 Bridge 的会话页每轮输入框为空时自动挂载一次 MCP 连接（非 Bridge 历史会话或已取消会话不再自动打扰）
    const curDeactivated = isHomeUrlPath(curPath)
      ? state.userDeactivatedHome
      : ctx.chat.isChatPathDeactivated(curPath);
    const hasBridgeEvidenceNow =
      isHomeUrlPath(curPath) ||
      (typeof ctx.chat.hasBridgeEvidenceForChat === "function"
        ? ctx.chat.hasBridgeEvidenceForChat(curPath, doc)
        : true);
    const logGateSkip = (reason) => {
      const skipKey = `${curPath}|${reason}`;
      if (skipKey === lastAutoSkipKey) return;
      lastAutoSkipKey = skipKey;
      ctx.appendWebTrace?.("auto_activate_skip", { reason, phase: "gate" });
    };
    if (
      transport.mode === "extension" &&
      isAutoActivateChatPath(curPath) &&
      !state.autoActivateAttempted &&
      !state.activatingConnector
    ) {
      if (!state.deactivatedPathsReady || state.chatProjectsReady === false || !state.dashboard) {
        logGateSkip("not_ready");
      } else if (state.transportError) {
        logGateSkip("transport_error");
      } else if (state.dashboard.paused) {
        logGateSkip("paused");
      } else if (curDeactivated) {
        logGateSkip("deactivated");
      } else if (!hasBridgeEvidenceNow) {
        logGateSkip("no_bridge_evidence");
      } else if (state.probingModel || doc.documentElement?.hasAttribute?.("data-gb-probing-model")) {
        logGateSkip("model_lock_busy");
      } else {
        const editor = findComposerEditor(doc, cachedFound?.pill || null);
        if (!editor || !editor.isConnected) {
          logGateSkip("not_ready");
        } else if (hasConnectorMentionInEditor(editor, ctx.effectiveConnectorName())) {
          logGateSkip("already_mentioned");
        } else if (!isEditorEmptyForAutoActivate(editor)) {
          logGateSkip("not_empty");
        } else {
          lastAutoSkipKey = "";
          state.autoActivateAttempted = true;
          const scheduleAutoActivate = (attempt, delayMs) => {
            clearAutoActivateTimer();
            autoActivateTimer = setTimeout(async () => {
              autoActivateTimer = null;
              if (ctx.isDestroyed()) return;
              const nowPath = location.pathname || "/";
              const nowDeactivated = isHomeUrlPath(nowPath)
                ? state.userDeactivatedHome
                : ctx.chat.isChatPathDeactivated(nowPath);
              const nowHasBridgeEvidence =
                isHomeUrlPath(nowPath) ||
                (typeof ctx.chat.hasBridgeEvidenceForChat === "function"
                  ? ctx.chat.hasBridgeEvidenceForChat(nowPath, doc)
                  : true);
              const modelBusyNow = Boolean(
                state.probingModel || doc.documentElement?.hasAttribute?.("data-gb-probing-model")
              );
              const nowEditor = findComposerEditor(doc, cachedFound?.pill || null);
              if (
                modelBusyNow &&
                isAutoActivateChatPath(nowPath) &&
                nowHasBridgeEvidence &&
                !nowDeactivated &&
                !state.dashboard?.paused &&
                attempt < 4
              ) {
                ctx.appendWebTrace?.("auto_activate_skip", { reason: "model_lock_busy", phase: "timer" });
                scheduleAutoActivate(attempt + 1, 260);
                return;
              }
              if (
                !modelBusyNow &&
                isAutoActivateChatPath(nowPath) &&
                nowHasBridgeEvidence &&
                !nowDeactivated &&
                !state.dashboard?.paused &&
                !state.activatingConnector &&
                (!nowEditor || !nowEditor.isConnected) &&
                attempt < 2
              ) {
                ctx.appendWebTrace?.("auto_activate_skip", { reason: "not_ready", phase: "timer" });
                scheduleAutoActivate(attempt + 1, 350);
                return;
              }
              if (
                !modelBusyNow &&
                isAutoActivateChatPath(nowPath) &&
                nowHasBridgeEvidence &&
                !nowDeactivated &&
                !state.dashboard?.paused &&
                !state.activatingConnector &&
                nowEditor &&
                nowEditor.isConnected &&
                !hasConnectorMentionInEditor(nowEditor, ctx.effectiveConnectorName()) &&
                isEditorEmptyForAutoActivate(nowEditor)
              ) {
                const res = await ctx.triggerActivateConnector("", {
                  silent: true,
                  expectedPath: nowPath,
                  abortOnUserInput: true,
                  shouldAbortBeforeInsert: () => {
                    const p = location.pathname || "/";
                    const deact = isHomeUrlPath(p) ? state.userDeactivatedHome : ctx.chat.isChatPathDeactivated(p);
                    const hasEv =
                      isHomeUrlPath(p) ||
                      (typeof ctx.chat.hasBridgeEvidenceForChat === "function"
                        ? ctx.chat.hasBridgeEvidenceForChat(p, doc)
                        : true);
                    const ed = findComposerEditor(doc, cachedFound?.pill || null);
                    return (
                      ctx.isDestroyed() ||
                      p !== nowPath ||
                      !hasEv ||
                      deact ||
                      Boolean(state.dashboard?.paused) ||
                      Boolean(state.probingModel || doc.documentElement?.hasAttribute?.("data-gb-probing-model")) ||
                      !ed ||
                      !ed.isConnected ||
                      hasConnectorMentionInEditor(ed, ctx.effectiveConnectorName()) ||
                      !isEditorEmptyForAutoActivate(ed)
                    );
                  },
                  shouldAbort: () => {
                    const p = location.pathname || "/";
                    const deact = isHomeUrlPath(p) ? state.userDeactivatedHome : ctx.chat.isChatPathDeactivated(p);
                    const hasEv =
                      isHomeUrlPath(p) ||
                      (typeof ctx.chat.hasBridgeEvidenceForChat === "function"
                        ? ctx.chat.hasBridgeEvidenceForChat(p, doc)
                        : true);
                    return ctx.isDestroyed() || p !== nowPath || !hasEv || deact || Boolean(state.dashboard?.paused);
                  },
                });
                ctx.appendWebTrace?.("auto_activate_run", {
                  attempt,
                  status: String(res?.status || "unknown"),
                });
                if (res?.status === "aborted") {
                  ctx.appendWebTrace?.("auto_activate_skip", {
                    reason: res?.reason || "aborted",
                    phase: "result",
                  });
                  if (!ctx.isDestroyed() && attempt < 2 && res?.reason !== "user_edited" && (location.pathname || "/") === nowPath) {
                    const edNow = findComposerEditor(doc, cachedFound?.pill || null);
                    const deactNow = isHomeUrlPath(nowPath) ? state.userDeactivatedHome : ctx.chat.isChatPathDeactivated(nowPath);
                    if (
                      !deactNow &&
                      !state.dashboard?.paused &&
                      edNow &&
                      edNow.isConnected &&
                      !hasConnectorMentionInEditor(edNow, ctx.effectiveConnectorName()) &&
                      isEditorEmptyForAutoActivate(edNow)
                    ) {
                      scheduleAutoActivate(attempt + 1, 400);
                    }
                  }
                }
                if (
                  !ctx.isDestroyed() &&
                  attempt < 2 &&
                  (res?.status === "menu_timeout" || res?.status === "no_editor" || res?.status === "click_no_effect") &&
                  (location.pathname || "/") === nowPath
                ) {
                  scheduleAutoActivate(attempt + 1, 1400);
                }
              } else {
                const timerReason = nowPath !== curPath
                  ? "aborted"
                  : !nowHasBridgeEvidence
                    ? "no_bridge_evidence"
                    : nowDeactivated
                      ? "deactivated"
                      : state.dashboard?.paused
                        ? "paused"
                        : modelBusyNow
                          ? "model_lock_busy"
                          : !nowEditor || !nowEditor.isConnected || !isAutoActivateChatPath(nowPath) || state.activatingConnector
                            ? "not_ready"
                            : hasConnectorMentionInEditor(nowEditor, ctx.effectiveConnectorName())
                              ? "already_mentioned"
                              : "not_empty";
                ctx.appendWebTrace?.("auto_activate_skip", { reason: timerReason, phase: "timer" });
              }
            }, delayMs);
          };
          const initialDelayMs =
            !hasNavigatedRoute && isHomeUrlPath(curPath) && !hasVisibleChatTurn(doc) ? 140 : 420;
          scheduleAutoActivate(0, initialDelayMs);
        }
      }
    }

    // 低频同步主题与弹窗层 z-index（至多 1.5 秒查一次，绝不在 rAF 中反复调 getComputedStyle）
    if (forceRescan || now - lastMetaScanAt > 1500) {
      lastMetaScanAt = now;
      if (transport.mode === "extension") {
        const detected = detectPageTheme(doc);
        if (detected && detected !== state.theme) {
          ctx.setTheme(detected);
        }
      }
      cachedBaseZ = computeSafeZIndex(doc);
    }

    // 优先复用已缓存的输入胶囊节点；路由切换或节点卸载时立刻重扫
    const pillStale = !cachedFound?.pill || !cachedFound.pill.isConnected;
    const needDomScan = pathChanged || pillStale || (forceRescan && now - lastDomScanAt > 350);
    if (needDomScan) {
      lastDomScanAt = now;
      cachedFound = findComposerPill(doc);
    }
    let found = cachedFound;

    // 1) 本地预览页：保持原有流内插入
    if (found?.explicit && found.pill.parentElement) {
      cancelShuttle();
      restorePaddedContainer();
      bottomBaseStyled = false;
      const composer = found.pill;
      if (topHost.parentElement !== composer.parentElement || topHost.nextSibling !== composer) {
        topHost.style.cssText = "width:100%;margin:0 auto 10px;position:relative;z-index:20;";
        composer.parentElement.insertBefore(topHost, composer);
      }
      if (bottomHost.parentElement !== composer.parentElement || composer.nextSibling !== bottomHost) {
        bottomHost.style.cssText = "width:100%;margin:8px auto 0;position:relative;z-index:20;";
        composer.parentElement.insertBefore(bottomHost, composer.nextSibling);
      }
      topRoot.style.removeProperty("--gb-top-max-h");
      if (needDomScan || !cachedModes?.container?.isConnected) {
        cachedModes = findModesInfo(doc, null);
      }
      return;
    }

    // 2) 真实 Gemini 网页：挂载到 doc.body，静止时严控 z-index 低于原生弹窗，穿梭时临时置顶并用弹性弹簧飞行
    if (topHost.parentElement !== doc.body) doc.body.append(topHost);
    if (bottomHost.parentElement !== doc.body) doc.body.append(bottomHost);
    const baseZ = cachedBaseZ;
    const topZ = baseZ + 4;
    const vw = win.innerWidth;
    const vh = win.innerHeight;

    // 若旧输入胶囊短暂隐藏或已卸载，立刻重扫；若暂无可见胶囊，不提前 return，直接落入无 pill 分支避免漏掉返程路由翻转
    let pillRect = null;
    if (found?.pill) {
      pillRect = found.pill.getBoundingClientRect();
      if (!isVisibleRect(pillRect, 120, 24)) {
        const fresh = findComposerPill(doc);
        if (fresh?.pill && fresh.pill !== found.pill) {
          cachedFound = fresh;
          found = fresh;
          pillRect = fresh.pill.getBoundingClientRect();
        } else if (!fresh?.pill) {
          cachedFound = null;
          found = null;
          pillRect = null;
        } else {
          return;
        }
      }
    }

    if (found?.pill && pillRect) {
      const pill = found.pill;
      if (pillResizeObserver && observedPill !== pill) {
        if (observedPill) pillResizeObserver.unobserve(observedPill);
        pillResizeObserver.observe(pill);
        observedPill = pill;
      }

      const modeRefNode = cachedModes?.refBtn || cachedModes?.container;
      const modesInvalid =
        cachedModes &&
        (!cachedModes.container?.isConnected ||
          (cachedModes.refBtn && !cachedModes.refBtn.isConnected) ||
          !isVisibleRect(modeRefNode.getBoundingClientRect(), 20, 16));
      const homePathNow = isHomeUrlPath(curPath);
      const needModesRescan =
        needDomScan || modesInvalid || (homePathNow && !cachedModes && now - lastModesScanAt > 90);
      if (needModesRescan) {
        lastModesScanAt = now;
        cachedModes = findModesInfo(doc, pillRect);
        cachedHeadingEl = cachedModes ? findHomeHeadingEl(doc, pillRect) : null;
      }
      const modes = cachedModes;
      const isHomeMode = isHomePage(doc, modes);
      const modeFlipped = hasInitialAnchor && isHomeMode !== lastIsHomeMode;
      lastIsHomeMode = isHomeMode;

      // 会话页（非首页）且输入框贴近视口底边时，给输入外框补足底部呼吸间距
      if (!isHomeMode) {
        const inputWrap = pill.closest("input-container") || pill.closest(".input-area-container");
        if (inputWrap && vh - pillRect.bottom < 46) {
          if (paddedContainer !== inputWrap || inputWrap.style.paddingBottom !== "48px") {
            if (paddedContainer !== inputWrap) {
              restorePaddedContainer();
              paddedContainer = inputWrap;
              paddedOrigBottom = inputWrap.style.paddingBottom || "";
              inputWrap.setAttribute("data-gb-padded", "1");
            }
            inputWrap.style.paddingBottom = "48px";
            pillRect = pill.getBoundingClientRect();
          }
        }
      } else if (paddedContainer) {
        restorePaddedContainer();
        pillRect = pill.getBoundingClientRect();
      }

      const pillWidth = Math.round(Math.min(Math.max(pillRect.width, 300), vw - 24));
      const pillLeft = Math.round(Math.max(12, Math.min(pillRect.left, vw - pillWidth - 12)));
      const centerX = pillLeft + pillWidth / 2;

      let barWidth;
      let barLeft;
      let bottomTop;
      let nextTopCss;
      let maxDrawerH;

      if (isHomeMode) {
        // 首页灵动岛态：紧凑胶囊停泊在主内容区顶部正中（top: 14px），抽屉紧贴灵动岛正下方展开
        const drawerTop = 60;
        const drawerWidth = Math.round(Math.min(Math.max(pillWidth, 520), vw - 28));
        const drawerLeft = Math.round(Math.max(12, Math.min(centerX - drawerWidth / 2, vw - drawerWidth - 12)));
        maxDrawerH = Math.max(200, Math.min(480, Math.floor(vh - drawerTop - 22)));
        nextTopCss =
          `position:fixed;left:${drawerLeft}px;top:${drawerTop}px;width:${drawerWidth}px;` +
          `z-index:${topZ};margin:0;box-sizing:border-box;pointer-events:none;`;
      } else {
        // 会话工作台态：审批卡与抽屉贴在输入框正上方
        const topBottom = Math.round(Math.min(Math.max(58, vh - pillRect.top + 10), Math.max(58, vh - 190)));
        maxDrawerH = Math.max(160, Math.min(480, Math.floor(vh - topBottom - 16)));
        nextTopCss =
          `position:fixed;left:${pillLeft}px;bottom:${topBottom}px;width:${pillWidth}px;` +
          `z-index:${topZ};margin:0;box-sizing:border-box;pointer-events:none;`;
      }

      if (topHost.style.cssText !== nextTopCss) topHost.style.cssText = nextTopCss;
      if (topRoot.style.getPropertyValue("--gb-top-max-h") !== `${maxDrawerH}px`) {
        topRoot.style.setProperty("--gb-top-max-h", `${maxDrawerH}px`);
      }

      // 跨文档跳转/整页重载接力：若刚从另一形态跳转回来，首次挂载即续播平滑穿梭动画
      if (!handoffChecked && !hasInitialAnchor) {
        handoffChecked = true;
        const handoff = consumeDockHandoff(isHomeMode);
        if (handoff) {
          lastStableRect = { left: handoff.left, top: handoff.top, width: handoff.width };
          hasInitialAnchor = true;
          startIslandShuttle(isHomeMode);
          syncChatBottomClearance();
          return;
        }
      }

      if (modeFlipped) {
        startIslandShuttle(isHomeMode);
      } else if (!shuttleState.active) {
        const barEl = bottomRoot.querySelector(".gb-bar");
        if (barEl && barEl.getAttribute("data-island") !== String(isHomeMode)) {
          ctx.renderBottom(true);
        }
        if (isHomeMode) {
          barWidth = measureIslandWidth(pillWidth);
          barLeft = Math.round(Math.max(12, Math.min(centerX - barWidth / 2, vw - barWidth - 12)));
          bottomTop = 14;
        } else {
          barWidth = pillWidth;
          barLeft = pillLeft;
          const atBottom = pillRect.bottom >= vh * 0.78;
          bottomTop = atBottom
            ? Math.round(Math.min(pillRect.bottom + 6, vh - 42))
            : Math.round(Math.max(60, vh - 44));
        }
        applyBottomRestStyle({
          left: barLeft,
          top: bottomTop,
          width: barWidth,
          zIndex: baseZ,
          opacity: 1,
          pointerEvents: "auto",
          withTransition: hasInitialAnchor,
        });
        lastStableRect = { left: barLeft, top: bottomTop, width: barWidth };
        persistDockState(lastStableRect, isHomeMode);
      }

      if (!hasInitialAnchor) {
        requestAnimationFrame(() => {
          hasInitialAnchor = true;
        });
      }
      syncChatBottomClearance();
    } else {
      restorePaddedContainer();
      restoreChatClearance();
      const homeUrl = isHomePage(doc, null);
      const modeFlipped = hasInitialAnchor && homeUrl !== lastIsHomeMode;
      lastIsHomeMode = homeUrl;
      const centerX = estimateMainCenterX(doc, vw);

      if (homeUrl) {
        const drawerWidth = Math.round(Math.min(680, vw - 28));
        const drawerLeft = Math.round(Math.max(12, Math.min(centerX - drawerWidth / 2, vw - drawerWidth - 12)));
        topHost.style.cssText =
          `position:fixed;left:${drawerLeft}px;top:60px;width:${drawerWidth}px;z-index:${topZ};pointer-events:none;`;
        topRoot.style.setProperty("--gb-top-max-h", `${Math.max(200, Math.min(480, vh - 82))}px`);
      } else {
        const barWidth = Math.round(Math.min(720, vw - 28));
        const barLeft = Math.round(Math.max(12, Math.min(centerX - barWidth / 2, vw - barWidth - 12)));
        topHost.style.cssText =
          `position:fixed;left:${barLeft}px;bottom:58px;width:${barWidth}px;z-index:${topZ};pointer-events:none;`;
        topRoot.style.setProperty("--gb-top-max-h", "468px");
      }

      if (!handoffChecked && !hasInitialAnchor && homeUrl) {
        handoffChecked = true;
        const handoff = consumeDockHandoff(true);
        if (handoff) {
          lastStableRect = { left: handoff.left, top: handoff.top, width: handoff.width };
          hasInitialAnchor = true;
          startIslandShuttle(true);
          return;
        }
      }

      if (modeFlipped) {
        startIslandShuttle(homeUrl);
      } else if (!shuttleState.active) {
        const barEl = bottomRoot.querySelector(".gb-bar");
        if (barEl && barEl.getAttribute("data-island") !== String(homeUrl)) {
          ctx.renderBottom(true);
        }
        if (homeUrl) {
          // 首页刚刷新且输入胶囊尚未挂载时：直接一步就位顶部灵动岛，彻底消除闪底再跳上
          const barWidth = measureIslandWidth(Math.min(680, vw - 28));
          const barLeft = Math.round(Math.max(12, Math.min(centerX - barWidth / 2, vw - barWidth - 12)));
          applyBottomRestStyle({
            left: barLeft,
            top: 14,
            width: barWidth,
            zIndex: baseZ,
            opacity: 1,
            pointerEvents: "auto",
            withTransition: hasInitialAnchor,
          });
          lastStableRect = { left: barLeft, top: 14, width: barWidth };
          persistDockState(lastStableRect, true);
          if (!hasInitialAnchor) {
            requestAnimationFrame(() => {
              hasInitialAnchor = true;
            });
          }
        } else {
          // 旧对话页刷新初始几十毫秒：先隐身等输入框落位，避免首帧底部乱闪
          const barWidth = Math.round(Math.min(720, vw - 28));
          const barLeft = Math.round(Math.max(12, Math.min(centerX - barWidth / 2, vw - barWidth - 12)));
          const bottomTop = Math.round(Math.max(60, vh - 46));
          applyBottomRestStyle({
            left: barLeft,
            top: bottomTop,
            width: barWidth,
            zIndex: baseZ,
            opacity: hasInitialAnchor ? 1 : 0,
            pointerEvents: hasInitialAnchor ? "auto" : "none",
            withTransition: hasInitialAnchor,
          });
          if (hasInitialAnchor) {
            lastStableRect = { left: barLeft, top: bottomTop, width: barWidth };
            persistDockState(lastStableRect, false);
          }
        }
      }
    }
  }

  function scheduleTrack(durationMs = 320, rescanFirst = false) {
    if (rescanFirst) syncAnchors(true);
    const endAt = performance.now() + durationMs;
    if (endAt > trackUntil) trackUntil = endAt;
    if (trackRaf) return;
    const tick = () => {
      syncAnchors(false);
      if (performance.now() < trackUntil) {
        trackRaf = requestAnimationFrame(tick);
      } else {
        trackRaf = 0;
      }
    };
    trackRaf = requestAnimationFrame(tick);
  }

  function destroy() {
    clearAutoActivateTimer();
    pillResizeObserver?.disconnect();
    topResizeObserver?.disconnect();
    if (trackRaf) {
      cancelAnimationFrame(trackRaf);
      trackRaf = 0;
    }
    cancelShuttle();
    restorePaddedContainer();
    restoreChatClearance();
  }

  return {
    restorePaddedContainer,
    restoreChatClearance,
    syncChatBottomClearance,
    hasUrgentIslandActivityNow,
    persistDockState,
    applyBottomRestStyle,
    cancelShuttle,
    snapshotBottomRect,
    startIslandShuttle,
    syncAnchors,
    scheduleTrack,
    getShuttleState: () => shuttleState,
    getCachedFound: () => cachedFound,
    getLastPathname: () => lastPathname,
    getLastStableRect: () => lastStableRect,
    getLastIsHomeMode: () => lastIsHomeMode,
    destroy,
  };
}
