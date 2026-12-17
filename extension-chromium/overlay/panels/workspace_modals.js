import { el, isWindowsPlatform, sampleProjectPath } from "../../renderers.js";
import { RISK_CHECK_TEXT, RISK_PROMPT_CLOUD, RISK_PROMPT_LOCAL, svgIcon } from "../styles.js";
import { buildPresetPolicy, isHomeUrlPath, supportsCommandPolicy } from "../dom_helpers.js";
import { normalizeConnectorName } from "../connector.js";

export function createWorkspaceModalsPanel(ctx) {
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
      if (ctx.isDestroyed?.()) return;
      const nextId = typeof added?.id === "string" && added.id ? added.id : "";
      if (nextId) state.selectedProjectId = nextId;
      state.workspaceAddForm = null;
      state.projectMenuOpen = false;
      state.riskConfirm = null;
      await ctx.refreshAll(true, false);
      if (ctx.isDestroyed?.()) return;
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
        if (initializedAny && !ctx.isDestroyed?.()) {
          await ctx.refreshAll(true, false);
        }
      }
      if (ctx.isDestroyed?.()) return;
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
      if (ctx.isDestroyed?.()) return;
      if (state.workspaceAddForm) {
        state.workspaceAddForm.submitting = false;
        state.workspaceAddForm.error = err?.message || "添加工作区失败，请检查目录路径后重试。";
        ctx.renderTop();
      }
    }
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
          if (ctx.isDestroyed?.() || !state.workspaceAddForm) return;
          formState.picking = false;
          if (!res?.cancelled && res?.path) {
            formState.path = res.path;
          }
          ctx.renderTop();
        } catch (err) {
          if (ctx.isDestroyed?.() || !state.workspaceAddForm) return;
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
          el("span", { text: picker.candidates.length > 0 ? "选择要激活的 Gemini 连接" : "核对 Gemini 连接名称" }),
        ]),
        closeBtn,
      ]),
    ]);

    card.append(
      picker.error
        ? el("p", { class: "gb-connector-picker-sub", style: "color:var(--warn);", text: picker.error })
        : el("p", { class: "gb-connector-picker-sub", text: "在 @ 菜单中发现了多个自定义连接，点选一次即可记住并在以后一键激活：" })
    );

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

    const card = el("div", { class: "gb-mismatch-card", role: "alertdialog", "aria-label": "确认当前项目是否选错" });
    const closeBtn = el("button", { type: "button", class: "gb-mini-btn", title: "取消发送并返回编辑", "aria-label": "取消" }, [
      svgIcon("close", 13),
    ]);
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
    if (firstToken) descChildren.push("（", el("span", { class: "gb-mismatch-token", text: firstToken }), "）");
    descChildren.push("。请确认后再发：");
    card.append(el("p", { class: "gb-mismatch-desc" }, descChildren));

    const actions = el("div", { class: "gb-mismatch-actions" });
    for (const mp of matchedProjects.slice(0, 2)) {
      const mpName = ctx.chat.getProjectDisplayName(mp) || mp.id;
      const colorIdx = ctx.chat.getProjectColorIndex?.(mp.id, dash.projects) ?? 0;
      const switchBtn = el(
        "button",
        { type: "button", class: "gb-mismatch-btn-primary", "data-action": "mismatch-switch-send", "data-project-id": mp.id },
        [
          el("span", { class: "gb-proj-dot", "data-proj-color": String(colorIdx), "aria-hidden": "true" }),
          el("span", { text: `切换到「${mpName}」并发送` }),
        ]
      );
      switchBtn.addEventListener("click", () => ctx.confirmProjectMismatchSwitch?.(mp.id));
      actions.append(switchBtn);
    }

    const keepBtn = el("button", { type: "button", class: "gb-mismatch-btn-sec", "data-action": "mismatch-keep-send" }, [
      el("span", { text: `仍用「${currentName}」发送` }),
    ]);
    keepBtn.addEventListener("click", () => ctx.confirmProjectMismatchKeepCurrent?.());
    actions.append(keepBtn);

    const cancelBtn = el("button", { type: "button", class: "gb-mismatch-btn-sec", "data-action": "mismatch-cancel" }, [
      el("span", { text: "取消" }),
    ]);
    cancelBtn.addEventListener("click", () => {
      state.projectMismatchPrompt = null;
      ctx.renderAll();
    });
    actions.append(cancelBtn);

    card.append(actions);
    return card;
  }

  return {
    canAddWorkspace,
    openWorkspaceAddForm,
    submitWorkspaceAdd,
    renderRiskConfirmBox,
    renderWorkspaceAddBox,
    renderConnectorPickerCard,
    renderProjectMismatchCard,
  };
}
