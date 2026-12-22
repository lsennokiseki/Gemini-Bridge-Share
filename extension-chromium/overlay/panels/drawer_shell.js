import {
  el,
  formatAction,
  formatInstallCommand,
  formatTime,
  isWindowsPlatform,
  sampleProjectPath,
} from "../../renderers.js";
import { NOTE_STATUS_META, STATUS_META, svgIcon } from "../styles.js";
import { isHomeUrlPath } from "../dom_helpers.js";

export function createDrawerShellPanel(ctx, panels) {
  const { transport, doc, state } = ctx;

  function renderSetupGuideContent() {
    const dash = state.dashboard;
    const svcReady = !state.transportError && dash?.service?.state === "ready";
    const needsPair = svcReady && dash?.enforcement === "active" && (dash?.connections?.length ?? 0) === 0;
    const isOfflineOnly = !state.transportError && !svcReady;
    const isChromium = transport.browserKind === "chromium";
    const win = isWindowsPlatform();
    const step1Cmd = formatInstallCommand({ isWindows: win, extId: isChromium ? transport.extensionId || "" : "" });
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
            { num: "1", title: "复制本机 MCP 地址并粘贴到 Gemini 网页的 MCP 连接设置", cmd: `${origin.replace(/\/$/, "")}/mcp` },
            { num: "2", title: "按浏览器提示在终端确认配对码，完成后点下方重新检测", cmd: "gemini-bridge approve <浏览器显示的配对码>" },
          ]
        : [
            { num: "1", title: "方式 A（推荐免费隧道）：先停掉当前 serve，再启动隧道获取公网 /mcp", cmd: "gemini-bridge tunnel" },
            { num: "2", title: "方式 B（自带 HTTPS 反代）：先停掉当前 serve，指定公网域名重启后再填 /mcp", cmd: "gemini-bridge serve --origin https://<你的公网域名>" },
            { num: "3", title: "按浏览器提示在终端确认配对码，完成后点下方重新检测", cmd: "gemini-bridge approve <浏览器显示的配对码>" },
          ];
    } else if (isOfflineOnly) {
      introText = "浏览器已识别本机通信助手，但本机服务尚未运行。在终端启动后点击下方「重新检测」即可开始使用。";
      statusHint = "状态：本机服务未响应";
      steps = [
        { num: "1", title: "一键启动本机服务与免费 HTTPS 隧道（推荐）", cmd: "gemini-bridge tunnel" },
        { num: "2", title: "或仅启动纯本机服务（自带 HTTPS 反代时使用）", cmd: "gemini-bridge serve" },
      ];
    } else {
      introText = "浏览器插件已就绪！按下面 3 步在电脑终端装好本机服务，即可在 Gemini 网页内实时审批与管控项目权限。";
      statusHint = state.transportError || "状态：未检测到本机助手";
      steps = [
        { num: "1", title: "安装本机服务并注册当前浏览器通信助手", cmd: step1Cmd },
        { num: "2", title: "登记允许 Gemini 访问的项目目录", cmd: `gemini-bridge add ${sampleProj}` },
        { num: "3", title: "同时启动本机服务与免费 HTTPS 隧道，贴入 Gemini", cmd: "gemini-bridge tunnel" },
      ];
    }

    const wrap = el("div", { class: "gb-setup" }, [el("p", { class: "gb-setup-intro", text: introText })]);
    const list = el("div", { class: "gb-setup-list" });
    for (const s of steps) {
      const copyBtn = el("button", { type: "button", class: "gb-copy-btn", text: "复制" });
      copyBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(s.cmd);
          copyBtn.textContent = "已复制";
          setTimeout(() => { copyBtn.textContent = "复制"; }, 1600);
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
          el("div", { class: "gb-setup-cmd-row" }, [el("code", { class: "gb-setup-cmd", text: s.cmd }), copyBtn]),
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
        el("span", { style: "font-size:11.5px;color:var(--ink-muted);", text: statusHint }),
        retryBtn,
      ])
    );
    return wrap;
  }

  function renderNotesTab(body, dash) {
    const normSessionPath = ctx.chat.getNormalizedSessionPath?.(location.pathname || "/") || "";
    const canSessionScope = Boolean(normSessionPath && dash.connections?.length > 0);
    const draftMode = state.noteDraftMode === "steer" ? "steer" : "note";
    const draftScope = state.noteDraftScope === "global" || !canSessionScope ? "global" : "session";
    const draftText = String(state.noteDraftText ?? "");
    const submitting = Boolean(state.submittingNote);

    const textarea = doc.createElement("textarea");
    textarea.className = "gb-notes-textarea";
    textarea.maxLength = 2000;
    textarea.rows = 3;
    textarea.setAttribute("data-field", "note-text");
    textarea.placeholder =
      draftMode === "steer"
        ? "输入转向指令：下一次写入或命令将被叫停，并要求模型立即改按新指令执行…"
        : "输入补充说明：将在模型下次工具调用返回时一并附带给模型…";
    textarea.value = draftText;
    textarea.disabled = submitting;

    const submitBtn = el("button", {
      type: "button",
      class: "gb-btn-primary",
      "data-action": "submit-note",
      disabled: submitting || !draftText.trim(),
      text: submitting ? "发送中…" : draftMode === "steer" ? "发送转向" : "发送补充",
    });
    submitBtn.addEventListener("click", () => ctx.submitOwnerNote?.());
    textarea.addEventListener("input", () => {
      state.noteDraftText = textarea.value;
      submitBtn.disabled = Boolean(state.submittingNote) || !textarea.value.trim();
    });
    textarea.addEventListener("keydown", (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter" && !ev.isComposing) {
        ev.preventDefault();
        ev.stopPropagation();
        if (!state.submittingNote && String(state.noteDraftText || "").trim()) ctx.submitOwnerNote?.();
      }
    });

    const makeSegGroup = (label, options, curVal, attrName, onPick) => {
      const grp = el("div", { class: "gb-notes-seg", role: "radiogroup", "aria-label": label });
      for (const [val, text, disabled = false, title = ""] of options) {
        const btn = el("button", {
          type: "button",
          class: "gb-notes-seg-btn",
          role: "radio",
          "aria-checked": String(curVal === val),
          [attrName]: val,
          disabled: submitting || disabled,
          title,
          text,
        });
        btn.addEventListener("click", () => {
          if (!disabled) {
            onPick(val);
            ctx.renderTop();
          }
        });
        grp.append(btn);
      }
      return grp;
    };

    const modeSeg = makeSegGroup("留言类型", [["note", "补充 note"], ["steer", "转向 steer"]], draftMode, "data-v", (v) => {
      state.noteDraftMode = v;
    });
    const scopeSeg = makeSegGroup(
      "作用范围",
      [
        ["session", "本会话", !canSessionScope, canSessionScope ? "" : "请先进入具体会话页 (/app/...) 且完成连接配对"],
        ["global", "全局", false, ""],
      ],
      draftScope,
      "data-scope",
      (v) => { state.noteDraftScope = v; }
    );

    body.append(
      el("div", { class: "gb-notes-form", "data-section": "notes-composer" }, [
        textarea,
        el("div", { class: "gb-notes-controls" }, [el("div", { class: "gb-notes-seg-group" }, [modeSeg, scopeSeg]), submitBtn]),
        el("div", {
          class: "gb-notes-hint",
          text:
            draftMode === "steer"
              ? "转向会在下一次写入/命令执行前叫停并通知模型（只读工具随结果返回），30 分钟内有效。"
              : "补充会在模型下一次调用任意本机工具返回时附带送达，30 分钟内有效（按 Ctrl+Enter 快速发送）。",
        }),
      ])
    );

    const notes = Array.isArray(dash.ownerNotes) ? dash.ownerNotes : [];
    if (notes.length === 0) {
      body.append(el("div", { class: "gb-empty", text: "暂无排队或历史插话留言。" }));
      return;
    }
    for (const n of notes) {
      const stMeta = NOTE_STATUS_META[n.status] ?? { label: n.status, tone: "neutral" };
      const canCancel = n.status === "queued" || (n.scope === "global" && n.status === "delivered");
      const cancelling = state.cancellingNoteIds?.has?.(n.id);
      const headChips = [
        el("span", { class: "gb-chip", "data-tone": n.mode === "steer" ? "warn" : "cobalt", text: n.mode === "steer" ? "转向" : "补充" }),
        el("span", { class: "gb-chip", "data-tone": "neutral", text: n.scope === "global" ? "全局" : "本会话" }),
        el("span", { class: "gb-chip", "data-tone": stMeta.tone, text: stMeta.label }),
      ];
      const headRight = [];
      if (canCancel && typeof transport.cancelNote === "function") {
        const cancelBtn = el("button", {
          type: "button",
          class: "gb-btn-ghost",
          "data-action": "cancel-note",
          "data-note-id": n.id,
          disabled: Boolean(cancelling),
          style: "height:22px;padding:0 8px;font-size:11px;",
          text: cancelling ? "撤回中…" : "撤回",
        });
        cancelBtn.addEventListener("click", () => ctx.cancelOwnerNote?.(n.id));
        headRight.push(cancelBtn);
      }
      const subParts = [formatTime(n.createdAt)];
      if (n.deliveredTool) subParts.push(`送达于 ${n.deliveredTool}`);
      body.append(
        el("div", { class: "gb-list-row", "data-note-id": n.id }, [
          el("div", { class: "gb-list-head" }, [el("div", { style: "display:flex;align-items:center;gap:5px;flex-wrap:wrap;" }, headChips), ...headRight]),
          el("div", { style: "font-size:11px;color:var(--ink-muted);margin-bottom:4px;", text: subParts.join(" · ") }),
          el("div", { class: "gb-note-text", text: n.text || "" }),
        ])
      );
    }
  }

  function renderRecordsTab(body) {
    if (state.activities.length === 0) {
      body.append(el("div", { class: "gb-empty", text: "暂无操作记录。" }));
      return;
    }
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

  function renderDrawer() {
    if (!state.drawerTab) return null;
    const svcReady = !state.transportError && state.dashboard?.service?.state === "ready";
    const needsPair = svcReady && state.dashboard?.enforcement === "active" && (state.dashboard?.connections?.length ?? 0) === 0;
    if (state.drawerTab === "setup" && svcReady && !needsPair) state.drawerTab = "settings";

    const isSetup = state.drawerTab === "setup";
    const isSettings = state.drawerTab === "settings";
    const isNotes = state.drawerTab === "notes";
    const drawerTitle = isSetup ? (needsPair ? "配对 Gemini 网页" : "连接本机服务") : isSettings ? "权限设置" : isNotes ? "中途插话 / 转向" : "最近记录";
    const drawer = el("section", { class: "gb-drawer", role: "dialog", "aria-label": drawerTitle });
    const dash = state.dashboard;
    const titleWrap = el("div", { class: "gb-drawer-title" }, [
      svgIcon(isSetup ? "terminal" : isSettings ? "sliders" : isNotes ? "message" : "clock", 14),
      el("span", { text: drawerTitle }),
    ]);

    const allowWorkspaceAdd = panels.workspaceModals.canAddWorkspace(dash);
    const hasInteractiveProjectMenu = Boolean(
      isSettings && dash && dash.service?.state === "ready" && (dash.projects.length > 1 || (dash.projects.length === 1 && allowWorkspaceAdd))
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
        const visibleProjects = dash.projects.filter((p) => !ctx.chat.isProjectHidden?.(p.id));
        const hiddenProjects = dash.projects.filter((p) => ctx.chat.isProjectHidden?.(p.id));

        const buildDrawerProjectRow = (p, isHidden) => {
          const selected = p.id === state.selectedProjectId;
          const dispName = ctx.chat.getProjectDisplayName(p);
          const colorIdx = ctx.chat.getProjectColorIndex?.(p.id, dash.projects) ?? 0;
          const renameBtn = el(
            "button",
            {
              type: "button",
              class: "gb-proj-icon-btn",
              title: "修改显示名称（支持中文）",
              "aria-label": `改名 ${dispName}`,
            },
            [svgIcon("edit", 12)]
          );
          renameBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            const input = globalThis.prompt?.(`为「${p.path || p.id}」设置显示名称（支持中文，留空恢复默认文件夹名）：`, dispName);
            if (input === null || input === undefined) return;
            ctx.chat.setProjectAlias(p.id, input);
            ctx.renderAll();
          });
          const toggleHideBtn = el(
            "button",
            {
              type: "button",
              class: "gb-proj-icon-btn",
              title: isHidden ? "恢复到主列表显示" : "暂时隐藏该项目（不删本地文件，可随时恢复）",
              "aria-label": isHidden ? `恢复 ${dispName}` : `隐藏 ${dispName}`,
            },
            [svgIcon(isHidden ? "eye" : "eyeOff", 13)]
          );
          toggleHideBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            const curPathNow = location.pathname || "/";
            if (isHidden) {
              ctx.chat.setProjectHidden?.(p.id, false);
              if (hiddenProjects.length <= 1) state.hiddenProjectsExpanded = false;
              ctx.renderAll();
              ctx.showToast(`已恢复「${dispName}」`);
            } else {
              ctx.chat.setProjectHidden?.(p.id, true);
              const nextVisible = dash.projects.find((x) => x.id !== p.id && !ctx.chat.isProjectHidden?.(x.id));
              if (nextVisible && ctx.chat.getHomeProjectId?.() === p.id) {
                ctx.chat.setHomeProjectId(nextVisible.id);
              }
              if (p.id === state.selectedProjectId && isHomeUrlPath(curPathNow) && nextVisible) {
                state.selectedProjectId = nextVisible.id;
                ctx.chat.setHomeProjectId(nextVisible.id);
                ctx.syncPolicySelection(true);
              }
              ctx.renderAll();
              ctx.showToast(`已隐藏「${dispName}」（可在下方“已隐藏”中随时恢复）`);
            }
          });
          const item = el(
            "button",
            {
              type: "button",
              class: isHidden ? "gb-proj-item is-hidden" : "gb-proj-item",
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
              el("span", { class: "gb-proj-tail has-multi" }, [
                selected ? el("span", { class: "gb-chip-dot" }) : null,
                el("span", { class: "gb-proj-actions" }, [renameBtn, toggleHideBtn]),
              ]),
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
            if (!isHomeUrlPath(curPathNow)) ctx.chat.bindProjectToChatPath(curPathNow, p.id, { resetInjected: true });
            ctx.syncPolicySelection(true);
            ctx.renderAll();
            const label = ctx.chat.getProjectDisplayName(p);
            ctx.showToast(isHomeUrlPath(curPathNow) ? `新会话将绑定到「${label}」` : `已将当前会话绑定到「${label}」（下条消息生效）`);
          });
          return item;
        };

        if (visibleProjects.length === 0) {
          menu.append(el("div", { class: "gb-proj-empty-hint", text: "暂无显示中的工作区" }));
        } else {
          for (const p of visibleProjects) menu.append(buildDrawerProjectRow(p, false));
        }

        if (hiddenProjects.length > 0) {
          menu.append(el("div", { class: "gb-proj-sep", role: "separator" }));
          const expanded = Boolean(state.hiddenProjectsExpanded);
          const hiddenToggle = el("button", {
            type: "button",
            class: "gb-proj-item gb-proj-hidden-toggle",
            "aria-expanded": String(expanded),
          }, [
            el("span", { text: `已隐藏 (${hiddenProjects.length})` }),
            el("span", { class: "gb-proj-hidden-caret", text: expanded ? "▾" : "▸" }),
          ]);
          hiddenToggle.addEventListener("click", (ev) => {
            ev.stopPropagation();
            state.hiddenProjectsExpanded = !state.hiddenProjectsExpanded;
            ctx.renderAll();
          });
          menu.append(hiddenToggle);
          if (expanded) {
            for (const p of hiddenProjects) menu.append(buildDrawerProjectRow(p, true));
          }
        }
        if (allowWorkspaceAdd) {
          menu.append(el("div", { class: "gb-proj-sep", role: "separator" }));
          const addItem = el("button", { type: "button", class: "gb-proj-item gb-proj-add", "data-action": "open-workspace-add" }, [
            el("span", { text: "＋ 添加工作区" }),
          ]);
          addItem.addEventListener("click", () => panels.workspaceModals.openWorkspaceAddForm());
          menu.append(addItem);
        }
        wrap.append(menu);
      }
      titleWrap.append(wrap);
    } else if (isSettings && dash && dash.service?.state === "ready" && dash.projects.length === 0 && allowWorkspaceAdd && !state.workspaceAddForm) {
      const addTrigger = el("button", { type: "button", class: "gb-proj-trigger", "data-accent": "cobalt", "data-action": "open-workspace-add", "aria-label": "添加工作区" }, [
        el("span", { text: "＋ 添加工作区" }),
      ]);
      addTrigger.addEventListener("click", () => panels.workspaceModals.openWorkspaceAddForm());
      titleWrap.append(addTrigger);
    } else if (isSettings && state.selectedProjectId) {
      titleWrap.append(el("span", { class: "gb-chip", text: state.selectedProjectId }));
    }

    const closeBtn = el("button", { type: "button", class: "gb-mini-btn", title: "关闭 (Esc)", "aria-label": "关闭" }, [svgIcon("close", 14)]);
    closeBtn.addEventListener("click", () => ctx.closeDrawerWithSmoothIsland());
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
        body.append(panels.workspaceModals.renderWorkspaceAddBox());
      } else if (dash.projects.length === 0) {
        if (allowWorkspaceAdd) {
          const addBtn = el("button", { type: "button", class: "gb-btn-primary", "data-action": "open-workspace-add" }, [
            el("span", { text: "＋ 添加工作区" }),
          ]);
          addBtn.addEventListener("click", () => panels.workspaceModals.openWorkspaceAddForm());
          body.append(
            el("div", { class: "gb-empty-box" }, [
              el("div", { class: "gb-empty-title", text: "还没有配置工作区" }),
              el("p", { class: "gb-empty-sub", text: "添加一个本机已有目录即可开始切换与配置权限；新工作区默认不会自动授予新权限。" }),
              addBtn,
            ])
          );
        } else {
          body.append(el("div", { class: "gb-empty", text: `还没有登记项目，请先运行 gemini-bridge add ${sampleProjectPath()}。` }));
        }
      } else if (!notInstalled && dash.connections.length === 0) {
        body.append(renderSetupGuideContent());
      } else if (state.riskConfirm) {
        body.append(panels.workspaceModals.renderRiskConfirmBox());
      } else {
        panels.drawerPermissions.renderPermissionsTab(body, { dash, notInstalled });
      }
    } else if (isNotes) {
      if (dash.service?.state !== "ready") body.append(renderSetupGuideContent());
      else renderNotesTab(body, dash);
    } else {
      renderRecordsTab(body);
    }

    drawer.append(body);
    return drawer;
  }

  return { renderDrawer, renderSetupGuideContent };
}
