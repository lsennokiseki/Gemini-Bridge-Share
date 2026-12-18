// 跨浏览器 Native Messaging v1 + 独立桌面伴侣同进程桥接客户端
// 兼容 Firefox browser.*、Chrome / Edge / Brave chrome.* 以及 pywebview 桌面伴侣

export const HOST = "com.geminibridge.host";

export function isDesktopApp() {
  try {
    const proto = globalThis.location?.protocol ?? "";
    if (proto === "moz-extension:" || proto === "chrome-extension:") return false;
    if (globalThis.__GEMINI_BRIDGE_DESKTOP__ === true) return true;
    if (typeof globalThis.pywebview?.api?.dispatch === "function") return true;
    const search = globalThis.location?.search ?? "";
    return new URLSearchParams(search).get("desktop") === "1";
  } catch {
    return false;
  }
}

function waitForDesktopApi(timeoutMs = 5000) {
  if (typeof globalThis.pywebview?.api?.dispatch === "function") {
    return Promise.resolve(globalThis.pywebview.api);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (ok, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      globalThis.removeEventListener?.("pywebviewready", onReady);
      if (ok) resolve(val);
      else reject(val);
    };
    const onReady = () => {
      if (typeof globalThis.pywebview?.api?.dispatch === "function") {
        finish(true, globalThis.pywebview.api);
      }
    };
    const timer = setTimeout(() => {
      if (typeof globalThis.pywebview?.api?.dispatch === "function") {
        finish(true, globalThis.pywebview.api);
      } else {
        finish(
          false,
          Object.assign(new Error("桌面伴侣桥接尚未就绪，请稍后刷新重试。"), {
            code: "desktop_not_ready",
          })
        );
      }
    }, timeoutMs);
    globalThis.addEventListener?.("pywebviewready", onReady, { once: true });
  });
}

function classifyNativeError(rawMessage) {
  const text = String(rawMessage ?? "");
  const lower = text.toLowerCase();
  if (
    lower.includes("specified native messaging host not found") ||
    lower.includes("no such native application") ||
    lower.includes("native host has exited") ||
    lower.includes("access to the specified native messaging host is forbidden")
  ) {
    return {
      code: "host_not_installed",
      message: "未检测到本机 Gemini Bridge 通信助手（请先运行安装脚本并注册当前浏览器）。",
    };
  }
  return {
    code: "native_disconnected",
    message: text || "无法连接到本机 Gemini Bridge 助手。",
  };
}

const NATIVE_IDLE_CLOSE_MS = 60_000;
const NATIVE_CALL_TIMEOUT_MS = 15_000;
let nativePort = null;
let nativePortHost = null;
let nativeRuntime = null;
let nativeIdleTimer = null;
const nativeQueue = [];

function clearNativeIdleTimer() {
  if (nativeIdleTimer !== null) {
    clearTimeout(nativeIdleTimer);
    nativeIdleTimer = null;
  }
}

export function resetNativePort() {
  clearNativeIdleTimer();
  const port = nativePort;
  nativePort = null;
  nativePortHost = null;
  nativeRuntime = null;
  while (nativeQueue.length > 0) {
    const entry = nativeQueue.shift();
    clearTimeout(entry.timer);
    entry.reject(
      Object.assign(new Error("本机通信连接已重置。"), { code: "native_disconnected" })
    );
  }
  try {
    port?.disconnect?.();
  } catch {}
}

function scheduleNativeIdleClose() {
  clearNativeIdleTimer();
  if (!nativePort || nativeQueue.length > 0) return;
  nativeIdleTimer = setTimeout(() => {
    nativeIdleTimer = null;
    if (nativeQueue.length === 0) {
      resetNativePort();
    }
  }, NATIVE_IDLE_CLOSE_MS);
}

function ensureNativePort(runtime, host) {
  if (nativePort && nativePortHost === host && nativeRuntime === runtime) {
    return nativePort;
  }
  resetNativePort();
  const port = runtime.connectNative(host);
  nativePort = port;
  nativePortHost = host;
  nativeRuntime = runtime;

  port.onMessage.addListener((reply) => {
    const entry = nativeQueue.shift();
    if (entry) {
      clearTimeout(entry.timer);
      entry.resolve(reply);
    }
    if (nativeQueue.length === 0) scheduleNativeIdleClose();
  });

  port.onDisconnect.addListener(() => {
    if (nativePort !== port) return;
    const rawErr =
      runtime.lastError?.message ??
      port.error?.message ??
      "Native host has exited.";
    const info = classifyNativeError(rawErr);
    clearNativeIdleTimer();
    nativePort = null;
    nativePortHost = null;
    nativeRuntime = null;
    while (nativeQueue.length > 0) {
      const entry = nativeQueue.shift();
      clearTimeout(entry.timer);
      entry.reject(Object.assign(new Error(info.message), { code: info.code }));
    }
  });

  return port;
}

function sendViaOneShot(host, payload) {
  if (globalThis.browser?.runtime?.sendNativeMessage) {
    return globalThis.browser.runtime.sendNativeMessage(host, payload).catch((err) => {
      const info = classifyNativeError(err?.message ?? err);
      throw Object.assign(new Error(info.message), { code: info.code });
    });
  }
  if (globalThis.chrome?.runtime?.sendNativeMessage) {
    return new Promise((resolve, reject) => {
      try {
        globalThis.chrome.runtime.sendNativeMessage(host, payload, (reply) => {
          const lastErr = globalThis.chrome.runtime.lastError;
          if (lastErr) {
            const info = classifyNativeError(lastErr.message);
            reject(Object.assign(new Error(info.message), { code: info.code }));
            return;
          }
          resolve(reply);
        });
      } catch (err) {
        const info = classifyNativeError(err?.message ?? err);
        reject(Object.assign(new Error(info.message), { code: info.code }));
      }
    });
  }
  return Promise.reject(
    Object.assign(new Error("当前浏览器环境未提供本机通信接口（nativeMessaging）。"), {
      code: "unavailable",
    })
  );
}

function sendViaPersistentPort(runtime, host, payload) {
  return new Promise((resolve, reject) => {
    let port;
    try {
      port = ensureNativePort(runtime, host);
    } catch (err) {
      const info = classifyNativeError(err?.message ?? err);
      reject(Object.assign(new Error(info.message), { code: info.code }));
      return;
    }
    clearNativeIdleTimer();
    const entry = {
      resolve,
      reject,
      timer: setTimeout(() => {
        const idx = nativeQueue.indexOf(entry);
        if (idx >= 0) nativeQueue.splice(idx, 1);
        resetNativePort();
        reject(Object.assign(new Error("本机通信超时，已重置连接。"), { code: "native_timeout" }));
      }, NATIVE_CALL_TIMEOUT_MS),
    };
    nativeQueue.push(entry);
    try {
      port.postMessage(payload);
    } catch (err) {
      const idx = nativeQueue.indexOf(entry);
      if (idx >= 0) nativeQueue.splice(idx, 1);
      clearTimeout(entry.timer);
      resetNativePort();
      const info = classifyNativeError(err?.message ?? err);
      reject(Object.assign(new Error(info.message), { code: info.code }));
    }
  });
}

async function sendNativeRaw(host, payload) {
  if (isDesktopApp()) {
    const api = await waitForDesktopApi();
    return api.dispatch(payload);
  }
  // 文件夹选择框会阻塞等待用户手动点击，走一次性通道避免阻塞长连接上的轮询帧
  if (payload?.op === "projects.pick") {
    return sendViaOneShot(host, payload);
  }
  const runtime = globalThis.browser?.runtime?.connectNative
    ? globalThis.browser.runtime
    : globalThis.chrome?.runtime?.connectNative
      ? globalThis.chrome.runtime
      : null;
  if (runtime) {
    return sendViaPersistentPort(runtime, host, payload);
  }
  return sendViaOneShot(host, payload);
}

async function request(op, fields = {}) {
  const reply = await sendNativeRaw(HOST, { v: 1, op, ...fields });
  if (reply?.v !== 1 || reply.ok !== true) {
    throw Object.assign(new Error(reply?.error?.message ?? "本机消息协议不匹配"), {
      code: reply?.error?.code ?? "protocol",
    });
  }
  return reply.data;
}

export const getDashboard = (chatPath = null) =>
  request("dashboard.get", chatPath ? { chatPath } : {});

export const getSessionTicket = (cid, path, lookupOnly = false, extra = null) =>
  request("session.ticket", {
    cid,
    path,
    ...(extra?.pending ? { pending: true } : extra?.bindToken ? { bindToken: extra.bindToken } : { lookupOnly: Boolean(lookupOnly) }),
  });

export const setSessionMode = (cid, path, mode) =>
  request("session.mode", { cid, path, mode });

export const enqueueNote = ({ text, mode = "note", scope = "session", cid = "*", sessionPath = null } = {}) =>
  request("notes.enqueue", {
    text,
    mode,
    scope,
    cid,
    ...(sessionPath ? { sessionPath } : {}),
  });

export const cancelNote = (id) => request("notes.cancel", { id });

export const saveProjectPolicy = (projectId, policy, revision) =>
  request("policy.save", { projectId, policy, revision });

export async function listApprovals() {
  const items = [];
  let cursor = null;
  do {
    const page = await request("approvals.list", cursor ? { cursor } : {});
    items.push(...(page?.items ?? []));
    cursor = page?.nextCursor ?? null;
  } while (cursor);
  return { items };
}

export const decideApproval = (id, decision) => request("approvals.decide", { id, decision });

export const listActivity = (cursor = null) => request("activity.list", { cursor });

export const revealPath = (path, projectId = null) => request("path.reveal", { path, projectId });

export const resolveFileCard = (fileRef, chatPath) =>
  request("fileCards.resolve", { fileRef, chatPath });

export const revealFileCard = (fileRef, chatPath) =>
  request("fileCards.reveal", { fileRef, chatPath });

export const addWorkspace = (path, name = "", makeDefault = false) =>
  request("projects.add", { path, name, makeDefault });

export const pickWorkspaceFolder = () => request("projects.pick");

export const stopCall = (id) => request("calls.stop", { id });

export const setBridgePaused = (paused) => request("bridge.pause", { paused: Boolean(paused) });

export const saveDomSnapshot = (snapshot) => request("dom.snapshot", { snapshot });

export const saveDebugBundle = (snapshot) => request("debug.bundle", { snapshot });

// 以下为独立桌面伴侣专属桥接调用（浏览器扩展环境不使用）
export async function getDesktopInfo() {
  const api = await waitForDesktopApi();
  return api.get_desktop_info();
}

export async function approveLink(rawCode) {
  const api = await waitForDesktopApi();
  return api.approve_link(String(rawCode ?? ""));
}

export async function pickFolderAndAdd() {
  const api = await waitForDesktopApi();
  return api.pick_folder_and_add();
}

export async function copyDesktopText(text) {
  const api = await waitForDesktopApi();
  return api.copy_text(String(text ?? ""));
}

export async function setAlwaysOnTop(enabled) {
  const api = await waitForDesktopApi();
  return api.set_always_on_top(Boolean(enabled));
}

export async function openSkillFolder() {
  const api = await waitForDesktopApi();
  return api.open_skill_folder();
}

export async function startDesktopService(config) {
  const api = await waitForDesktopApi();
  return api.start_service(config ?? null);
}

export async function stopDesktopService() {
  const api = await waitForDesktopApi();
  return api.stop_service();
}

export async function restartDesktopService(config) {
  const api = await waitForDesktopApi();
  return api.restart_service(config ?? null);
}

export async function rotateSecretUrl() {
  const api = await waitForDesktopApi();
  return api.rotate_secret_url();
}
