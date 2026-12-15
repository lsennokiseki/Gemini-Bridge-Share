import {
  describePolicySummary,
  el,
  formatAction,
  formatInstallCommand,
  formatRemaining,
  formatTime,
  isHighRiskItem,
  isWindowsPlatform,
  sampleProjectPath,
} from "../renderers.js";
import {
  RISK_CHECK_TEXT,
  RISK_PROMPT_CLOUD,
  RISK_PROMPT_LOCAL,
  STATUS_META,
  TRI_OPTIONS,
  actionIconName,
  svgIcon,
} from "./styles.js";
import {
  buildPresetPolicy,
  isHomeUrlPath,
  sanitizeCommandPrefixes,
  supportsCommandPolicy,
} from "./dom_helpers.js";
import { normalizeConnectorName } from "./connector.js";

export function createUiPanelsController(ctx) {
  const { transport, doc, state, defaultConnectorName } = ctx;

  function canAddWorkspace(dash = state.dashboard) {
    return Boolean(dash?.capabilities?.workspaceAdd) && typeof transport.addWorkspace === "function";
  }

  function openWorkspaceAddForm() {
    const dash = state.dashboard;
    if (!canAddWorkspace(dash)) return;
    state.drawerTab = "settings";
    state.projectMenuOpen = false;
    state.riskConfirm = null;
    state.workspaceAddForm = {
      path: "",
      name: "",
      makeDefault: (dash?.projects?.length ?? 0) === 0,
      submitting: false,
      error: "",
    };
    ctx.renderAll();
  }

  async function submitWorkspaceAdd() {
    const form = state.workspaceAddForm;
    if (!form || form.submitting) return;
    if (typeof transport.addWorkspace !== "function") {
      form.error = "当前扩展环境暂不支持添加工作区。";
      ctx.renderTop();
      return;
    }
    const rawPath = String(form.path ?? "").trim();
    const rawName = String(form.name ?? "").trim();
    const makeDefault = Boolean(form.makeDefault);
    if (!rawPath) {
      form.error = "请填写本机已有目录的绝对路径。";
      ctx.renderTop();
      return;
    }
    form.submitting = true;
    form.error = "";
    ctx.renderTop();
    try {
      const added = await transport.addWorkspace(rawPath, rawName, makeDefault);
      if (ctx.isDestroyed()) return;
      const nextId = typeof added?.id === "string" && added.id ? added.id : "";
      if (nextId) state.selectedProjectId = nextId;
      state.workspaceAddForm = null;
      state.projectMenuOpen = false;
      state.riskConfirm = null;
      await ctx.refreshAll(true, false);
      if (ctx.isDestroyed()) return;
      // 新建工作区后，为所有尚未配置权限的已配对连接自动初始化「审批」权限，避免切换账号报无权限
      if (
        nextId &&
        state.dashboard?.enforcement === "active" &&
        Array.isArray(state.dashboard.connections) &&
        state.dashboard.connections.length > 0
      ) {
        const addedProject = state.dashboard.projects?.find((p) => p.id === nextId);
        const installedPlugins = Array.isArray(state.dashboard.plugins) ? state.dashboard.plugins : [];
        const withCommand = supportsCommandPolicy(state.dashboard, null);
        let initializedAny = false;
        for (const conn of state.dashboard.connections) {
          if (!conn?.id) continue;
          const hasExisting = state.dashboard.policies?.some(
            (entry) => entry.projectId === nextId && entry.policy?.connectionId === conn.id
          );
          if (hasExisting) continue;
          try {
            const initPolicy = buildPresetPolicy("approve", conn.id, addedProject, installedPlugins, withCommand);
            await transport.saveProjectPolicy(nextId, initPolicy, 0);
            initializedAny = true;
          } catch {
            // 忽略单个连接初始化失败，后续仍可手动保存并同步
          }
        }
        if (initializedAny && !ctx.isDestroyed()) {
          await ctx.refreshAll(true, false);
        }
      }
      if (ctx.isDestroyed()) return;
      if (nextId && state.dashboard?.projects?.some((p) => p.id === nextId)) {
        state.selectedProjectId = nextId;
        if (isHomeUrlPath(location.pathname || "/")) {
          ctx.chat.setHomeProjectId(nextId);
        }
        ctx.syncPolicySelection(true);
        ctx.renderAll();
      }
      ctx.showToast(
        added?.isDefault
          ? `工作区「${nextId || rawPath}」已就绪并设为默认`
          : `工作区「${nextId || rawPath}」已添加并选中`
      );
    } catch (err) {
      if (ctx.isDestroyed()) return;
      if (state.workspaceAddForm) {
        state.workspaceAddForm.submitting = false;
        state.workspaceAddForm.error = err?.message || "添加工作区失败，请检查目录路径后重试。";
        ctx.renderTop();
      }
    }
  }

  function renderDiffBlock(diffText) {
    const pre = el("pre", { class: "gb-diff-pre", tabindex: "0" });
    for (const line of diffText.split("\n")) {
      let kind = "ctx";
      if (line.startsWith("@@")) kind = "hunk";
      else if (line.startsWith("+") && !line.startsWith("+++")) kind = "add";
      else if (line.startsWith("-") && !line.startsWith("---")) kind = "del";
      pre.append(el("span", { class: "gb-diff-line", "data-kind": kind, text: line }));
    }
    return el("div", { class: "gb-diff-box" }, [pre]);
  }

  function renderApprovalCard() {
    const queue = ctx.activeApprovals();
    if (queue.length === 0 || state.cardMinimized) {
      state.lastAnimatedApprovalId = null;
      return null;
    }
    if (state.approvalIndex >= queue.length) state.approvalIndex = 0;
    const item = queue[state.approvalIndex];
    const busy = state.decidingIds.has(item.id);
    const highRisk = isHighRiskItem(item);
    const actionTitle = formatAction(item.action, item.actionLabel);
    const shouldAnimateEnter = state.lastAnimatedApprovalId !== item.id;
    state.lastAnimatedApprovalId = item.id;

    // 墙钟同步负 animation-delay，确保定时刷新重绘时钴蓝旋转光晕丝滑连续不跳帧
    const durMs = item.status === "running" ? 3400 : 5600;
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
        "data-status": item.status,
        "data-animate": String(shouldAnimateEnter),
        role: "region",
        "aria-label": `待审批：${actionTitle}`,
      },
      [
        el("div", { class: "gb-approval-halo", "aria-hidden": "true" }, [haloOrbit]),
        el("div", { class: "gb-approval-ring", "aria-hidden": "true" }, [ringOrbit]),
        inner,
      ]
    );

    const headRight = el("div", { class: "gb-apr-right" });
    const remainSec = Math.ceil((Date.parse(item.expiresAt) - Date.now()) / 1000);
    if (item.status === "pending" && Number.isFinite(remainSec) && remainSec <= 60) {
      headRight.append(
        el("span", {
          class: "gb-chip",
          "data-tone": "warn",
          "data-countdown-for": item.id,
          "data-expires-at": item.expiresAt,
          text: formatRemaining(item.expiresAt),
        })
      );
    }

    if (queue.length > 1) {
      const prevBtn = el("button", { type: "button", class: "gb-mini-btn", title: "上一条", "aria-label": "上一条" }, [
        svgIcon("chevLeft", 13),
      ]);
      prevBtn.addEventListener("click", () => {
        state.approvalIndex = (state.approvalIndex - 1 + queue.length) % queue.length;
        ctx.renderTop();
      });
      const nextBtn = el("button", { type: "button", class: "gb-mini-btn", title: "下一条", "aria-label": "下一条" }, [
        svgIcon("chevRight", 13),
      ]);
      nextBtn.addEventListener("click", () => {
        state.approvalIndex = (state.approvalIndex + 1) % queue.length;
        ctx.renderTop();
      });
      headRight.append(
        el("div", { class: "gb-pager" }, [
          prevBtn,
          el("span", { class: "gb-pager-num", text: `${state.approvalIndex + 1}/${queue.length}` }),
          nextBtn,
        ])
      );
    }

    const collapseBtn = el("button", { type: "button", class: "gb-mini-btn", title: "收起", "aria-label": "收起" }, [
      svgIcon("minus", 14),
    ]);
    collapseBtn.addEventListener("click", () => {
      state.cardMinimized = true;
      ctx.renderAll();
    });
    headRight.append(collapseBtn);

    const isRunning = item.status === "running";
    inner.append(
      el("div", { class: "gb-apr-head" }, [
        el("div", { class: "gb-apr-title-wrap" }, [
          el("span", { class: "gb-icon-badge", "data-tone": highRisk ? "danger" : "cobalt" }, [
            svgIcon(actionIconName(item.action), 13),
          ]),
          el("h3", {
            class: "gb-apr-title",
            text: isRunning ? `正在执行 ${actionTitle}` : `是否允许 ${actionTitle}？`,
          }),
        ]),
        headRight,
      ])
    );

    const cmdBox = el("div", { class: "gb-cmd-box" });
    if (typeof item.command === "string" && item.command.trim()) {
      cmdBox.append(
        el("div", { class: "gb-cmd-code" }, [
          el("span", { class: "gb-cmd-prompt", text: "$", "aria-hidden": "true" }),
          el("span", { text: item.command }),
        ])
      );
      if (item.cwd) {
        cmdBox.append(el("div", { class: "gb-cmd-cwd", text: `目录：${item.cwd}` }));
      }
    } else {
      const targetLine = Array.isArray(item.targets) && item.targets.length > 0 ? item.targets.join("  ·  ") : item.action;
      cmdBox.append(el("div", { class: "gb-cmd-path", text: targetLine }));
    }
    if (item.impact) cmdBox.append(el("p", { class: "gb-cmd-impact", text: item.impact }));
    inner.append(cmdBox);

    const diffOpen = Boolean(item.diff) && state.diffExpandedIds.has(item.id);
    if (diffOpen) inner.append(renderDiffBlock(item.diff));

    const leftFoot = el("div", { class: "gb-apr-left" });
    if (item.diff) {
      const stat = summarizeDiff(item.diff);
      const chev = svgIcon("chevRight", 12, "gb-chev");
      chev.setAttribute("data-open", String(diffOpen));
      const diffBtn = el(
        "button",
        {
          type: "button",
          class: "gb-link-btn",
          "aria-expanded": String(diffOpen),
        },
        [
          el("span", { text: diffOpen ? "收起改动" : `查看改动 (+${stat.add}/-${stat.del})` }),
          chev,
        ]
      );
      diffBtn.addEventListener("click", () => {
        if (diffOpen) state.diffExpandedIds.delete(item.id);
        else state.diffExpandedIds.add(item.id);
        ctx.renderTop();
      });
      leftFoot.append(diffBtn);
    }

    if (isRunning) {
      const stoppableActive = (state.dashboard?.activeCalls ?? []).find((c) => c?.stoppable && c.approvalId === item.id);
      const runningControls = [
        el("div", { class: "gb-running-inline", role: "status", "aria-live": "polite" }, [
          el("span", { class: "gb-spinner", "aria-hidden": "true" }),
          el("span", { text: "执行中" }),
        ]),
      ];
      if (stoppableActive && typeof transport.stopCall === "function") {
        const stopping = state.stoppingCallIds.has(stoppableActive.id);
        const stopBtn = el(
          "button",
          {
            type: "button",
            class: "gb-btn-danger",
            disabled: stopping,
            title: "直接在本机终止当前正在执行的命令",
            text: stopping ? "停止中…" : "停止",
          }
        );
        stopBtn.addEventListener("click", () => ctx.submitStopCall(stoppableActive.id));
        runningControls.push(stopBtn);
      }
      inner.append(
        el("div", { class: "gb-apr-foot" }, [
          leftFoot,
          el("div", { class: "gb-apr-actions" }, runningControls),
        ])
      );
      return card;
    }

    const allowOnceBtn = el("button", {
      type: "button",
      class: "gb-btn-primary",
      disabled: busy,
      text: busy ? "处理中…" : "允许一次",
    });
    allowOnceBtn.addEventListener("click", () => ctx.submitDecision(item, "allow_once"));

    const rawAllowOpts = Array.isArray(item.allowOptions)
      ? item.allowOptions.filter((o) => o && typeof o.decision === "string" && typeof o.label === "string")
      : [];

    let allowMultiControl;
    if (rawAllowOpts.length >= 2) {
      const savedChoice = state.allowChoiceById.get(item.id);
      const selectedOpt = rawAllowOpts.find((o) => o.decision === savedChoice) || rawAllowOpts[0];
      const menuOpen = state.allowMenuItemId === item.id;

      const splitMain = el("button", {
        type: "button",
        class: "gb-split-main",
        disabled: busy,
        title: selectedOpt.hint || selectedOpt.label,
        "data-decision": selectedOpt.decision,
        text: selectedOpt.label,
      });
      splitMain.addEventListener("click", () => ctx.submitDecision(item, selectedOpt.decision));

      const splitCaret = el(
        "button",
        {
          type: "button",
          class: "gb-split-caret",
          disabled: busy,
          title: "切换放行范围（同类命令 / 所有命令）",
          "aria-label": "切换放行范围",
          "aria-haspopup": "menu",
          "aria-expanded": String(menuOpen),
        },
        [svgIcon("chevRight", 11)]
      );
      splitCaret.addEventListener("click", (ev) => {
        ev.stopPropagation();
        state.allowMenuItemId = menuOpen ? null : item.id;
        ctx.renderTop();
      });

      const splitWrap = el("div", { class: "gb-split-wrap" }, [
        el("div", { class: "gb-split-btn" }, [splitMain, splitCaret]),
      ]);

      if (menuOpen) {
        const menu = el("div", { class: "gb-split-menu", role: "menu", "aria-label": "放行范围" });
        for (const opt of rawAllowOpts) {
          const picked = opt.decision === selectedOpt.decision;
          const optBtn = el(
            "button",
            {
              type: "button",
              class: "gb-split-opt",
              role: "menuitemradio",
              "aria-checked": String(picked),
              "data-decision": opt.decision,
            },
            [
              el("span", { class: "gb-split-opt-body" }, [
                el("span", { class: "gb-split-opt-title", text: opt.label }),
                opt.hint ? el("span", { class: "gb-split-opt-hint", text: opt.hint }) : null,
              ]),
              picked ? el("span", { class: "gb-split-check", text: "✓", "aria-hidden": "true" }) : null,
            ]
          );
          optBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            state.allowChoiceById.set(item.id, opt.decision);
            state.allowMenuItemId = null;
            ctx.renderTop();
          });
          menu.append(optBtn);
        }
        splitWrap.append(menu);
      }
      allowMultiControl = splitWrap;
    } else if (rawAllowOpts.length === 1) {
      const onlyOpt = rawAllowOpts[0];
      allowMultiControl = el("button", {
        type: "button",
        class: "gb-btn-tonal",
        disabled: busy,
        title: onlyOpt.hint || onlyOpt.label,
        text: onlyOpt.label,
      });
      allowMultiControl.addEventListener("click", () => ctx.submitDecision(item, onlyOpt.decision));
    } else {
      allowMultiControl = el("button", {
        type: "button",
        class: "gb-btn-tonal",
        disabled: busy,
        title: "批准本次，并将该项目同类操作设为自动允许（高危项仍需单独确认）",
        text: "允许全部",
      });
      allowMultiControl.addEventListener("click", () => ctx.submitDecision(item, "allow_all"));
    }

    const denyBtn = el("button", {
      type: "button",
      class: "gb-btn-danger",
      disabled: busy,
      text: "拒绝",
    });
    denyBtn.addEventListener("click", () => ctx.submitDecision(item, "deny"));

    inner.append(
      el("div", { class: "gb-apr-foot" }, [
        leftFoot,
        el("div", { class: "gb-apr-actions" }, [allowOnceBtn, allowMultiControl, denyBtn]),
      ])
    );

    return card;
  }

  function renderTri(value, disabled, onPick) {
    const grp = el("div", { class: "gb-tri", role: "radiogroup" });
    for (const o of TRI_OPTIONS) {
      const b = el("button", {
        type: "button",
        class: "gb-tri-btn",
        role: "radio",
        "aria-checked": String(value === o.value),
        "data-v": o.value,
        disabled,
        text: o.label,
      });
      b.addEventListener("click", () => {
        if (!disabled && value !== o.value) onPick(o.value);
      });
      grp.append(b);
    }
    return grp;
  }

  function renderRiskConfirmBox() {
    const req = state.riskConfirm;
    const isLocalAll = req.kind === "auto_all";
    const box = el("div", { class: "gb-risk-confirm", role: "alertdialog", "aria-label": "高风险确认" });
    box.append(
      el("div", { class: "gb-risk-head" }, [
        el("span", { class: "gb-icon-badge", "data-tone": "danger" }, [svgIcon("alert", 14)]),
        el("h4", {
          class: "gb-risk-title",
          text: isLocalAll ? "确认开启「完全放开」？" : "确认开启「自动跳过网页自带确认卡」？",
        }),
      ]),
      el("p", {
        class: "gb-risk-msg",
        text: isLocalAll ? RISK_PROMPT_LOCAL : RISK_PROMPT_CLOUD,
      })
    );

    const checkbox = doc.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = Boolean(req.checked);

    const checkLabel = el(
      "label",
      { class: "gb-risk-check", "data-checked": String(Boolean(req.checked)) },
      [checkbox, el("span", { text: RISK_CHECK_TEXT })]
    );

    const cancelBtn = el("button", { type: "button", class: "gb-btn-ghost", text: "取消" });
    cancelBtn.addEventListener("click", () => {
      state.riskConfirm = null;
      ctx.renderTop();
    });

    const confirmBtn = el("button", {
      type: "button",
      class: "gb-btn-danger-solid",
      disabled: !req.checked,
      text: "确认",
    });
    confirmBtn.addEventListener("click", () => ctx.executeRiskConfirm());

    checkbox.addEventListener("change", () => {
      req.checked = checkbox.checked;
      checkLabel.setAttribute("data-checked", String(req.checked));
      confirmBtn.disabled = !req.checked;
    });

    box.append(checkLabel, el("div", { class: "gb-risk-foot" }, [cancelBtn, confirmBtn]));
    return box;
  }

  function renderWorkspaceAddBox() {
    const formState = state.workspaceAddForm;
    const win = isWindowsPlatform();
    const form = el("form", {
      class: "gb-ws-box",
      role: "dialog",
      "aria-label": "添加工作区",
      novalidate: "novalidate",
    });

    form.append(
      el("div", { class: "gb-ws-head" }, [
        el("div", { class: "gb-ws-head-main" }, [
          el("span", { class: "gb-icon-badge", "data-tone": "cobalt" }, [svgIcon("folder", 14)]),
          el("h4", { class: "gb-ws-title", text: "添加工作区" }),
        ]),
      ]),
      el("p", {
        class: "gb-ws-hint",
        text: "登记本机已有目录后即可在灵动岛切换和配置权限；新工作区默认不自动授予新权限。",
      })
    );

    const pathInput = doc.createElement("input");
    pathInput.type = "text";
    pathInput.className = "gb-ws-input";
    pathInput.name = "workspace-path";
    pathInput.setAttribute("data-field", "workspace-path");
    pathInput.setAttribute("autocomplete", "off");
    pathInput.setAttribute("spellcheck", "false");
    pathInput.placeholder = sampleProjectPath(win);
    pathInput.value = formState.path || "";
    pathInput.disabled = Boolean(formState.submitting);

    const pathRow = el("div", { style: "display:flex;gap:6px;align-items:center;" }, [pathInput]);
    if (typeof transport.pickWorkspaceFolder === "function") {
      pathInput.style.flex = "1 1 auto";
      pathInput.style.minWidth = "0";
      const pickBtn = el("button", {
        type: "button",
        class: "gb-btn-ghost",
        style: "flex-shrink:0;padding:6px 10px;",
        disabled: Boolean(formState.submitting || formState.picking),
        text: formState.picking ? "选择中…" : "选择…",
      });
      pickBtn.addEventListener("click", async () => {
        if (formState.submitting || formState.picking) return;
        formState.picking = true;
        formState.error = "";
        ctx.renderTop();
        try {
          const res = await transport.pickWorkspaceFolder();
          if (ctx.isDestroyed() || !state.workspaceAddForm) return;
          formState.picking = false;
          if (!res?.cancelled && res?.path) {
            formState.path = res.path;
          }
          ctx.renderTop();
        } catch (err) {
          if (ctx.isDestroyed() || !state.workspaceAddForm) return;
          formState.picking = false;
          formState.error = err?.message || "无法打开文件夹选择框，请手动粘贴路径。";
          ctx.renderTop();
        }
      });
      pathRow.append(pickBtn);
    }

    const nameInput = doc.createElement("input");
    nameInput.type = "text";
    nameInput.className = "gb-ws-input";
    nameInput.name = "workspace-name";
    nameInput.setAttribute("data-field", "workspace-name");
    nameInput.setAttribute("autocomplete", "off");
    nameInput.setAttribute("spellcheck", "false");
    nameInput.placeholder = "留空按目录名自动命名";
    nameInput.value = formState.name || "";
    nameInput.disabled = Boolean(formState.submitting);

    const cancelBtn = el("button", {
      type: "button",
      class: "gb-btn-ghost",
      disabled: Boolean(formState.submitting),
      text: "取消",
    });
    cancelBtn.addEventListener("click", () => {
      if (state.workspaceAddForm?.submitting) return;
      state.workspaceAddForm = null;
      ctx.renderAll();
    });

    const submitBtn = el("button", {
      type: "submit",
      class: "gb-btn-primary",
      "data-action": "submit-workspace-add",
      disabled: Boolean(formState.submitting) || !String(formState.path || "").trim(),
      text: formState.submitting ? "添加中…" : "添加工作区",
    });

    const handleFieldKeyDown = (ev) => {
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        if (!state.workspaceAddForm?.submitting) {
          state.workspaceAddForm = null;
          ctx.renderAll();
        }
      } else if (ev.key === "Enter" && !ev.isComposing) {
        ev.stopPropagation();
      }
    };

    pathInput.addEventListener("input", () => {
      formState.path = pathInput.value;
      submitBtn.disabled = Boolean(formState.submitting) || !String(formState.path || "").trim();
    });
    pathInput.addEventListener("keydown", handleFieldKeyDown);

    nameInput.addEventListener("input", () => {
      formState.name = nameInput.value;
    });
    nameInput.addEventListener("keydown", handleFieldKeyDown);

    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      submitWorkspaceAdd();
    });

    form.append(
      el("div", { class: "gb-ws-field" }, [
        el("span", { class: "gb-ws-label", text: "本机目录路径 *" }),
        pathRow,
      ]),
      el("label", { class: "gb-ws-field" }, [
        el("span", { class: "gb-ws-label", text: "工作区名称（可选）" }),
        nameInput,
      ])
    );

    if (formState.error) {
      form.append(el("div", { class: "gb-ws-error", role: "alert", text: formState.error }));
    }

    form.append(el("div", { class: "gb-ws-foot" }, [cancelBtn, submitBtn]));
    return form;
  }

  function renderSetupGuideContent() {
    const dash = state.dashboard;
    const svcReady = !state.transportError && dash?.service?.state === "ready";
    const needsPair = svcReady && dash?.enforcement === "active" && (dash?.connections?.length ?? 0) === 0;
    const isOfflineOnly = !state.transportError && !svcReady;
    const isChromium = transport.browserKind === "chromium";
    const extId = transport.extensionId || "";
    const win = isWindowsPlatform();
    const step1Cmd = formatInstallCommand({ isWindows: win, extId: isChromium ? extId : "" });
    const sampleProj = sampleProjectPath(win);

    let steps;
    let introText;
    let statusHint;

    if (needsPair) {
      const origin = dash?.service?.origin || "";
      const hasPublicOrigin = /^https:\/\//i.test(origin);
      introText = hasPublicOrigin
        ? "本机服务已在线，还差最后一步：将 MCP 地址填入 Gemini 网页并在终端确认配对即可生效。"
        : "本机服务当前以纯本地模式运行（未配置公网 HTTPS 地址，OAuth 授权元数据仍指向本机）。请先停掉当前 serve 进程，再二选一用公网地址重启后再到 Gemini 网页贴入 /mcp 链接。";
      statusHint = hasPublicOrigin
        ? "状态：本机服务在线，等待首次连接配对"
        : "状态：纯本地服务在线（需配置公网 HTTPS 地址才能配对）";
      steps = hasPublicOrigin
        ? [
            {
              num: "1",
              title: "复制本机 MCP 地址并粘贴到 Gemini 网页的 MCP 连接设置",
              cmd: `${origin.replace(/\/$/, "")}/mcp`,
            },
            {
              num: "2",
              title: "按浏览器提示在终端确认配对码，完成后点下方重新检测",
              cmd: "gemini-bridge approve <浏览器显示的配对码>",
            },
          ]
        : [
            {
              num: "1",
              title: "方式 A（推荐免费隧道）：先停掉当前 serve，再启动隧道获取公网 /mcp",
              cmd: "gemini-bridge tunnel",
            },
            {
              num: "2",
              title: "方式 B（自带 HTTPS 反代）：先停掉当前 serve，指定公网域名重启后再填 /mcp",
              cmd: "gemini-bridge serve --origin https://<你的公网域名>",
            },
            {
              num: "3",
              title: "按浏览器提示在终端确认配对码，完成后点下方重新检测",
              cmd: "gemini-bridge approve <浏览器显示的配对码>",
            },
          ];
    } else if (isOfflineOnly) {
      introText =
        "浏览器已识别本机通信助手，但本机服务尚未运行。在终端启动后点击下方「重新检测」即可开始使用。";
      statusHint = "状态：本机服务未响应";
      steps = [
        { num: "1", title: "一键启动本机服务与免费 HTTPS 隧道（推荐）", cmd: "gemini-bridge tunnel" },
        { num: "2", title: "或仅启动纯本机服务（自带 HTTPS 反代时使用）", cmd: "gemini-bridge serve" },
      ];
    } else {
      introText =
        "浏览器插件已就绪！按下面 3 步在电脑终端装好本机服务，即可在 Gemini 网页内实时审批与管控项目权限。";
      statusHint = state.transportError || "状态：未检测到本机助手";
      steps = [
        { num: "1", title: "安装本机服务并注册当前浏览器通信助手", cmd: step1Cmd },
        { num: "2", title: "登记允许 Gemini 访问的项目目录", cmd: `gemini-bridge add ${sampleProj}` },
        { num: "3", title: "同时启动本机服务与免费 HTTPS 隧道，贴入 Gemini", cmd: "gemini-bridge tunnel" },
      ];
    }

    const wrap = el("div", { class: "gb-setup" }, [
      el("p", {
        class: "gb-setup-intro",
        text: introText,
      }),
    ]);

    const list = el("div", { class: "gb-setup-list" });
    for (const s of steps) {
      const copyBtn = el("button", { type: "button", class: "gb-copy-btn", text: "复制" });
      copyBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(s.cmd);
          copyBtn.textContent = "已复制";
          setTimeout(() => {
            copyBtn.textContent = "复制";
          }, 1600);
        } catch {
          ctx.showToast("请手动选中复制命令", "error");
        }
      });
      list.append(
        el("div", { class: "gb-setup-step" }, [
          el("div", { class: "gb-setup-head" }, [
            el("span", { class: "gb-setup-num", text: s.num }),
            el("span", { class: "gb-setup-title", text: s.title }),
          ]),
          el("div", { class: "gb-setup-cmd-row" }, [
            el("code", { class: "gb-setup-cmd", text: s.cmd }),
            copyBtn,
          ]),
        ])
      );
    }
    wrap.append(list);

    const retryBtn = el("button", {
      type: "button",
      class: "gb-btn-primary",
      disabled: state.loading,
      text: state.loading ? "检测中…" : "重新检测连接",
    });
    retryBtn.addEventListener("click", () => ctx.refreshAll(true, false));

    wrap.append(
      el("div", { class: "gb-setup-foot" }, [
        el("span", {
          style: "font-size:11.5px;color:var(--ink-muted);",
          text: statusHint,
        }),
        retryBtn,
      ])
    );
    return wrap;
  }

  function renderDrawer() {
    if (!state.drawerTab) return null;
    const svcReady = !state.transportError && state.dashboard?.service?.state === "ready";
    const needsPair =
      svcReady &&
      state.dashboard?.enforcement === "active" &&
      (state.dashboard?.connections?.length ?? 0) === 0;
    // 若原先打开着安装/配对引导抽屉，重新检测后已在线且已配对，则自动无缝切到权限设置
    if (state.drawerTab === "setup" && svcReady && !needsPair) {
      state.drawerTab = "settings";
    }
    const isSetup = state.drawerTab === "setup";
    const isSettings = state.drawerTab === "settings";
    const drawerTitle = isSetup ? (needsPair ? "配对 Gemini 网页" : "连接本机服务") : isSettings ? "权限设置" : "最近记录";
    const drawer = el("section", {
      class: "gb-drawer",
      role: "dialog",
      "aria-label": drawerTitle,
    });

    const dash = state.dashboard;
    const titleWrap = el("div", { class: "gb-drawer-title" }, [
      svgIcon(isSetup ? "terminal" : isSettings ? "sliders" : "clock", 14),
      el("span", { text: drawerTitle }),
    ]);

    const allowWorkspaceAdd = canAddWorkspace(dash);
    const hasInteractiveProjectMenu = Boolean(
      isSettings &&
        dash &&
        dash.service?.state === "ready" &&
        (dash.projects.length > 1 || (dash.projects.length === 1 && allowWorkspaceAdd))
    );

    if (hasInteractiveProjectMenu) {
      const chev = svgIcon("chevRight", 11, "gb-chev");
      chev.setAttribute("data-open", String(state.projectMenuOpen));
      const activeProj = dash.projects.find((p) => p.id === state.selectedProjectId) || dash.projects[0];
      const activeColorIdx = ctx.chat.getProjectColorIndex?.(activeProj?.id, dash.projects) ?? 0;
      const trigger = el(
        "button",
        {
          type: "button",
          class: "gb-proj-trigger",
          "data-proj-color": String(activeColorIdx),
          "aria-haspopup": "listbox",
          "aria-expanded": String(state.projectMenuOpen),
          "aria-label": allowWorkspaceAdd ? "切换或添加工作区" : "切换项目",
          title: activeProj?.path || activeProj?.id || "",
        },
        [
          el("span", { class: "gb-proj-dot", "data-proj-color": String(activeColorIdx), "aria-hidden": "true" }),
          el("span", { text: ctx.chat.getProjectDisplayName(activeProj) || state.selectedProjectId || "" }),
          chev,
        ]
      );
      trigger.addEventListener("click", () => {
        state.projectMenuOpen = !state.projectMenuOpen;
        ctx.renderTop();
      });

      const wrap = el("div", { class: "gb-select-wrap" }, [trigger]);
      if (state.projectMenuOpen) {
        const menu = el("div", { class: "gb-proj-menu", role: "listbox", "aria-label": "选择工作区" });
        for (const p of dash.projects) {
          const selected = p.id === state.selectedProjectId;
          const dispName = ctx.chat.getProjectDisplayName(p);
          const colorIdx = ctx.chat.getProjectColorIndex?.(p.id, dash.projects) ?? 0;
          const renameBtn = el(
            "button",
            {
              type: "button",
              class: "gb-mini-btn",
              title: "修改显示名称（支持中文）",
              style: "padding:1px 6px;font-size:11px;margin-left:auto;flex-shrink:0;",
              text: "改名",
            }
          );
          renameBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            const input = globalThis.prompt?.(
              `为「${p.path || p.id}」设置显示名称（支持中文，留空恢复默认文件夹名）：`,
              dispName
            );
            if (input === null || input === undefined) return;
            ctx.chat.setProjectAlias(p.id, input);
            ctx.renderAll();
          });
          const item = el(
            "button",
            {
              type: "button",
              class: "gb-proj-item",
              role: "option",
              "aria-selected": String(selected),
              title: p.path || p.id,
            },
            [
              el("span", { class: "gb-proj-item-main" }, [
                el("span", { class: "gb-proj-dot", "data-proj-color": String(colorIdx), "aria-hidden": "true" }),
                el("span", { class: "gb-proj-item-name", text: dispName }),
                p.isDefault ? el("span", { class: "gb-proj-default", text: "默认" }) : null,
              ]),
              renameBtn,
              selected ? el("span", { class: "gb-chip-dot" }) : null,
            ]
          );
          item.addEventListener("click", () => {
            const curPathNow = location.pathname || "/";
            state.selectedProjectId = p.id;
            state.projectMenuOpen = false;
            state.projectMismatchPrompt = null;
            state.riskConfirm = null;
            state.workspaceAddForm = null;
            ctx.chat.setHomeProjectId(p.id);
            if (!isHomeUrlPath(curPathNow)) {
              ctx.chat.bindProjectToChatPath(curPathNow, p.id, { resetInjected: true });
            }
            ctx.syncPolicySelection(true);
            ctx.renderAll();
            const label = ctx.chat.getProjectDisplayName(p);
            ctx.showToast(
              isHomeUrlPath(curPathNow)
                ? `新会话将绑定到「${label}」`
                : `已将当前会话绑定到「${label}」（下条消息生效）`
            );
          });
          menu.append(item);
        }
        if (allowWorkspaceAdd) {
          menu.append(el("div", { class: "gb-proj-sep", role: "separator" }));
          const addItem = el(
            "button",
            {
              type: "button",
              class: "gb-proj-item gb-proj-add",
              "data-action": "open-workspace-add",
            },
            [el("span", { text: "＋ 添加工作区" })]
          );
          addItem.addEventListener("click", () => openWorkspaceAddForm());
          menu.append(addItem);
        }
        wrap.append(menu);
      }
      titleWrap.append(wrap);
    } else if (isSettings && dash && dash.service?.state === "ready" && dash.projects.length === 0 && allowWorkspaceAdd && !state.workspaceAddForm) {
      const addTrigger = el(
        "button",
        {
          type: "button",
          class: "gb-proj-trigger",
          "data-accent": "cobalt",
          "data-action": "open-workspace-add",
          "aria-label": "添加工作区",
        },
        [el("span", { text: "＋ 添加工作区" })]
      );
      addTrigger.addEventListener("click", () => openWorkspaceAddForm());
      titleWrap.append(addTrigger);
    } else if (isSettings && state.selectedProjectId) {
      titleWrap.append(el("span", { class: "gb-chip", text: state.selectedProjectId }));
    }

    const closeBtn = el("button", { type: "button", class: "gb-mini-btn", title: "关闭 (Esc)", "aria-label": "关闭" }, [
      svgIcon("close", 14),
    ]);
    closeBtn.addEventListener("click", () => {
      ctx.closeDrawerWithSmoothIsland();
    });

    drawer.append(el("div", { class: "gb-drawer-head" }, [titleWrap, closeBtn]));
    const body = el("div", { class: "gb-drawer-body" });

    if (isSetup || state.transportError) {
      body.append(renderSetupGuideContent());
    } else if (!dash) {
      body.append(el("div", { class: "gb-empty", text: "读取中…" }));
    } else if (isSettings) {
      const notInstalled = dash.enforcement !== "active";
      if (dash.service?.state !== "ready") {
        body.append(renderSetupGuideContent());
      } else if (state.workspaceAddForm) {
        body.append(renderWorkspaceAddBox());
      } else if (dash.projects.length === 0) {
        if (allowWorkspaceAdd) {
          const addBtn = el(
            "button",
            {
              type: "button",
              class: "gb-btn-primary",
              "data-action": "open-workspace-add",
            },
            [el("span", { text: "＋ 添加工作区" })]
          );
          addBtn.addEventListener("click", () => openWorkspaceAddForm());
          body.append(
            el("div", { class: "gb-empty-box" }, [
              el("div", { class: "gb-empty-title", text: "还没有配置工作区" }),
              el("p", {
                class: "gb-empty-sub",
                text: "添加一个本机已有目录即可开始切换与配置权限；新工作区默认不会自动授予新权限。",
              }),
              addBtn,
            ])
          );
        } else {
          body.append(el("div", { class: "gb-empty", text: `还没有登记项目，请先运行 gemini-bridge add ${sampleProjectPath()}。` }));
        }
      } else if (!notInstalled && dash.connections.length === 0) {
        body.append(renderSetupGuideContent());
      } else if (state.riskConfirm) {
        // 统一的风险勾选确认页（打钩后才可点确认）
        body.append(renderRiskConfirmBox());
      } else {
        const project = dash.projects.find((p) => p.id === state.selectedProjectId) ?? dash.projects[0];
        const installedPlugins = Array.isArray(dash.plugins) ? dash.plugins : [];
        const draft = state.policyDraft;
        const saving = state.policySaveState === "saving";
        const effectivePolicy = state.policyBaseline || draft;
        const summary = describePolicySummary(effectivePolicy, project, installedPlugins);
        const simpleMode = summary.mode;

        // 1. 默认摘要：审批 / 自动放行（完全放开）二选一
        const approveCard = el(
          "button",
          {
            type: "button",
            class: "gb-mode-card",
            role: "radio",
            "aria-checked": String(simpleMode === "approve"),
            disabled: saving,
          },
          [
            el("span", { class: "gb-mode-head" }, [
              el("span", { class: "gb-mode-title" }, [
                el("span", { class: "gb-icon-badge", "data-tone": simpleMode === "approve" ? "cobalt" : "neutral" }, [
                  svgIcon("shield", 13),
                ]),
                "审批",
              ]),
              simpleMode === "approve"
                ? el("span", { class: "gb-chip", "data-tone": "cobalt", text: "已启用" })
                : null,
            ]),
            el("span", {
              class: "gb-mode-desc",
              text: "读取自动放行；修改、任务与高危操作先弹卡片由你确认。",
            }),
          ]
        );
        approveCard.addEventListener("click", () => ctx.applyApproveMode());

        const autoCard = el(
          "button",
          {
            type: "button",
            class: "gb-mode-card",
            role: "radio",
            "aria-checked": String(simpleMode === "auto"),
            "data-auto": "true",
            disabled: saving,
          },
          [
            el("span", { class: "gb-mode-head" }, [
              el("span", { class: "gb-mode-title" }, [
                el("span", { class: "gb-icon-badge", "data-tone": simpleMode === "auto" ? "auto" : "neutral" }, [
                  svgIcon("bolt", 13),
                ]),
                "自动放行（完全放开）",
              ]),
              simpleMode === "auto"
                ? el("span", {
                    class: "gb-chip",
                    "data-tone": state.skipWebConsent ? "auto" : "warn",
                    text: state.skipWebConsent ? "已启用" : "仅本机已放开",
                  })
                : null,
            ]),
            el("span", {
              class: "gb-mode-desc",
              text:
                simpleMode === "auto" && !state.skipWebConsent
                  ? "本机权限已放开，但「自动跳过网页确认」未开启（点击可一并开启）。"
                  : "全部本机权限与网页自带确认卡均自动放行，不再询问。",
            }),
          ]
        );
        autoCard.addEventListener("click", () => {
          if (simpleMode === "auto" && state.skipWebConsent) return;
          state.riskConfirm = { kind: "auto_all", checked: false };
          ctx.renderTop();
        });

        body.append(
          el("div", { class: "gb-mode-grid", role: "radiogroup", "aria-label": "权限模式" }, [
            approveCard,
            autoCard,
          ])
        );

        if (simpleMode === "custom") {
          const summaryText = summary.detail
            ? `当前已生效：${summary.label}（${summary.detail}）`
            : `当前已生效：${summary.label}`;
          body.append(
            el("div", {
              class: "gb-custom-summary",
              "data-elevated": String(Boolean(summary.elevated)),
              text: state.policyDirty ? `${summaryText} · 下方有未保存改动` : summaryText,
            })
          );
        }

        // 2. 摘要区开关：允许单独开启/关闭「自动跳过网页自带确认卡」（开启同样弹统一勾选确认框）
        const skipToggle = el("button", {
          type: "button",
          class: "gb-toggle-pill",
          role: "switch",
          "aria-checked": String(state.skipWebConsent),
          "aria-label": "自动跳过网页自带确认卡",
        });
        skipToggle.addEventListener("click", () => {
          if (state.skipWebConsent) {
            ctx.setSkipWebConsent(false);
            ctx.renderAll();
          } else {
            state.riskConfirm = { kind: "skip_web", checked: false };
            ctx.renderTop();
          }
        });

        body.append(
          el("div", { class: "gb-switch-row", "data-on": String(state.skipWebConsent) }, [
            el("div", { class: "gb-switch-left" }, [
              el("span", { class: "gb-icon-badge", "data-tone": state.skipWebConsent ? "cobalt" : "neutral" }, [
                svgIcon("cloud", 13),
              ]),
              el("div", { class: "gb-switch-info" }, [
                el("div", { class: "gb-switch-title", text: "自动跳过网页自带的权限小卡片" }),
                el("div", {
                  class: "gb-switch-sub",
                  text: "仅对当前本机连接自动点「始终允许」，其他云端应用仍保留网页确认，本机写入和命令仍由本机审批",
                }),
              ]),
            ]),
            skipToggle,
          ])
        );

        if (state.policySaveState === "error") {
          const errRow = el(
            "div",
            { style: "display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;" },
            [el("span", { style: "font-size:12px;color:var(--danger);", text: state.policySaveMessage })]
          );
          if (state.policySaveCode === "revision_conflict") {
            const reloadBtn = el("button", { type: "button", class: "gb-btn-ghost", text: "刷新最新配置" });
            reloadBtn.addEventListener("click", () => ctx.refreshAll(true, false));
            errRow.append(reloadBtn);
          }
          body.append(errRow);
        }

        // 3. 全部细粒度控制默认收起在「更多设置」
        const moreChev = svgIcon("chevRight", 12, "gb-chev");
        moreChev.setAttribute("data-open", String(state.moreSettingsOpen));
        const moreBtn = el(
          "button",
          {
            type: "button",
            class: "gb-more-toggle",
            "aria-expanded": String(state.moreSettingsOpen),
          },
          [
            moreChev,
            el("span", { text: state.moreSettingsOpen ? "收起更多设置" : "更多设置" }),
          ]
        );
        moreBtn.addEventListener("click", () => {
          state.moreSettingsOpen = !state.moreSettingsOpen;
          ctx.renderTop();
        });
        body.append(moreBtn);

        if (state.moreSettingsOpen) {
          const adv = el("div", { class: "gb-advanced-wrap" });

          if (dash.connections.length > 1) {
            const connSel = el("select", { class: "gb-select", "aria-label": "连接身份" });
            for (const c of dash.connections) {
              const opt = el("option", { value: c.id, text: c.label || c.id });
              if (c.id === state.selectedConnectionId) opt.selected = true;
              connSel.append(opt);
            }
            connSel.addEventListener("change", () => {
              state.selectedConnectionId = connSel.value;
              ctx.syncPolicySelection(true);
              ctx.renderAll();
            });
            adv.append(el("div", {}, [el("span", { class: "gb-select-wrap" }, [connSel])]));
          }

          const setField = (k, v) => {
            draft[k] = v;
            state.policyDirty = JSON.stringify(draft) !== state.policyBaseline;
            state.policySaveState = "idle";
            ctx.renderTop();
          };
          const setTask = (taskName, v) => {
            draft.tasks = { ...(draft.tasks ?? {}), [taskName]: v };
            state.policyDirty = JSON.stringify(draft) !== state.policyBaseline;
            state.policySaveState = "idle";
            ctx.renderTop();
          };
          const setPlugin = (permKey, v) => {
            draft.plugins = { ...(draft.plugins ?? {}), [permKey]: v };
            state.policyDirty = JSON.stringify(draft) !== state.policyBaseline;
            state.policySaveState = "idle";
            ctx.renderTop();
          };
          const makeRow = (name, sub, value, onPick, warn = false) =>
            el("div", { class: "gb-prow" }, [
              el("div", { class: "gb-prow-info" }, [
                el("div", { class: "gb-prow-name", text: name }),
                sub ? el("div", { class: warn ? "gb-prow-sub warn" : "gb-prow-sub", text: sub }) : null,
              ]),
              renderTri(value, saving, onPick),
            ]);

          const hasCommandCap = supportsCommandPolicy(dash, draft);
          const removeCmdPrefix = (prefix) => {
            draft.commandAllowPrefixes = sanitizeCommandPrefixes(
              (draft.commandAllowPrefixes ?? []).filter((p) => p !== prefix)
            );
            state.policyDirty = JSON.stringify(draft) !== state.policyBaseline;
            state.policySaveState = "idle";
            ctx.renderTop();
          };
          const leftRows = [
            el("h4", { class: "gb-box-title", text: `细分权限与预设任务 · ${project.path}` }),
            makeRow("读取文件", "查看代码与搜索", draft.read, (v) => setField("read", v)),
            makeRow("修改文件", "补丁与写入（不含删除）", draft.write, (v) => setField("write", v)),
          ];
          if (hasCommandCap) {
            leftRows.push(
              makeRow(
                "运行命令行",
                "以当前系统账号权限执行终端命令（可触及项目外路径）",
                draft.command ?? "deny",
                (v) => setField("command", v),
                draft.command === "allow"
              )
            );
            const prefixes = sanitizeCommandPrefixes(draft.commandAllowPrefixes);
            if (prefixes.length > 0 && draft.command === "ask") {
              leftRows.push(
                el("div", { class: "gb-prefix-bar", "aria-label": "已放行的同类命令" }, [
                  el("span", { class: "gb-prefix-label", text: "已放行同类：" }),
                  ...prefixes.map((prefix) => {
                    const delBtn = el("button", {
                      type: "button",
                      class: "gb-prefix-del",
                      disabled: saving,
                      title: `撤销始终允许 ${prefix}`,
                      "aria-label": `撤销始终允许 ${prefix}`,
                      text: "×",
                    });
                    delBtn.addEventListener("click", () => removeCmdPrefix(prefix));
                    return el("span", { class: "gb-prefix-chip" }, [el("span", { text: prefix }), delBtn]);
                  }),
                ])
              );
            }
          }
          for (const t of project.tasks) {
            leftRows.push(makeRow(`任务 · ${t}`, "", draft.tasks?.[t] ?? "deny", (v) => setTask(t, v)));
          }
          const leftBox = el("div", { class: "gb-box" }, leftRows);

          const rightBox = el("div", { class: "gb-box gb-box-danger" }, [
            el("h4", { class: "gb-box-title", text: "高危操作 · 独立管控" }),
            makeRow("删除文件", "移入回收站仍独立授权", draft.delete, (v) => setField("delete", v)),
            makeRow("Git 推送", "向远端推送提交", draft.push, (v) => setField("push", v)),
            makeRow("电源控制", "影响整台电脑", draft.power, (v) => setField("power", v), true),
          ]);

          adv.append(el("div", { class: "gb-perm-cols" }, [leftBox, rightBox]));

          // 仅当后端加载了可选插件（如 Godot 扩展包）时才动态渲染插件权限分组
          if (installedPlugins.length > 0) {
            const pluginBox = el("div", { class: "gb-box" }, [
              el("h4", { class: "gb-box-title", text: `已安装可选插件 · ${installedPlugins.length}` }),
              ...installedPlugins.map((pl) =>
                makeRow(
                  pl.name || pl.id,
                  pl.description || `插件权限组：${pl.permissionKey}`,
                  draft.plugins?.[pl.permissionKey] ?? "deny",
                  (v) => setPlugin(pl.permissionKey, v),
                  pl.risk === "high"
                )
              ),
            ]);
            adv.append(pluginBox);
          }

          const footActions = el("div", { class: "gb-apr-actions" });
          if (state.policyDirty && !saving) {
            const resetBtn = el("button", { type: "button", class: "gb-btn-ghost", text: "还原" });
            resetBtn.addEventListener("click", () => {
              state.policyDraft = JSON.parse(state.policyBaseline);
              state.policyDirty = false;
              ctx.renderTop();
            });
            footActions.append(resetBtn);
          }
          const saveBtn = el("button", {
            type: "button",
            class: "gb-btn-primary",
            disabled: notInstalled || saving || !state.policyDirty,
            text: notInstalled ? "后端未接入" : saving ? "保存中…" : "保存细分设置",
          });
          saveBtn.addEventListener("click", () => ctx.savePolicyObject(state.policyDraft));
          footActions.append(saveBtn);

          adv.append(
            el("div", { class: "gb-perm-foot" }, [
              el("span", {
                style: "font-size:11.5px;color:var(--ink-muted);",
                text: notInstalled
                  ? "后端未接入权限拦截（仅预览）"
                  : state.policyDirty
                    ? "有未保存改动"
                    : `版本 v${state.policyRevision}`,
              }),
              footActions,
            ])
          );

          // Gemini 网页 @ 菜单挂载的目标连接名称（供「激活工具」按钮精准选中）
          const connInput = el("input", {
            type: "text",
            class: "gb-ws-input",
            value: state.connectorNameDraft,
            placeholder: `默认：${defaultConnectorName}`,
            "aria-label": "Gemini 网页连接名称",
            "data-field": "connector-name",
          });
          connInput.addEventListener("input", () => {
            state.connectorNameDraft = connInput.value;
          });
          const saveConnectorName = () => {
            const next = normalizeConnectorName(connInput.value);
            ctx.setConnectorName(next);
            ctx.showToast(`已保存连接名「${ctx.effectiveConnectorName()}」`, "ok");
            ctx.renderAll();
          };
          connInput.addEventListener("keydown", (ev) => {
            if (ev.key === "Enter") {
              ev.preventDefault();
              saveConnectorName();
            }
          });
          const connSaveBtn = el("button", {
            type: "button",
            class: "gb-btn-ghost",
            "data-action": "save-connector-name",
            text: "保存",
          });
          connSaveBtn.addEventListener("click", saveConnectorName);

          const connectorBox = el("div", { class: "gb-box", "data-section": "connector-name" }, [
            el("h4", { class: "gb-box-title", text: "网页一键激活 · Gemini 连接名称" }),
            el("div", { class: "gb-connector-inline-form" }, [connInput, connSaveBtn]),
            el("div", {
              style: "font-size:11.5px;color:var(--ink-muted);margin-top:6px;line-height:1.45;",
              text: `点击灵动岛「激活工具」时在 @ 菜单中自动选中该连接（留空则默认「${defaultConnectorName}」，仅单个自定义连接时也可自动识别）。`,
            }),
          ]);
          adv.append(connectorBox);

          body.append(adv);
        }
      }
    } else {
      if (state.activities.length === 0) {
        body.append(el("div", { class: "gb-empty", text: "暂无操作记录。" }));
      } else {
        for (const a of state.activities) {
          const meta = STATUS_META[a.status] ?? { label: a.status, tone: "neutral" };
          const row = el("div", { class: "gb-list-row" }, [
            el("div", { class: "gb-list-head" }, [
              el("strong", { text: formatAction(a.action, a.actionLabel) }),
              el("span", { class: "gb-chip", "data-tone": meta.tone, text: meta.label }),
            ]),
            el("div", {
              style: "font-size:11.5px;color:var(--ink-muted);margin-bottom:3px;",
              text: `${a.projectId || ""} · ${formatTime(a.createdAt)}`.replace(/^ · /, ""),
            }),
            el("div", { style: "font-size:12.5px;color:var(--ink-sec);", text: a.summary || "" }),
          ]);
          if (a.log) {
            const det = el("details", { class: "gb-log-details", open: state.expandedLogIds.has(a.id) }, [
              el("summary", { text: "查看日志" }),
              el("pre", { class: "gb-log-pre", text: a.log }),
            ]);
            det.addEventListener("toggle", () => {
              if (det.open) state.expandedLogIds.add(a.id);
              else state.expandedLogIds.delete(a.id);
            });
            row.append(det);
          }
          body.append(row);
        }
        if (state.activityNextCursor) {
          const moreBtn = el("button", {
            type: "button",
            class: "gb-btn-ghost",
            disabled: state.loadingMoreActivity,
            text: state.loadingMoreActivity ? "加载中…" : "加载更早记录",
          });
          moreBtn.addEventListener("click", async () => {
            state.loadingMoreActivity = true;
            ctx.renderTop();
            try {
              const res = await transport.listActivity(state.activityNextCursor);
              const seen = new Set(state.activities.map((x) => x.id));
              for (const x of res.items ?? []) {
                if (!seen.has(x.id)) state.activities.push(x);
              }
              state.activityNextCursor = res.nextCursor ?? null;
            } catch (err) {
              ctx.showToast(err?.message || "加载失败", "error");
            } finally {
              state.loadingMoreActivity = false;
              ctx.renderTop();
            }
          });
          body.append(el("div", { style: "text-align:center;margin-top:4px;" }, [moreBtn]));
        }
      }
    }

    drawer.append(body);
    return drawer;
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

  function dispatchRealisticButtonClick(targetBtn) {
    if (!targetBtn) return;
    let cx = 1;
    let cy = 1;
    try {
      const rect = targetBtn.getBoundingClientRect?.();
      if (rect && rect.width > 0 && rect.height > 0) {
        cx = Math.round(rect.left + rect.width / 2);
        cy = Math.round(rect.top + rect.height / 2);
      }
    } catch {}
    if (typeof targetBtn.focus === "function") {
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

  function safeClickHiddenCardButton(card, targetBtn) {
    const hostEl = card.hideEl || card.cardEl;
    const wasHidden = Boolean(hostEl && hostEl.getAttribute("data-gb-hijacked") === "1");
    if (hostEl) {
      hostEl.setAttribute("data-gb-hijacked", "clicking");
      // 解除 display:none 后先触发同步布局，确保视口内盒模型就绪再派发点击
      void hostEl.offsetHeight;
    }
    dispatchRealisticButtonClick(targetBtn);
    if (wasHidden && hostEl && typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => {
        if (ctx.isDestroyed?.()) return;
        requestAnimationFrame(() => {
          if (ctx.isDestroyed?.()) return;
          if (hostEl.getAttribute("data-gb-hijacked") === "clicking" && isButtonStillActionable(targetBtn)) {
            dispatchRealisticButtonClick(targetBtn);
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
    const subText =
      cardData.detailText ||
      "放行后由本机服务按规则执行或发起二次审批。";
    cmdBox.append(el("p", { class: "gb-cmd-impact", text: subText }));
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

  function renderConnectorPickerCard() {
    const picker = state.connectorPicker;
    if (!picker) return null;

    const closeBtn = el("button", { type: "button", class: "gb-mini-btn", title: "关闭 (Esc)", "aria-label": "关闭" }, [
      svgIcon("close", 14),
    ]);
    closeBtn.addEventListener("click", () => {
      state.connectorPicker = null;
      ctx.renderAll();
    });

    const card = el("div", { class: "gb-connector-picker", "data-card": "connector-picker" }, [
      el("div", { class: "gb-connector-picker-head" }, [
        el("span", { class: "gb-connector-picker-title" }, [
          svgIcon("plug", 14),
          el("span", {
            text: picker.candidates.length > 0 ? "选择要激活的 Gemini 连接" : "核对 Gemini 连接名称",
          }),
        ]),
        closeBtn,
      ]),
    ]);

    if (picker.error) {
      card.append(el("p", { class: "gb-connector-picker-sub", style: "color:var(--warn);", text: picker.error }));
    } else {
      card.append(
        el("p", {
          class: "gb-connector-picker-sub",
          text: "在 @ 菜单中发现了多个自定义连接，点选一次即可记住并在以后一键激活：",
        })
      );
    }

    if (picker.candidates.length > 0) {
      const chips = el("div", { class: "gb-connector-chips" });
      for (const name of picker.candidates) {
        const chipBtn = el("button", {
          type: "button",
          class: "gb-connector-chip",
          "data-connector-choice": name,
          text: name,
        });
        chipBtn.addEventListener("click", () => {
          ctx.setConnectorName(name);
          ctx.triggerActivateConnector(name);
        });
        chips.append(chipBtn);
      }
      card.append(chips);
    }

    const input = el("input", {
      type: "text",
      class: "gb-ws-input",
      value: picker.draft ?? ctx.effectiveConnectorName(),
      placeholder: `输入你在 Gemini 中起的名字（默认 ${defaultConnectorName}）`,
      "aria-label": "自定义连接名称",
      "data-field": "connector-picker-name",
    });
    input.addEventListener("input", () => {
      if (state.connectorPicker) state.connectorPicker.draft = input.value;
    });
    const applyCustom = () => {
      const next = normalizeConnectorName(input.value);
      ctx.setConnectorName(next);
      ctx.triggerActivateConnector(ctx.effectiveConnectorName());
    };
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        applyCustom();
      }
    });
    const confirmBtn = el("button", {
      type: "button",
      class: "gb-btn-primary",
      "data-action": "confirm-connector-name",
      text: "保存并激活",
    });
    confirmBtn.addEventListener("click", applyCustom);
    card.append(el("div", { class: "gb-connector-inline-form" }, [input, confirmBtn]));
    return card;
  }

  function renderQuickProjectMenu() {
    if (!state.quickProjMenuOpen || state.drawerTab) return null;
    const dash = state.dashboard;
    if (!dash || !Array.isArray(dash.projects) || dash.projects.length === 0) return null;
    const proj = dash.projects.find((p) => p.id === state.selectedProjectId);
    const summary = describePolicySummary(state.policyBaseline || state.policyDraft, proj, dash.plugins ?? []);
    const qMenu = el("div", {
      class: "gb-proj-menu",
      role: "listbox",
      "aria-label": "快速切换项目",
      style: "position:static;align-self:flex-end;min-width:220px;max-width:290px;pointer-events:auto;",
    });
    for (const p of dash.projects) {
      const selected = p.id === state.selectedProjectId;
      const dispName = ctx.chat.getProjectDisplayName(p);
      const colorIdx = ctx.chat.getProjectColorIndex?.(p.id, dash.projects) ?? 0;
      const pItem = el(
        "button",
        {
          type: "button",
          class: "gb-proj-item",
          role: "option",
          "aria-selected": String(selected),
          title: `${p.path || p.id}（右键可修改显示名称）`,
        },
        [
          el("span", { class: "gb-proj-item-main" }, [
            el("span", { class: "gb-proj-dot", "data-proj-color": String(colorIdx), "aria-hidden": "true" }),
            el("span", { class: "gb-proj-item-name", text: dispName }),
            p.isDefault ? el("span", { class: "gb-proj-default", text: "默认" }) : null,
          ]),
          selected ? el("span", { class: "gb-chip-dot" }) : null,
        ]
      );
      pItem.addEventListener("contextmenu", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const input = globalThis.prompt?.(
          `为「${p.path || p.id}」设置显示名称（支持中文，留空恢复默认文件夹名）：`,
          dispName
        );
        if (input === null || input === undefined) return;
        ctx.chat.setProjectAlias(p.id, input);
        ctx.renderAll();
      });
      pItem.addEventListener("click", () => {
        const curPathNow = location.pathname || "/";
        state.selectedProjectId = p.id;
        state.quickProjMenuOpen = false;
        state.projectMismatchPrompt = null;
        state.riskConfirm = null;
        state.workspaceAddForm = null;
        ctx.chat.setHomeProjectId(p.id);
        if (!isHomeUrlPath(curPathNow)) {
          ctx.chat.bindProjectToChatPath(curPathNow, p.id, { resetInjected: true });
        }
        ctx.syncPolicySelection(true);
        ctx.renderAll();
        ctx.showToast(
          isHomeUrlPath(curPathNow)
            ? `新会话将绑定到「${dispName}」`
            : `已将当前会话绑定到「${dispName}」（下条消息生效）`
        );
      });
      qMenu.append(pItem);
    }
    qMenu.append(el("div", { class: "gb-proj-sep", role: "separator" }));
    const openSettingsItem = el(
      "button",
      {
        type: "button",
        class: "gb-proj-item",
      },
      [
        el("span", { style: "display:inline-flex;align-items:center;gap:6px;" }, [
          svgIcon("sliders", 13),
          el("span", { text: `权限设置（${summary.barLabel}）` }),
        ]),
      ]
    );
    openSettingsItem.addEventListener("click", () => {
      state.quickProjMenuOpen = false;
      ctx.openOrToggleDrawer("settings", false);
    });
    qMenu.append(openSettingsItem);
    return qMenu;
  }

  function renderProjectMismatchCard() {
    const prompt = state.projectMismatchPrompt;
    const dash = state.dashboard;
    if (!prompt || !dash || !Array.isArray(dash.projects)) return null;
    const currentProj = dash.projects.find((p) => p.id === prompt.currentProjectId);
    const currentName = ctx.chat.getProjectDisplayName(currentProj) || prompt.currentProjectId;
    const matchedProjects = (prompt.matchedProjectIds || [])
      .map((id) => dash.projects.find((p) => p.id === id))
      .filter(Boolean);
    if (matchedProjects.length === 0) return null;

    const matchedNames = matchedProjects.map((p) => `「${ctx.chat.getProjectDisplayName(p) || p.id}」`).join(" / ");
    const firstToken = prompt.matchedTokens?.[0] ? String(prompt.matchedTokens[0]) : "";
    const reasonText = prompt.reason === "path" ? "命中了本地路径" : "提到了项目名/关键词";

    const card = el("div", {
      class: "gb-mismatch-card",
      role: "alertdialog",
      "aria-label": "确认当前项目是否选错",
    });

    const closeBtn = el(
      "button",
      { type: "button", class: "gb-mini-btn", title: "取消发送并返回编辑", "aria-label": "取消" },
      [svgIcon("close", 13)]
    );
    closeBtn.addEventListener("click", () => {
      state.projectMismatchPrompt = null;
      ctx.renderAll();
    });

    card.append(
      el("div", { class: "gb-mismatch-head" }, [
        el("div", { class: "gb-mismatch-title" }, [
          svgIcon("alert", 15),
          el("span", { text: "检测到可能选错项目，已暂缓发送" }),
        ]),
        closeBtn,
      ])
    );

    const descChildren = [
      "当前项目为「",
      el("strong", { text: currentName }),
      `」，但你的消息${reasonText}，似乎指向 `,
      el("strong", { text: matchedNames }),
    ];
    if (firstToken) {
      descChildren.push("（", el("span", { class: "gb-mismatch-token", text: firstToken }), "）");
    }
    descChildren.push("。请确认后再发：");
    card.append(el("p", { class: "gb-mismatch-desc" }, descChildren));

    const actions = el("div", { class: "gb-mismatch-actions" });
    for (const mp of matchedProjects.slice(0, 2)) {
      const mpName = ctx.chat.getProjectDisplayName(mp) || mp.id;
      const colorIdx = ctx.chat.getProjectColorIndex?.(mp.id, dash.projects) ?? 0;
      const switchBtn = el(
        "button",
        {
          type: "button",
          class: "gb-mismatch-btn-primary",
          "data-action": "mismatch-switch-send",
          "data-project-id": mp.id,
        },
        [
          el("span", { class: "gb-proj-dot", "data-proj-color": String(colorIdx), "aria-hidden": "true" }),
          el("span", { text: `切换到「${mpName}」并发送` }),
        ]
      );
      switchBtn.addEventListener("click", () => ctx.confirmProjectMismatchSwitch?.(mp.id));
      actions.append(switchBtn);
    }

    const keepBtn = el(
      "button",
      {
        type: "button",
        class: "gb-mismatch-btn-sec",
        "data-action": "mismatch-keep-send",
      },
      [el("span", { text: `仍用「${currentName}」发送` })]
    );
    keepBtn.addEventListener("click", () => ctx.confirmProjectMismatchKeepCurrent?.());
    actions.append(keepBtn);

    const cancelBtn = el(
      "button",
      {
        type: "button",
        class: "gb-mismatch-btn-sec",
        "data-action": "mismatch-cancel",
      },
      [el("span", { text: "取消" })]
    );
    cancelBtn.addEventListener("click", () => {
      state.projectMismatchPrompt = null;
      ctx.renderAll();
    });
    actions.append(cancelBtn);

    card.append(actions);
    return card;
  }

  function formatRecentAlert(item) {
    if (!item || (item.status !== "denied" && item.status !== "failed")) return null;
    const ts = item.createdAt ? Date.parse(item.createdAt) : NaN;
    if (!Number.isFinite(ts) || Date.now() - ts > 30000) return null;
    const detail = `${item.summary || ""} ${item.log || ""}`.toLowerCase();
    // 局部补丁匹配/哈希校验属于模型可自行重试的瞬时误差，不在控制栏亮红灯打扰用户
    if (
      detail.includes("old_text does not match") ||
      detail.includes("old_text is ambiguous") ||
      detail.includes("stale sha256")
    ) {
      return null;
    }
    if (detail.includes("lacks permission") || detail.includes("无权限")) {
      return { text: "当前连接无权限", drawer: "settings" };
    }
    if (detail.includes("winerror 5") || detail.includes("拒绝访问")) {
      return { text: "命令执行被拒绝", drawer: "records" };
    }
    if (detail.includes("winerror 2") || detail.includes("找不到指定")) {
      return { text: "路径或父目录不存在", drawer: "records" };
    }
    return { text: "工具调用失败", drawer: "records" };
  }

  return {
    canAddWorkspace,
    openWorkspaceAddForm,
    submitWorkspaceAdd,
    renderApprovalCard,
    renderRiskConfirmBox,
    renderWorkspaceAddBox,
    renderDrawer,
    syncHijackedCards,
    isButtonStillActionable,
    safeClickHiddenCardButton,
    actOnWebConsentCard,
    renderWebConsentCard,
    renderConnectorPickerCard,
    renderQuickProjectMenu,
    renderProjectMismatchCard,
    formatRecentAlert,
    destroy: () => {
      for (const id of pendingTimers) clearTimeout(id);
      pendingTimers.clear();
    },
  };
}
