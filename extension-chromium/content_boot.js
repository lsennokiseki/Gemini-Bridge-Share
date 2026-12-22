// 跨浏览器 MV3 内容脚本入口：在 https://gemini.google.com/* 下按模块加载隔离的 Shadow DOM 控制台

(async () => {
  if (globalThis.__GEMINI_BRIDGE_OVERLAY_BOOTED__) return;
  globalThis.__GEMINI_BRIDGE_OVERLAY_BOOTED__ = true;

  const ext = globalThis.browser ?? globalThis.chrome;
  if (!ext?.runtime?.getURL) return;

  const CHANNEL = "gemini-bridge-v1";

  function sendRuntimeMessage(payload) {
    if (globalThis.browser?.runtime?.sendMessage) {
      return globalThis.browser.runtime.sendMessage(payload);
    }
    return new Promise((resolve, reject) => {
      try {
        globalThis.chrome.runtime.sendMessage(payload, (reply) => {
          const lastErr = globalThis.chrome.runtime.lastError;
          if (lastErr) {
            reject(Object.assign(new Error(lastErr.message || "扩展后台通信失败"), { code: "transport" }));
            return;
          }
          resolve(reply);
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  async function sendOp(op, fields = {}) {
    const reply = await sendRuntimeMessage({ channel: CHANNEL, op, ...fields });
    if (!reply?.ok) {
      throw Object.assign(new Error(reply?.error?.message ?? "本机通信失败"), {
        code: reply?.error?.code ?? "transport",
      });
    }
    return reply.data;
  }

  const SKIP_KEY = "gemini_bridge_skip_web_consent";
  const CONNECTOR_NAME_KEY = "gemini_bridge_connector_name";
  const PROJECT_ALIASES_KEY = "gb_project_aliases_v1";
  const HIDDEN_PROJECTS_KEY = "gb_hidden_projects_v1";
  const DEACTIVATED_PATHS_KEY = "gemini_bridge_deactivated_paths_v1";
  const CHAT_PROJECTS_KEY = "gemini_bridge_chat_projects_v1";
  const HOME_PROJECT_KEY = "gemini_bridge_home_project_v1";
  const MODEL_LOCK_ENABLED_KEY = "gemini_bridge_model_lock_enabled_v1";
  const MODEL_LOCK_TARGET_KEY = "gemini_bridge_model_lock_target_v1";
  const AVAILABLE_MODELS_KEY = "gemini_bridge_available_models_v1";
  const CURRENT_MODEL_KEY = "gemini_bridge_current_model_v1";
  const THINKING_LOCK_TARGET_KEY = "gemini_bridge_thinking_lock_target_v1";
  const AVAILABLE_THINKING_LEVELS_KEY = "gemini_bridge_available_thinking_levels_v1";
  const CURRENT_THINKING_LEVEL_KEY = "gemini_bridge_current_thinking_level_v1";
  const CHAT_MODE_LOCK_TARGET_KEY = "gemini_bridge_chat_mode_lock_target_v1";
  const CONTEXT_CACHE_KEY = "gb_chat_ctx_cache_v1";
  const MODEL_TURNS_KEY = "gb_model_turns_v1";
  const RATE_LIMIT_MARKS_KEY = "gb_rate_limit_marks_v1";

  function normalizeChatModeTarget(value) {
    const clean = String(value ?? "").trim().toLowerCase();
    return clean === "chat" || clean === "task" ? clean : "";
  }

  function storageGetRaw(key, fallback) {
    const area = ext?.storage?.local;
    if (!area) return Promise.resolve(fallback);
    if (globalThis.browser?.storage?.local?.get) {
      return area.get(key).then((res) => (res && Object.prototype.hasOwnProperty.call(res, key) ? res[key] : fallback)).catch(() => fallback);
    }
    return new Promise((resolve) => {
      try {
        area.get([key], (res) => {
          if (globalThis.chrome?.runtime?.lastError) return resolve(fallback);
          resolve(res && Object.prototype.hasOwnProperty.call(res, key) ? res[key] : fallback);
        });
      } catch {
        resolve(fallback);
      }
    });
  }

  function storageSetRaw(key, value) {
    const area = ext?.storage?.local;
    if (!area) return Promise.resolve();
    const payload = { [key]: value };
    if (globalThis.browser?.storage?.local?.set) {
      return area.set(payload).catch(() => {});
    }
    return new Promise((resolve) => {
      try {
        area.set(payload, () => resolve());
      } catch {
        resolve();
      }
    });
  }

  function storageOnChangeRaw(key, listener) {
    const onChanged = ext?.storage?.onChanged;
    if (!onChanged?.addListener) return () => {};
    const handler = (changes, areaName) => {
      if (areaName !== "local" || !Object.prototype.hasOwnProperty.call(changes, key)) return;
      listener(changes[key]?.newValue);
    };
    onChanged.addListener(handler);
    return () => {
      try {
        onChanged.removeListener(handler);
      } catch {}
    };
  }

  const transport = {
    mode: "extension",
    extensionId: ext.runtime.id || "",
    extensionVersion: ext?.runtime?.getManifest?.()?.version_name || ext?.runtime?.getManifest?.()?.version || "",
    browserKind: globalThis.location?.protocol === "https:" && !globalThis.browser ? "chromium" : "firefox",
    iconUrl: ext.runtime.getURL("icons/icon.svg"),
    defaultConnectorName: "Gemini Bridge",
    revealPath: async (path, projectId = null) => {
      if (!navigator.userActivation?.isActive) {
        throw Object.assign(new Error("请点击路径旁的打开位置按钮。"), { code: "invalid_request" });
      }
      return sendOp("path.reveal", { path, projectId });
    },
    resolveFileCard: (fileRef, chatPath) => sendOp("fileCards.resolve", { fileRef, chatPath }),
    revealFileCard: async (fileRef, chatPath) => {
      if (!navigator.userActivation?.isActive) {
        throw Object.assign(new Error("请点击文件卡片上的打开位置按钮。"), { code: "invalid_request" });
      }
      return sendOp("fileCards.reveal", { fileRef, chatPath });
    },
    addWorkspace: (path, name = "", makeDefault = false) => sendOp("projects.add", { path, name, makeDefault }),
    pickWorkspaceFolder: () => sendOp("projects.pick"),
    getDashboard: (chatPath = null) => sendOp("dashboard.get", chatPath ? { chatPath } : {}),
    getSessionTicket: (cid, path, lookupOnly = false, extra = null) =>
      sendOp("session.ticket", {
        cid,
        path,
        ...(extra?.pending ? { pending: true } : extra?.bindToken ? { bindToken: extra.bindToken } : { lookupOnly: Boolean(lookupOnly) }),
      }),
    setSessionMode: (cid, path, mode) => sendOp("session.mode", { cid, path, mode }),
    enqueueNote: (payload) => sendOp("notes.enqueue", payload || {}),
    cancelNote: (id) => sendOp("notes.cancel", { id }),
    saveProjectPolicy: (projectId, policy, revision) =>
      sendOp("policy.save", { projectId, policy, revision }),
    listApprovals: () => sendOp("approvals.list"),
    decideApproval: (id, decision) => sendOp("approvals.decide", { id, decision }),
    listActivity: (cursor = null) => sendOp("activity.list", { cursor }),
    stopCall: (id) => sendOp("calls.stop", { id }),
    setBridgePaused: (paused) => sendOp("bridge.pause", { paused: Boolean(paused) }),
    saveDomSnapshot: (snapshot) => sendOp("dom.snapshot", { snapshot }),
    saveDebugBundle: (snapshot) => sendOp("debug.bundle", { snapshot }),
    openSidebar: () => sendOp("sidebar.open").catch(() => ({ opened: false })),
    fetchUsageText: (url) => sendOp("usage.fetch", { url }),
    getSkipWebConsent: () => storageGetRaw(SKIP_KEY, false).then(Boolean),
    setSkipWebConsent: (value) => storageSetRaw(SKIP_KEY, Boolean(value)),
    onSkipWebConsentChange: (listener) => storageOnChangeRaw(SKIP_KEY, (v) => listener(Boolean(v))),
    getConnectorName: () => storageGetRaw(CONNECTOR_NAME_KEY, "").then((v) => String(v ?? "").trim()),
    setConnectorName: (value) => storageSetRaw(CONNECTOR_NAME_KEY, String(value ?? "").trim()),
    onConnectorNameChange: (listener) => storageOnChangeRaw(CONNECTOR_NAME_KEY, (v) => listener(String(v ?? "").trim())),
    getProjectAliases: () =>
      storageGetRaw(PROJECT_ALIASES_KEY, null).then((v) =>
        v && typeof v === "object" && !Array.isArray(v) ? v : null
      ),
    setProjectAliases: (value) =>
      storageSetRaw(
        PROJECT_ALIASES_KEY,
        value && typeof value === "object" && !Array.isArray(value) ? value : {}
      ),
    patchProjectAlias: (patch) => sendOp("storage.patchProjectAlias", patch),
    onProjectAliasesChange: (listener) =>
      storageOnChangeRaw(PROJECT_ALIASES_KEY, (v) =>
        listener(v && typeof v === "object" && !Array.isArray(v) ? v : {})
      ),
    getHiddenProjects: () =>
      storageGetRaw(HIDDEN_PROJECTS_KEY, null).then((v) => (Array.isArray(v) ? v : null)),
    setHiddenProjects: (value) =>
      storageSetRaw(
        HIDDEN_PROJECTS_KEY,
        Array.isArray(value)
          ? [...new Set(value.map((x) => String(x ?? "").trim()).filter(Boolean))].slice(0, 128)
          : []
      ),
    onHiddenProjectsChange: (listener) =>
      storageOnChangeRaw(HIDDEN_PROJECTS_KEY, (v) => listener(Array.isArray(v) ? v : [])),
    getDeactivatedPaths: () =>
      storageGetRaw(DEACTIVATED_PATHS_KEY, null).then((v) => (Array.isArray(v) ? v : null)),
    setDeactivatedPaths: (value) =>
      storageSetRaw(DEACTIVATED_PATHS_KEY, Array.isArray(value) ? value.slice(-300) : []),
    patchDeactivatedPath: (patch) => sendOp("storage.patchDeactivatedPath", patch),
    onDeactivatedPathsChange: (listener) =>
      storageOnChangeRaw(DEACTIVATED_PATHS_KEY, (v) => listener(Array.isArray(v) ? v : [])),
    getChatProjects: () =>
      storageGetRaw(CHAT_PROJECTS_KEY, null).then((v) =>
        v && typeof v === "object" && !Array.isArray(v) ? v : null
      ),
    setChatProjects: (value) => {
      const clean = {};
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const entries = Object.entries(value).slice(-200);
        for (const [k, v] of entries) {
          if (typeof k === "string" && typeof v === "string" && k && v) clean[k] = v;
        }
      }
      return storageSetRaw(CHAT_PROJECTS_KEY, clean);
    },
    patchChatProject: (patch) => sendOp("storage.patchChatProject", patch),
    onChatProjectsChange: (listener) =>
      storageOnChangeRaw(CHAT_PROJECTS_KEY, (v) =>
        listener(v && typeof v === "object" && !Array.isArray(v) ? v : {})
      ),
    getHomeProject: () => storageGetRaw(HOME_PROJECT_KEY, "").then((v) => String(v ?? "").trim()),
    setHomeProject: (value) => storageSetRaw(HOME_PROJECT_KEY, String(value ?? "").trim()),
    onHomeProjectChange: (listener) =>
      storageOnChangeRaw(HOME_PROJECT_KEY, (v) => listener(String(v ?? "").trim())),
    getModelLockConfig: async () => {
      const [
        enabled,
        target,
        availableModels,
        currentModel,
        thinkingTarget,
        availableThinkingLevels,
        currentThinkingLevel,
        chatModeTarget,
      ] = await Promise.all([
        storageGetRaw(MODEL_LOCK_ENABLED_KEY, false),
        storageGetRaw(MODEL_LOCK_TARGET_KEY, ""),
        storageGetRaw(AVAILABLE_MODELS_KEY, []),
        storageGetRaw(CURRENT_MODEL_KEY, ""),
        storageGetRaw(THINKING_LOCK_TARGET_KEY, ""),
        storageGetRaw(AVAILABLE_THINKING_LEVELS_KEY, []),
        storageGetRaw(CURRENT_THINKING_LEVEL_KEY, ""),
        storageGetRaw(CHAT_MODE_LOCK_TARGET_KEY, ""),
      ]);
      return {
        enabled: Boolean(enabled),
        target: String(target ?? "").trim(),
        availableModels: Array.isArray(availableModels) ? availableModels : [],
        currentModel: String(currentModel ?? "").trim(),
        thinkingTarget: String(thinkingTarget ?? "").trim(),
        availableThinkingLevels: Array.isArray(availableThinkingLevels) ? availableThinkingLevels : [],
        currentThinkingLevel: String(currentThinkingLevel ?? "").trim(),
        chatModeTarget: normalizeChatModeTarget(chatModeTarget),
      };
    },
    setAvailableModels: (models) =>
      storageSetRaw(
        AVAILABLE_MODELS_KEY,
        Array.isArray(models) ? models.map((x) => String(x ?? "").trim()).filter(Boolean) : []
      ),
    setCurrentModel: (model) => storageSetRaw(CURRENT_MODEL_KEY, String(model ?? "").trim()),
    setModelLockTarget: (target) => storageSetRaw(MODEL_LOCK_TARGET_KEY, String(target ?? "").trim()),
    setAvailableThinkingLevels: (levels) =>
      storageSetRaw(
        AVAILABLE_THINKING_LEVELS_KEY,
        Array.isArray(levels) ? levels.map((x) => String(x ?? "").trim()).filter(Boolean) : []
      ),
    setCurrentThinkingLevel: (level) => storageSetRaw(CURRENT_THINKING_LEVEL_KEY, String(level ?? "").trim()),
    onModelLockConfigChange: (listener) => {
      const unsubs = [
        storageOnChangeRaw(MODEL_LOCK_ENABLED_KEY, (v) => listener({ enabled: Boolean(v) })),
        storageOnChangeRaw(MODEL_LOCK_TARGET_KEY, (v) => listener({ target: String(v ?? "").trim() })),
        storageOnChangeRaw(AVAILABLE_MODELS_KEY, (v) =>
          listener({ availableModels: Array.isArray(v) ? v : [] })
        ),
        storageOnChangeRaw(CURRENT_MODEL_KEY, (v) => listener({ currentModel: String(v ?? "").trim() })),
        storageOnChangeRaw(THINKING_LOCK_TARGET_KEY, (v) => listener({ thinkingTarget: String(v ?? "").trim() })),
        storageOnChangeRaw(AVAILABLE_THINKING_LEVELS_KEY, (v) =>
          listener({ availableThinkingLevels: Array.isArray(v) ? v : [] })
        ),
        storageOnChangeRaw(CURRENT_THINKING_LEVEL_KEY, (v) =>
          listener({ currentThinkingLevel: String(v ?? "").trim() })
        ),
        storageOnChangeRaw(CHAT_MODE_LOCK_TARGET_KEY, (v) =>
          listener({ chatModeTarget: normalizeChatModeTarget(v) })
        ),
      ];
      return () => unsubs.forEach((fn) => fn?.());
    },
    getContextCache: () =>
      storageGetRaw(CONTEXT_CACHE_KEY, null).then((v) =>
        v && typeof v === "object" && !Array.isArray(v) ? v : {}
      ),
    setContextCache: (value) =>
      storageSetRaw(
        CONTEXT_CACHE_KEY,
        value && typeof value === "object" && !Array.isArray(value) ? value : {}
      ),
    getModelTurns: () =>
      storageGetRaw(MODEL_TURNS_KEY, null).then((v) => (Array.isArray(v) ? v : [])),
    setModelTurns: (value) =>
      storageSetRaw(MODEL_TURNS_KEY, Array.isArray(value) ? value.slice(-2000) : []),
    onModelTurnsChange: (listener) =>
      storageOnChangeRaw(MODEL_TURNS_KEY, (v) => listener(Array.isArray(v) ? v : [])),
    getRateLimitMarks: () =>
      storageGetRaw(RATE_LIMIT_MARKS_KEY, null).then((v) => (Array.isArray(v) ? v : [])),
    setRateLimitMarks: (value) =>
      storageSetRaw(RATE_LIMIT_MARKS_KEY, Array.isArray(value) ? value.slice(-30) : []),
  };

  // 允许扩展侧栏主动请求当前 Gemini 标签页读取一次可用模型列表或采集界面结构快照
  try {
    ext?.runtime?.onMessage?.addListener?.((message, _sender, sendResponse) => {
      if (!message || message.channel !== CHANNEL) return false;
      if (message.op === "model.probe") {
        const probeFn = globalThis.__gbModelProbeHandler;
        if (typeof probeFn !== "function") {
          sendResponse({ ok: false, error: { message: "页面控制台尚未就绪" } });
          return false;
        }
        Promise.resolve(probeFn())
          .then((data) => sendResponse({ ok: true, data }))
          .catch((err) => sendResponse({ ok: false, error: { message: err?.message || String(err) } }));
        return true;
      }
      if (message.op === "dom.snapshot.collect") {
        (async () => {
          let snap;
          if (typeof globalThis.__gbDomSnapshotHandler === "function") {
            snap = await globalThis.__gbDomSnapshotHandler();
          } else {
            const snapUrl = ext.runtime.getURL("overlay/dom_snapshot.js");
            const snapMod = await import(snapUrl);
            snap = snapMod.collectGeminiDomSnapshot({
              doc: document,
              extensionVersion: transport.extensionVersion || "",
            });
          }
          let savedPath = "";
          let bundlePath = "";
          try {
            const res = await sendOp("dom.snapshot", { snapshot: snap });
            savedPath = res?.path || "logs\\dom_snapshot.json";
          } catch {
            savedPath = "";
          }
          try {
            const bundleRes = await sendOp("debug.bundle", { snapshot: snap });
            bundlePath = bundleRes?.path || "logs\\debug_bundle.json";
          } catch {
            bundlePath = "";
          }
          return { savedPath, bundlePath, snapshot: snap };
        })()
          .then((data) => sendResponse({ ok: true, data }))
          .catch((err) => sendResponse({ ok: false, error: { message: err?.message || String(err) } }));
        return true;
      }
      return false;
    });
  } catch {}

  try {
    const mod = await (globalThis.browser?.runtime?.getURL
      ? import(browser.runtime.getURL("bridge_overlay.js"))
      : import(chrome.runtime.getURL("bridge_overlay.js")));
    mod.mountGeminiBridgeOverlay({ transport });
  } catch (err) {
    console.error("[Gemini Bridge] 挂载页内控制台失败：", err);
  }
})();
