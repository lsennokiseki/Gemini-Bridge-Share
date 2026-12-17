import { describePolicySummary, el } from "../../renderers.js";
import { svgIcon } from "../styles.js";
import { isHomeUrlPath } from "../dom_helpers.js";

export function createProjectSwitcherPanel(ctx) {
  const { state } = ctx;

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
    const openSettingsItem = el("button", { type: "button", class: "gb-proj-item" }, [
      el("span", { style: "display:inline-flex;align-items:center;gap:6px;" }, [
        svgIcon("sliders", 13),
        el("span", { text: `权限设置（${summary.barLabel}）` }),
      ]),
    ]);
    openSettingsItem.addEventListener("click", () => {
      state.quickProjMenuOpen = false;
      ctx.openOrToggleDrawer("settings", false);
    });
    qMenu.append(openSettingsItem);
    return qMenu;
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

  return { renderQuickProjectMenu, formatRecentAlert };
}
