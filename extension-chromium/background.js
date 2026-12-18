// 跨浏览器 MV3 后台代理（Firefox background.scripts 与 Chrome/Edge service_worker 通用）
// 安全边界：严格校验消息来自本扩展在 https://gemini.google.com 顶层帧内的内容脚本，仅白名单转发 v1 控制面操作。

import {
  addWorkspace,
  cancelNote,
  pickWorkspaceFolder,
  resolveFileCard,
  revealFileCard,
  revealPath,
  decideApproval,
  enqueueNote,
  getDashboard,
  getSessionTicket,
  listActivity,
  listApprovals,
  saveDebugBundle,
  saveDomSnapshot,
  saveProjectPolicy,
  setBridgePaused,
  setSessionMode,
  stopCall,
} from "./api.js";

const ext = globalThis.browser ?? globalThis.chrome;
const CHANNEL = "gemini-bridge-v1";
const ALLOWED_ORIGIN = "https://gemini.google.com";
const DASHBOARD_CACHE_TTL_MS = 450;
const PROJECT_ALIASES_KEY = "gb_project_aliases_v1";
const DEACTIVATED_PATHS_KEY = "gemini_bridge_deactivated_paths_v1";
const CHAT_PROJECTS_KEY = "gemini_bridge_chat_projects_v1";

const storageQueues = new Map();

function enqueueStorageKey(key, fn) {
  const prev = storageQueues.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  const settled = next.finally(() => {
    if (storageQueues.get(key) === settled) storageQueues.delete(key);
  });
  storageQueues.set(key, settled);
  return next;
}

function normalizeChatPath(pathname) {
  if (typeof pathname !== "string") return "";
  const trimmed = pathname.trim();
  if (!trimmed.startsWith("/") || trimmed === "/" || trimmed === "/app" || /^\/u\/\d+\/?$/.test(trimmed) || /^\/u\/\d+\/app\/?$/.test(trimmed)) {
    return "";
  }
  const m = trimmed.match(/^\/(?:u\/\d+\/)?app\/([^/?#]+)/);
  if (m && m[1]) return `/app/${m[1]}`;
  return trimmed;
}

function normalizeChatProjectEntries(raw, target = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return target;
  for (const [k, v] of Object.entries(raw).slice(-200)) {
    const norm = normalizeChatPath(k);
    const pid = typeof v === "string" ? v.trim() : "";
    if (norm && pid) target[norm] = pid;
  }
  return target;
}

export function patchStorageChatProject(patch = {}, storageArea = ext?.storage?.local) {
  if (!storageArea?.get || !storageArea?.set) {
    return Promise.reject(Object.assign(new Error("storage unavailable"), { code: "unsupported" }));
  }
  return enqueueStorageKey(CHAT_PROJECTS_KEY, async () => {
    const res = await storageArea.get(CHAT_PROJECTS_KEY);
    const current = res?.[CHAT_PROJECTS_KEY];
    const map = {};
    if (current === undefined || current === null) {
      normalizeChatProjectEntries(patch?.seed, map);
    } else {
      normalizeChatProjectEntries(current, map);
    }
    const norm = normalizeChatPath(patch?.path);
    if (norm) {
      if (patch?.remove) {
        delete map[norm];
      } else if (typeof patch?.projectId === "string" && patch.projectId.trim()) {
        delete map[norm];
        map[norm] = patch.projectId.trim();
      }
    }
    const out = {};
    for (const [k, v] of Object.entries(map).slice(-200)) {
      out[k] = v;
    }
    await storageArea.set({ [CHAT_PROJECTS_KEY]: out });
    return out;
  });
}

export function patchStorageDeactivatedPath(patch = {}, storageArea = ext?.storage?.local) {
  if (!storageArea?.get || !storageArea?.set) {
    return Promise.reject(Object.assign(new Error("storage unavailable"), { code: "unsupported" }));
  }
  return enqueueStorageKey(DEACTIVATED_PATHS_KEY, async () => {
    const res = await storageArea.get(DEACTIVATED_PATHS_KEY);
    const current = res?.[DEACTIVATED_PATHS_KEY];
    const set = new Set();
    const source = current === undefined || current === null ? patch?.seed : current;
    if (Array.isArray(source)) {
      for (const p of source.slice(-300)) {
        const norm = normalizeChatPath(p);
        if (norm) set.add(norm);
      }
    }
    const norm = normalizeChatPath(patch?.path);
    if (norm) {
      if (patch?.deactivated) {
        set.add(norm);
      } else {
        set.delete(norm);
      }
    }
    const out = [...set].slice(-300);
    await storageArea.set({ [DEACTIVATED_PATHS_KEY]: out });
    return out;
  });
}

export function patchStorageProjectAlias(patch = {}, storageArea = ext?.storage?.local) {
  if (!storageArea?.get || !storageArea?.set) {
    return Promise.reject(Object.assign(new Error("storage unavailable"), { code: "unsupported" }));
  }
  return enqueueStorageKey(PROJECT_ALIASES_KEY, async () => {
    const res = await storageArea.get(PROJECT_ALIASES_KEY);
    const current = res?.[PROJECT_ALIASES_KEY];
    const map = {};
    const source = current === undefined || current === null ? patch?.seed : current;
    if (source && typeof source === "object" && !Array.isArray(source)) {
      for (const [k, v] of Object.entries(source)) {
        const pid = typeof k === "string" ? k.trim() : "";
        const alias = typeof v === "string" ? v.trim() : "";
        if (pid && alias) map[pid] = alias;
      }
    }
    const pid = typeof patch?.projectId === "string" ? patch.projectId.trim() : "";
    if (pid) {
      const cleaned = typeof patch?.alias === "string" ? patch.alias.trim() : "";
      if (cleaned) {
        map[pid] = cleaned;
      } else {
        delete map[pid];
      }
    }
    await storageArea.set({ [PROJECT_ALIASES_KEY]: map });
    return map;
  });
}

const dashboardCaches = new Map(); // chatPathKey -> { at: number, data: object }
const dashboardInflights = new Map(); // chatPathKey -> Promise
let approvalsInflight = null;
let activityHeadInflight = null;

function invalidateDashboardCache() {
  dashboardCaches.clear();
}

function getDashboardCoalesced(chatPath = null) {
  const key = typeof chatPath === "string" && chatPath ? chatPath : "";
  const cached = dashboardCaches.get(key);
  if (cached && Date.now() - cached.at < DASHBOARD_CACHE_TTL_MS) {
    return Promise.resolve(cached.data);
  }
  const inflight = dashboardInflights.get(key);
  if (inflight) return inflight;
  const req = getDashboard(key || null)
    .then((data) => {
      dashboardCaches.set(key, { at: Date.now(), data });
      return data;
    })
    .finally(() => {
      if (dashboardInflights.get(key) === req) dashboardInflights.delete(key);
    });
  dashboardInflights.set(key, req);
  return req;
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
      return getDashboardCoalesced(message.chatPath ?? null);
    case "session.ticket": {
      const extra = message.pending === true
        ? { pending: true }
        : typeof message.bindToken === "string" && message.bindToken.trim()
          ? { bindToken: message.bindToken.trim() }
          : null;
      if (extra?.bindToken || (!message.lookupOnly && !extra?.pending)) invalidateDashboardCache();
      return getSessionTicket(message.cid, message.path, Boolean(message.lookupOnly), extra);
    }
    case "session.mode":
      invalidateDashboardCache();
      return setSessionMode(message.cid, message.path, message.mode);
    case "notes.enqueue":
      invalidateDashboardCache();
      return enqueueNote({
        text: message.text,
        mode: message.mode,
        scope: message.scope,
        cid: message.cid,
        sessionPath: message.sessionPath,
      });
    case "notes.cancel":
      invalidateDashboardCache();
      return cancelNote(message.id);
    case "path.reveal":
      return revealPath(message.path, message.projectId);
    case "fileCards.resolve":
      return resolveFileCard(message.fileRef, message.chatPath);
    case "fileCards.reveal":
      return revealFileCard(message.fileRef, message.chatPath);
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
    case "debug.bundle":
      return saveDebugBundle(message.snapshot);
    case "usage.fetch":
      return fetchUsagePageText(message.url);
    case "storage.patchChatProject":
      return patchStorageChatProject(message);
    case "storage.patchDeactivatedPath":
      return patchStorageDeactivatedPath(message);
    case "storage.patchProjectAlias":
      return patchStorageProjectAlias(message);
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
