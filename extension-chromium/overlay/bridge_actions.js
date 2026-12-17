import { SESSION_MODE_OPTIONS } from "./styles.js";
import { buildPresetPolicy, supportsCommandPolicy } from "./dom_helpers.js";

export function createBridgeActionsController(ctx) {
  const { transport, state } = ctx;

  async function submitDecision(item, decision) {
    if (!item || state.decidingIds.has(item.id)) return;
    state.allowMenuItemId = null;
    state.decidingIds.add(item.id);
    ctx.renderTop();
    try {
      const updated = await transport.decideApproval(item.id, decision);
      const idx = state.approvals.findIndex((x) => x.id === item.id);
      if (idx >= 0 && updated) state.approvals[idx] = updated;

      await ctx.refreshAll(decision === "allow_all" || decision === "allow_similar", true);
      ctx.ensureRunningPoll?.();
    } catch (error) {
      if (error?.code === "already_decided" || error?.code === "revision_conflict") {
        ctx.showToast(error?.message || "状态已更新，正在刷新", "error");
        await ctx.refreshAll(false, true);
      } else {
        ctx.showToast(error?.message || "操作失败", "error");
      }
    } finally {
      state.decidingIds.delete(item.id);
      ctx.renderAll();
    }
  }

  async function submitStopCall(callId) {
    if (!callId || state.stoppingCallIds.has(callId) || typeof transport.stopCall !== "function") return;
    state.stoppingCallIds.add(callId);
    ctx.renderAll();
    try {
      await transport.stopCall(callId);
      ctx.showToast("已在本机停止正在运行的命令");
      await ctx.refreshAll(false, true);
    } catch (error) {
      if (error?.code === "not_found" || error?.code === "already_finished") {
        await ctx.refreshAll(false, true);
      } else {
        ctx.showToast(error?.message || "停止命令失败", "error");
      }
    } finally {
      state.stoppingCallIds.delete(callId);
      ctx.renderAll();
    }
  }

  async function toggleBridgePaused(nextPaused) {
    if (state.togglingPause || typeof transport.setBridgePaused !== "function") return;
    state.togglingPause = true;
    ctx.renderAll();
    try {
      const res = await transport.setBridgePaused(Boolean(nextPaused));
      if (state.dashboard) state.dashboard.paused = Boolean(res?.paused ?? nextPaused);
      if (nextPaused) {
        state.recentMcpCall = null;
        ctx.showToast("已暂停本机工具调用，后台残留调用将被立即拦截");
      } else {
        ctx.showToast("已恢复本机工具调用");
      }
      await ctx.refreshAll(false, true);
    } catch (error) {
      ctx.showToast(error?.message || "切换暂停状态失败", "error");
    } finally {
      state.togglingPause = false;
      ctx.renderAll();
    }
  }

  async function setCurrentSessionMode(mode) {
    const normPath = ctx.chat.getNormalizedSessionPath?.(location.pathname || "/") || "";
    const cid = ctx.chat.getActiveSessionConnectionId?.() || "";
    if (!normPath || !cid || state.settingSessionMode || typeof transport.setSessionMode !== "function") return;
    state.settingSessionMode = true;
    ctx.renderAll();
    try {
      const res = await transport.setSessionMode(cid, normPath, mode);
      if (ctx.isDestroyed()) return;
      if (res?.sessionToken) {
        state.sessionTickets[normPath] = {
          token: res.sessionToken,
          mode: res.mode || mode,
          revision: res.revision || 1,
          cid,
        };
      } else if (state.sessionTickets[normPath]) {
        state.sessionTickets[normPath].mode = res?.mode || mode;
        state.sessionTickets[normPath].revision = res?.revision || state.sessionTickets[normPath].revision;
      }
      const modeOpt = SESSION_MODE_OPTIONS.find((o) => o.value === mode);
      ctx.showToast(`当前会话已切换为「${modeOpt?.label || mode}」`, "ok");
      await ctx.refreshAll(false, true);
    } catch (error) {
      ctx.showToast(error?.message || "切换会话模式失败", "error");
    } finally {
      state.settingSessionMode = false;
      ctx.renderAll();
    }
  }

  async function submitOwnerNote() {
    if (state.submittingNote || typeof transport.enqueueNote !== "function") return;
    const text = String(state.noteDraftText || "").trim();
    if (!text) return;
    const normPath = ctx.chat.getNormalizedSessionPath?.(location.pathname || "/") || "";
    const cid = ctx.chat.getActiveSessionConnectionId?.() || "";
    const canSessionScope = Boolean(normPath && cid);
    const scope = state.noteDraftScope === "global" || !canSessionScope ? "global" : "session";
    const mode = state.noteDraftMode === "steer" ? "steer" : "note";
    state.submittingNote = true;
    ctx.renderTop();
    try {
      if (scope === "session") {
        await ctx.chat.ensureSessionTicketForCurrentPath?.({ pathname: normPath, cid });
      }
      await transport.enqueueNote({
        text,
        mode,
        scope,
        cid: scope === "session" ? cid : "*",
        sessionPath: scope === "session" ? normPath : null,
      });
      if (ctx.isDestroyed()) return;
      state.noteDraftText = "";
      ctx.showToast(mode === "steer" ? "已发送转向指令" : "已发送中途补充", "ok");
      await ctx.refreshAll(false, true);
    } catch (error) {
      ctx.showToast(error?.message || "发送插话失败", "error");
    } finally {
      state.submittingNote = false;
      ctx.renderAll();
    }
  }

  async function cancelOwnerNote(noteId) {
    if (!noteId || state.cancellingNoteIds.has(noteId) || typeof transport.cancelNote !== "function") return;
    state.cancellingNoteIds.add(noteId);
    ctx.renderTop();
    try {
      await transport.cancelNote(noteId);
      if (ctx.isDestroyed()) return;
      ctx.showToast("已撤回留言", "info");
      await ctx.refreshAll(false, true);
    } catch (error) {
      ctx.showToast(error?.message || "撤回失败", "error");
    } finally {
      state.cancellingNoteIds.delete(noteId);
      ctx.renderAll();
    }
  }

  async function savePolicyObject(policyObj, successLabel) {
    if (!policyObj || !state.selectedProjectId) return false;
    state.policySaveState = "saving";
    state.policySaveMessage = "";
    state.policySaveCode = null;
    ctx.renderAll();
    try {
      const primaryCid = policyObj.connectionId || state.selectedConnectionId;
      const saved = await transport.saveProjectPolicy(state.selectedProjectId, policyObj, state.policyRevision);
      state.policyRevision = saved?.revision ?? state.policyRevision + 1;
      state.policyBaseline = JSON.stringify(saved?.policy ?? policyObj);
      state.policyDraft = JSON.parse(state.policyBaseline);
      state.policyDirty = false;
      state.policySaveState = "saved";

      const otherConns = (state.dashboard?.connections ?? []).filter((c) => c?.id && c.id !== primaryCid);
      let syncFailed = 0;
      for (const conn of otherConns) {
        const matched = (state.dashboard?.policies ?? []).find(
          (entry) => entry.projectId === state.selectedProjectId && entry.policy?.connectionId === conn.id
        );
        const rev = matched?.revision ?? 0;
        const clonedPolicy = { ...(saved?.policy ?? policyObj), connectionId: conn.id };
        try {
          await transport.saveProjectPolicy(state.selectedProjectId, clonedPolicy, rev);
        } catch {
          syncFailed += 1;
        }
      }

      await ctx.refreshAll(true, true);
      state.policySaveState = "saved";
      if (syncFailed > 0) {
        ctx.showToast(`当前连接已保存，但有 ${syncFailed} 个连接同步失败，请刷新后重试`, "error");
      } else if (otherConns.length > 0 && successLabel) {
        ctx.showToast(`${successLabel}（已同步至全部 ${otherConns.length + 1} 个连接）`);
      }
      return true;
    } catch (error) {
      state.policySaveState = "error";
      state.policySaveCode = error?.code ?? null;
      state.policySaveMessage =
        error?.code === "revision_conflict" ? "权限已被更新，请刷新后再试。" : `保存失败：${error?.message || "未知错误"}`;
      ctx.showToast(state.policySaveMessage, "error");
      return false;
    } finally {
      ctx.renderAll();
    }
  }

  async function applyApproveMode() {
    const dash = state.dashboard;
    if (!dash || !state.selectedProjectId) return;
    const project = dash.projects.find((p) => p.id === state.selectedProjectId);
    const installedPlugins = Array.isArray(dash.plugins) ? dash.plugins : [];
    const withCommand = supportsCommandPolicy(dash, state.policyDraft);
    const nextPolicy = buildPresetPolicy("approve", state.selectedConnectionId, project, installedPlugins, withCommand);
    state.policyDraft = nextPolicy;
    state.policyDirty = JSON.stringify(nextPolicy) !== state.policyBaseline;
    if (dash.enforcement !== "active") {
      ctx.setSkipWebConsent(false);
      ctx.renderAll();
      return;
    }
    const ok = await savePolicyObject(nextPolicy, "已切回「审批」模式");
    if (ok) {
      ctx.setSkipWebConsent(false);
      ctx.renderAll();
    }
  }

  async function executeRiskConfirm() {
    const req = state.riskConfirm;
    if (!req || !req.checked) return;
    state.riskConfirm = null;

    if (req.kind === "skip_web") {
      ctx.setSkipWebConsent(true);
      ctx.renderAll();
      return;
    }

    if (req.kind === "auto_all") {
      const dash = state.dashboard;
      if (!dash || !state.selectedProjectId) return;
      const project = dash.projects.find((p) => p.id === state.selectedProjectId);
      const installedPlugins = Array.isArray(dash.plugins) ? dash.plugins : [];
      const withCommand = supportsCommandPolicy(dash, state.policyDraft);
      const nextPolicy = buildPresetPolicy("auto", state.selectedConnectionId, project, installedPlugins, withCommand);
      state.policyDraft = nextPolicy;
      state.policyDirty = JSON.stringify(nextPolicy) !== state.policyBaseline;
      if (dash.enforcement !== "active") {
        ctx.setSkipWebConsent(true);
        ctx.renderAll();
        return;
      }
      const ok = await savePolicyObject(nextPolicy);
      if (ok) {
        ctx.setSkipWebConsent(true);
        ctx.renderAll();
      }
    }
  }

  return {
    submitDecision,
    submitStopCall,
    toggleBridgePaused,
    setCurrentSessionMode,
    submitOwnerNote,
    cancelOwnerNote,
    savePolicyObject,
    applyApproveMode,
    executeRiskConfirm,
  };
}
