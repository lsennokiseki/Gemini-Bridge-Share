// 跨浏览器 MV3 后台代理（Firefox background.scripts 与 Chrome/Edge service_worker 通用）
// 安全边界：严格校验消息来自本扩展在 https://gemini.google.com 顶层帧内的内容脚本，仅白名单转发 v1 控制面操作。

import {
  addWorkspace,
  pickWorkspaceFolder,
  revealPath,
  decideApproval,
  getDashboard,
  listActivity,
  listApprovals,
  saveDomSnapshot,
  saveProjectPolicy,
  setBridgePaused,
  stopCall,
} from "./api.js";

const ext = globalThis.browser ?? globalThis.chrome;
const CHANNEL = "gemini-bridge-v1";
const ALLOWED_ORIGIN = "https://gemini.google.com";
const DASHBOARD_CACHE_TTL_MS = 450;

let dashboardCache = null; // { at: number, data: object }
let dashboardInflight = null;
let approvalsInflight = null;
let activityHeadInflight = null;

function invalidateDashboardCache() {
  dashboardCache = null;
}

function getDashboardCoalesced() {
  if (dashboardCache && Date.now() - dashboardCache.at < DASHBOARD_CACHE_TTL_MS) {
    return Promise.resolve(dashboardCache.data);
  }
  if (dashboardInflight) return dashboardInflight;
  dashboardInflight = getDashboard()
    .then((data) => {
      dashboardCache = { at: Date.now(), data };
      return data;
    })
    .finally(() => {
      dashboardInflight = null;
    });
  return dashboardInflight;
}

function listApprovalsCoalesced() {
  if (approvalsInflight) return approvalsInflight;
  approvalsInflight = listApprovals().finally(() => {
    approvalsInflight = null;
  });
  return approvalsInflight;
}

function listActivityCoalesced(cursor = null) {
  if (cursor !== null && cursor !== undefined) return listActivity(cursor);
  if (activityHeadInflight) return activityHeadInflight;
  activityHeadInflight = listActivity(null).finally(() => {
    activityHeadInflight = null;
  });
  return activityHeadInflight;
}

// Chrome / Edge：点击工具栏扩展图标时直接打开侧栏面板
try {
  ext?.sidePanel?.setPanelBehavior?.({ openPanelOnActionClick: true })?.catch?.(() => {});
} catch {}

function isAllowedSender(sender) {
  if (!sender || sender.id !== ext?.runtime?.id) return false;
  if (sender.frameId !== 0) return false;
  if (typeof sender.url !== "string") return false;
  try {
    return new URL(sender.url).origin === ALLOWED_ORIGIN;
  } catch {
    return false;
  }
}

async function fetchUsagePageText(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ""));
  } catch {
    throw Object.assign(new Error("无效的用量页面地址"), { code: "invalid_request" });
  }
  if (parsed.origin !== ALLOWED_ORIGIN || !/\/usage$/.test(parsed.pathname)) {
    throw Object.assign(new Error("仅允许读取 Gemini 用量页面"), { code: "forbidden_origin" });
  }
  if (!ext?.tabs?.create || !ext?.scripting?.executeScript) {
    throw Object.assign(new Error("当前浏览器不支持后台标签页读取"), { code: "unsupported" });
  }

  const tab = await ext.tabs.create({ url: parsed.href, active: false });
  const deadline = Date.now() + 14000;
  try {
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 350));
      try {
        const res = await ext.scripting.executeScript({
          target: { tabId: tab.id },
          func: () => document.body?.innerText || "",
        });
        const text = res?.[0]?.result || "";
        if (/(?:当前用量|Current\s*usage|每周限额|Weekly\s*limit)/i.test(text) && /\d+(?:\.\d+)?\s*%/.test(text)) {
          return { text };
        }
      } catch {
        // 页面仍在跳转或尚未就绪，继续轮询
      }
    }
    throw Object.assign(new Error("后台读取 /usage 超时，请确认已登录并重试"), { code: "timeout" });
  } finally {
    try {
      await ext.tabs.remove(tab.id);
    } catch {}
  }
}

async function handleOperation(message, sender) {
  const op = message?.op;
  switch (op) {
    case "dashboard.get":
      return getDashboardCoalesced();
    case "path.reveal":
      return revealPath(message.path, message.projectId);
    case "projects.add":
      invalidateDashboardCache();
      return addWorkspace(message.path, message.name, message.makeDefault);
    case "projects.pick":
      return pickWorkspaceFolder();
    case "policy.save":
      invalidateDashboardCache();
      return saveProjectPolicy(message.projectId, message.policy, message.revision);
    case "approvals.list":
      return listApprovalsCoalesced();
    case "approvals.decide":
      invalidateDashboardCache();
      return decideApproval(message.id, message.decision);
    case "activity.list":
      return listActivityCoalesced(message.cursor ?? null);
    case "calls.stop":
      invalidateDashboardCache();
      return stopCall(message.id);
    case "bridge.pause":
      invalidateDashboardCache();
      return setBridgePaused(Boolean(message.paused));
    case "dom.snapshot":
      return saveDomSnapshot(message.snapshot);
    case "usage.fetch":
      return fetchUsagePageText(message.url);
    case "sidebar.open":
      if (ext?.sidebarAction?.open) {
        await ext.sidebarAction.open();
        return { opened: true };
      }
      if (ext?.sidePanel?.open && sender?.tab?.windowId !== undefined) {
        await ext.sidePanel.open({ windowId: sender.tab.windowId });
        return { opened: true };
      }
      return { opened: false };
    default:
      throw Object.assign(new Error(`未知操作：${String(op)}`), { code: "unsupported" });
  }
}

ext?.runtime?.onMessage?.addListener((message, sender, sendResponse) => {
  if (!message || message.channel !== CHANNEL) return false;
  if (!isAllowedSender(sender)) {
    sendResponse({
      ok: false,
      error: { code: "forbidden_origin", message: "仅允许在 Gemini 网页上下文调用 Gemini Bridge。" },
    });
    return false;
  }

  handleOperation(message, sender)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) =>
      sendResponse({
        ok: false,
        error: {
          code: err?.code ?? "unknown",
          message: err?.message ?? String(err),
        },
      })
    );
  return true;
});
