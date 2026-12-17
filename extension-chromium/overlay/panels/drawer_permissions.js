import { describePolicySummary, el } from "../../renderers.js";
import { SESSION_MODE_OPTIONS, TRI_OPTIONS, svgIcon } from "../styles.js";
import { sanitizeCommandPrefixes, supportsCommandPolicy } from "../dom_helpers.js";
import { normalizeConnectorName } from "../connector.js";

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

export function createDrawerPermissionsPanel(ctx) {
  const { state, defaultConnectorName } = ctx;

  function renderPermissionsTab(body, { dash, notInstalled }) {
    const project = dash.projects.find((p) => p.id === state.selectedProjectId) ?? dash.projects[0];
    const installedPlugins = Array.isArray(dash.plugins) ? dash.plugins : [];
    const draft = state.policyDraft;
    const saving = state.policySaveState === "saving";
    const effectivePolicy = state.policyBaseline || draft;
    const summary = describePolicySummary(effectivePolicy, project, installedPlugins);
    const simpleMode = summary.mode;

    // 0. 单会话模式收紧（仅在 /app/<id> 且后端支持 sessionModes 时显示）
    const normSessionPath = ctx.chat.getNormalizedSessionPath?.(location.pathname || "/") || "";
    if (dash.capabilities?.sessionModes && normSessionPath) {
      const curSessionMode = ctx.chat.getSessionModeForPath?.(normSessionPath) || "inherit";
      const curTicket = ctx.chat.getSessionTicketForPath?.(normSessionPath) || "";
      const seg4 = el("div", { class: "gb-seg4", role: "radiogroup", "aria-label": "当前会话模式" });
      for (const opt of SESSION_MODE_OPTIONS) {
        const btn = el("button", {
          type: "button",
          class: "gb-seg4-btn",
          role: "radio",
          "aria-checked": String(curSessionMode === opt.value),
          "data-mode": opt.value,
          disabled: Boolean(state.settingSessionMode),
          text: opt.label,
        });
        btn.addEventListener("click", () => {
          if (!state.settingSessionMode && curSessionMode !== opt.value) {
            ctx.setCurrentSessionMode?.(opt.value);
          }
        });
        seg4.append(btn);
      }
      body.append(
        el("div", { class: "gb-session-box", "data-section": "session-mode" }, [
          el("div", { class: "gb-session-head" }, [
            el("span", { class: "gb-session-title", text: "当前会话模式（仅收紧本标签页）" }),
            curTicket ? el("span", { class: "gb-session-ticket", text: curTicket }) : null,
          ]),
          seg4,
        ])
      );
    }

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

    // 2. 摘要区开关：允许单独开启/关闭「自动跳过网页自带确认卡」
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

    if (!state.moreSettingsOpen) return;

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

    const markDraftDirty = () => {
      state.policyDirty = JSON.stringify(draft) !== state.policyBaseline;
      state.policySaveState = "idle";
      ctx.renderTop();
    };
    const setField = (k, v) => {
      draft[k] = v;
      markDraftDirty();
    };
    const setTask = (taskName, v) => {
      draft.tasks = { ...(draft.tasks ?? {}), [taskName]: v };
      markDraftDirty();
    };
    const setPlugin = (permKey, v) => {
      draft.plugins = { ...(draft.plugins ?? {}), [permKey]: v };
      markDraftDirty();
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
      markDraftDirty();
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

    adv.append(
      el("div", { class: "gb-box", "data-section": "connector-name" }, [
        el("h4", { class: "gb-box-title", text: "网页一键激活 · Gemini 连接名称" }),
        el("div", { class: "gb-connector-inline-form" }, [connInput, connSaveBtn]),
        el("div", {
          style: "font-size:11.5px;color:var(--ink-muted);margin-top:6px;line-height:1.45;",
          text: `点击灵动岛「激活工具」时在 @ 菜单中自动选中该连接（留空则默认「${defaultConnectorName}」，仅单个自定义连接时也可自动识别）。`,
        }),
      ])
    );

    body.append(adv);
  }

  return { renderPermissionsTab };
}
