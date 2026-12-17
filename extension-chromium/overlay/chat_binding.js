import { isHomeUrlPath } from "./dom_helpers.js";
import {
  findLastEditableBlock,
  getEditorPlainText,
  hasConnectorMentionInEditor,
  makeInputEvent,
  moveCaretToEnd,
  normalizeConnectorName,
} from "./connector.js";

const PROJECT_ALIASES_KEY = "gb_project_aliases_v1";
const DEACTIVATED_PATHS_KEY = "gemini_bridge_deactivated_paths_v1";
const CHAT_PROJECTS_KEY = "gemini_bridge_chat_projects_v1";
const HOME_PROJECT_KEY = "gemini_bridge_home_project_v1";
const PROJECT_TAG_PREFIX = "[Gemini Bridge 项目:";
const SESSION_TAG_PREFIX = "[Gemini Bridge 会话:";
const SESSION_PATH_RE = /^\/app\/[\w-]{1,160}$/;
const PROJ_COLOR_COUNT = 8;

export function createChatBindingController(ctx) {
  const { transport, doc, state } = ctx;
  if (!state.sessionTickets || typeof state.sessionTickets !== "object") {
    state.sessionTickets = {};
  }
  if (!state.sessionTicketInjected || typeof state.sessionTicketInjected !== "object") {
    state.sessionTicketInjected = {};
  }
  const sessionTicketInflight = new Map();

  function readLocalProjectAliases() {
    try {
      const raw = globalThis.localStorage?.getItem(PROJECT_ALIASES_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  let projectAliases = readLocalProjectAliases();
  let unsubProjectAliasesStorage = null;
  if (typeof transport.getProjectAliases === "function") {
    Promise.resolve(transport.getProjectAliases())
      .then((saved) => {
        if (ctx.isDestroyed()) return;
        if (saved && typeof saved === "object" && !Array.isArray(saved)) {
          projectAliases = { ...saved };
          try {
            globalThis.localStorage?.setItem(PROJECT_ALIASES_KEY, JSON.stringify(projectAliases));
          } catch {}
          ctx.renderTop();
          ctx.renderBottom();
        } else if (saved === null || saved === undefined) {
          if (Object.keys(projectAliases).length > 0) {
            if (typeof transport.patchProjectAlias === "function") {
              Promise.resolve(transport.patchProjectAlias({ seed: projectAliases })).catch(() => {});
            } else if (typeof transport.setProjectAliases === "function") {
              Promise.resolve(transport.setProjectAliases(projectAliases)).catch(() => {});
            }
          }
        }
      })
      .catch(() => {});
  }
  if (typeof transport.onProjectAliasesChange === "function") {
    unsubProjectAliasesStorage = transport.onProjectAliasesChange((nextMap) => {
      if (ctx.isDestroyed()) return;
      projectAliases = nextMap && typeof nextMap === "object" && !Array.isArray(nextMap) ? { ...nextMap } : {};
      try {
        globalThis.localStorage?.setItem(PROJECT_ALIASES_KEY, JSON.stringify(projectAliases));
      } catch {}
      ctx.renderTop();
      ctx.renderBottom();
    });
  }

  function getProjectDisplayName(p) {
    if (!p) return "";
    const alias = typeof projectAliases[p.id] === "string" ? projectAliases[p.id].trim() : "";
    if (alias) return alias;
    const rawPath = String(p.path || "").replace(/[\\/]+$/, "");
    const base = rawPath.split(/[\\/]/).filter(Boolean).pop();
    return base || p.id || "";
  }

  function setProjectAlias(projectId, nextAlias) {
    if (!projectId) return;
    const cleaned = String(nextAlias ?? "").trim();
    if (cleaned) {
      projectAliases[projectId] = cleaned;
    } else {
      delete projectAliases[projectId];
    }
    if (typeof transport.patchProjectAlias === "function") {
      Promise.resolve(transport.patchProjectAlias({ projectId, alias: cleaned })).catch(() => {});
    } else if (typeof transport.setProjectAliases === "function") {
      Promise.resolve(transport.setProjectAliases({ ...projectAliases })).catch(() => {});
    }
    try {
      globalThis.localStorage?.setItem(PROJECT_ALIASES_KEY, JSON.stringify(projectAliases));
    } catch {}
  }

  function normalizeDeactivatedChatPath(pathname) {
    if (typeof pathname !== "string") return "";
    const trimmed = pathname.trim();
    if (!trimmed.startsWith("/") || isHomeUrlPath(trimmed)) return "";
    const m = trimmed.match(/^\/(?:u\/\d+\/)?app\/([^/?#]+)/);
    if (m && m[1]) return `/app/${m[1]}`;
    return trimmed;
  }

  function isChatPathDeactivated(pathname) {
    const key = normalizeDeactivatedChatPath(pathname);
    return key ? state.userDeactivatedPaths.has(key) : false;
  }

  function readLocalDeactivatedPaths() {
    const out = [];
    try {
      const rawDeactivated = globalThis.localStorage?.getItem(DEACTIVATED_PATHS_KEY);
      if (rawDeactivated) {
        const parsed = JSON.parse(rawDeactivated);
        if (Array.isArray(parsed)) {
          for (const p of parsed) {
            const norm = normalizeDeactivatedChatPath(p);
            if (norm) out.push(norm);
          }
        }
      }
    } catch {}
    return out.slice(-300);
  }
  for (const p of readLocalDeactivatedPaths()) state.userDeactivatedPaths.add(p);

  let unsubDeactivatedPathsStorage = null;
  if (typeof transport.getDeactivatedPaths === "function") {
    Promise.resolve(transport.getDeactivatedPaths())
      .then((saved) => {
        if (ctx.isDestroyed()) return;
        if (Array.isArray(saved)) {
          state.userDeactivatedPaths.clear();
          for (const p of saved.slice(-300)) {
            const norm = normalizeDeactivatedChatPath(p);
            if (norm) state.userDeactivatedPaths.add(norm);
          }
          try {
            globalThis.localStorage?.setItem(
              DEACTIVATED_PATHS_KEY,
              JSON.stringify([...state.userDeactivatedPaths].slice(-300))
            );
          } catch {}
          ctx.renderTop();
          ctx.renderBottom();
        } else if (saved === null || saved === undefined) {
          if (state.userDeactivatedPaths.size > 0) {
            const seed = [...state.userDeactivatedPaths].slice(-300);
            if (typeof transport.patchDeactivatedPath === "function") {
              Promise.resolve(transport.patchDeactivatedPath({ seed })).catch(() => {});
            } else if (typeof transport.setDeactivatedPaths === "function") {
              Promise.resolve(transport.setDeactivatedPaths(seed)).catch(() => {});
            }
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!ctx.isDestroyed()) {
          state.deactivatedPathsReady = true;
          ctx.layout?.syncAnchors?.(false);
        }
      });
  }
  if (typeof transport.onDeactivatedPathsChange === "function") {
    unsubDeactivatedPathsStorage = transport.onDeactivatedPathsChange((nextArr) => {
      if (ctx.isDestroyed()) return;
      state.userDeactivatedPaths.clear();
      if (Array.isArray(nextArr)) {
        for (const p of nextArr.slice(-300)) {
          const norm = normalizeDeactivatedChatPath(p);
          if (norm) state.userDeactivatedPaths.add(norm);
        }
      }
      try {
        globalThis.localStorage?.setItem(
          DEACTIVATED_PATHS_KEY,
          JSON.stringify([...state.userDeactivatedPaths].slice(-300))
        );
      } catch {}
      state.deactivatedPathsReady = true;
      ctx.renderTop();
      ctx.renderBottom();
    });
  }

  function persistDeactivatedPaths() {
    const arr = [...state.userDeactivatedPaths].slice(-300);
    if (typeof transport.setDeactivatedPaths === "function") {
      Promise.resolve(transport.setDeactivatedPaths(arr)).catch(() => {});
    }
    try {
      globalThis.localStorage?.setItem(DEACTIVATED_PATHS_KEY, JSON.stringify(arr));
    } catch {}
  }

  function markChatPathDeactivated(pathname) {
    const norm = normalizeDeactivatedChatPath(pathname);
    if (!norm) return;
    if (!state.userDeactivatedPaths.has(norm)) {
      state.userDeactivatedPaths.add(norm);
      if (typeof transport.patchDeactivatedPath === "function") {
        try {
          globalThis.localStorage?.setItem(
            DEACTIVATED_PATHS_KEY,
            JSON.stringify([...state.userDeactivatedPaths].slice(-300))
          );
        } catch {}
        Promise.resolve(transport.patchDeactivatedPath({ path: norm, deactivated: true })).catch(() => {});
      } else {
        persistDeactivatedPaths();
      }
    }
  }

  function unmarkChatPathDeactivated(pathname) {
    const norm = normalizeDeactivatedChatPath(pathname);
    if (!norm) return;
    if (state.userDeactivatedPaths.delete(norm)) {
      if (typeof transport.patchDeactivatedPath === "function") {
        try {
          globalThis.localStorage?.setItem(
            DEACTIVATED_PATHS_KEY,
            JSON.stringify([...state.userDeactivatedPaths].slice(-300))
          );
        } catch {}
        Promise.resolve(transport.patchDeactivatedPath({ path: norm, deactivated: false })).catch(() => {});
      } else {
        persistDeactivatedPaths();
      }
    }
  }

  function normalizeChatProjectMap(raw) {
    const out = {};
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
    const entries = Object.entries(raw).slice(-200);
    for (const [k, v] of entries) {
      const norm = normalizeDeactivatedChatPath(k);
      const pid = typeof v === "string" ? v.trim() : "";
      if (norm && pid) out[norm] = pid;
    }
    return out;
  }

  function hashProjectId(projectId) {
    let h = 2166136261;
    const s = String(projectId || "");
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function getProjectColorIndex(projectId, projects = state.dashboard?.projects) {
    const pid = String(projectId || "").trim();
    if (!pid) return 0;
    const list = Array.isArray(projects) ? projects : [];
    if (list.length <= 1) return hashProjectId(pid) % PROJ_COLOR_COUNT;
    const sortedIds = [...new Set(list.map((p) => String(p?.id || "").trim()).filter(Boolean))].sort();
    const used = new Set();
    const map = new Map();
    for (const id of sortedIds) {
      let slot = hashProjectId(id) % PROJ_COLOR_COUNT;
      for (let step = 0; step < PROJ_COLOR_COUNT; step += 1) {
        const candidate = (slot + step) % PROJ_COLOR_COUNT;
        if (!used.has(candidate)) {
          slot = candidate;
          break;
        }
      }
      used.add(slot);
      map.set(id, slot);
    }
    return map.has(pid) ? map.get(pid) : hashProjectId(pid) % PROJ_COLOR_COUNT;
  }

  function readLocalHomeProject() {
    try {
      return String(globalThis.localStorage?.getItem(HOME_PROJECT_KEY) || "").trim();
    } catch {
      return "";
    }
  }
  state.homeProjectId = readLocalHomeProject();

  function getHomeProjectId() {
    return typeof state.homeProjectId === "string" ? state.homeProjectId.trim() : "";
  }

  function setHomeProjectId(projectId) {
    const pid = typeof projectId === "string" ? projectId.trim() : "";
    if (!pid) return;
    state.homeProjectId = pid;
    if (typeof transport.setHomeProject === "function") {
      Promise.resolve(transport.setHomeProject(pid)).catch(() => {});
    }
    try {
      globalThis.localStorage?.setItem(HOME_PROJECT_KEY, pid);
    } catch {}
  }

  function clearHomeProjectId() {
    state.homeProjectId = "";
    if (typeof transport.setHomeProject === "function") {
      Promise.resolve(transport.setHomeProject("")).catch(() => {});
    }
    try {
      globalThis.localStorage?.removeItem(HOME_PROJECT_KEY);
    } catch {}
  }

  function readLocalChatProjects() {
    try {
      const raw = globalThis.localStorage?.getItem(CHAT_PROJECTS_KEY);
      if (raw) return normalizeChatProjectMap(JSON.parse(raw));
    } catch {}
    return {};
  }
  state.chatProjects = readLocalChatProjects();

  function persistChatProjects() {
    const clean = normalizeChatProjectMap(state.chatProjects);
    state.chatProjects = clean;
    if (typeof transport.setChatProjects === "function") {
      Promise.resolve(transport.setChatProjects(clean)).catch(() => {});
    }
    try {
      globalThis.localStorage?.setItem(CHAT_PROJECTS_KEY, JSON.stringify(clean));
    } catch {}
  }

  function getBoundProjectForPath(pathname = location.pathname || "/") {
    const norm = normalizeDeactivatedChatPath(pathname);
    if (!norm) return "";
    return state.chatProjects[norm] || "";
  }

  function bindProjectToChatPath(pathname, projectId, { resetInjected = false } = {}) {
    const pid = typeof projectId === "string" ? projectId.trim() : "";
    if (!pid) return;
    const norm = normalizeDeactivatedChatPath(pathname);
    if (norm) {
      if (state.chatProjects[norm] !== pid) {
        state.chatProjects[norm] = pid;
        if (typeof transport.patchChatProject === "function") {
          try {
            globalThis.localStorage?.setItem(CHAT_PROJECTS_KEY, JSON.stringify(normalizeChatProjectMap(state.chatProjects)));
          } catch {}
          Promise.resolve(transport.patchChatProject({ path: norm, projectId: pid })).catch(() => {});
        } else {
          persistChatProjects();
        }
      }
      if (resetInjected && state.chatProjectInjected[norm] !== pid) {
        delete state.chatProjectInjected[norm];
      }
    }
  }

  function detectBoundProjectFromDom(targetDoc = doc, validIds = null) {
    if (!targetDoc || typeof targetDoc.querySelectorAll !== "function") return "";
    const userTurns = targetDoc.querySelectorAll(
      'user-query, user-query-content, .user-query-container, .query-text, [data-message-author-role="user"]'
    );
    let latestPid = "";
    const tagRe = /\[Gemini Bridge 项目:\s*([^\]|\s]+)/g;
    for (const node of userTurns) {
      if (!node || node.isConnected === false) continue;
      const txt = String(node.textContent || "");
      if (!txt.includes(PROJECT_TAG_PREFIX)) continue;
      tagRe.lastIndex = 0;
      let m;
      while ((m = tagRe.exec(txt)) !== null) {
        const candidate = String(m[1] || "").trim();
        if (!candidate) continue;
        if (validIds && !validIds.has(candidate)) continue;
        latestPid = candidate;
      }
    }
    return latestPid;
  }

  function applyBoundProjectForCurrentPath(dash = state.dashboard) {
    if (!dash || !Array.isArray(dash.projects) || dash.projects.length === 0) return false;
    const validIds = new Set(dash.projects.map((p) => p.id));
    const defId = (dash.projects.find((p) => p.isDefault) ?? dash.projects[0])?.id || "";
    const curPath = location.pathname || "/";
    if (isHomeUrlPath(curPath)) {
      const homePid = getHomeProjectId();
      const targetId = (homePid && validIds.has(homePid) && homePid) || defId;
      if (targetId && state.selectedProjectId !== targetId) {
        state.selectedProjectId = targetId;
        ctx.syncPolicySelection(true);
        return true;
      }
      return false;
    }
    let bound = getBoundProjectForPath(curPath);
    if (!bound || !validIds.has(bound)) {
      const domBound = detectBoundProjectFromDom(doc, validIds);
      if (domBound) {
        bound = domBound;
        bindProjectToChatPath(curPath, domBound);
        const norm = normalizeDeactivatedChatPath(curPath);
        if (norm && !state.chatProjectInjected[norm]) {
          state.chatProjectInjected[norm] = domBound;
        }
      }
    }
    const homePid = getHomeProjectId();
    const targetId =
      (bound && validIds.has(bound) && bound) ||
      (homePid && validIds.has(homePid) && homePid) ||
      defId;
    if (targetId && state.selectedProjectId !== targetId) {
      state.selectedProjectId = targetId;
      ctx.syncPolicySelection(true);
      return true;
    }
    return false;
  }

  function getNormalizedSessionPath(pathname = location.pathname || "/") {
    const norm = normalizeDeactivatedChatPath(pathname);
    return SESSION_PATH_RE.test(norm) ? norm : "";
  }

  function getActiveSessionConnectionId(dash = state.dashboard) {
    if (state.selectedConnectionId) return state.selectedConnectionId;
    const list = Array.isArray(dash?.connections) ? dash.connections : [];
    return list[0]?.id || "";
  }

  function getSessionTicketForPath(pathname = location.pathname || "/") {
    const norm = getNormalizedSessionPath(pathname);
    if (!norm) return "";
    const cached = state.sessionTickets?.[norm]?.token;
    if (typeof cached === "string" && cached) return cached;
    const dashSess = state.dashboard?.chatSession;
    if (dashSess && dashSess.path === norm && typeof dashSess.sessionToken === "string" && dashSess.sessionToken) {
      state.sessionTickets[norm] = {
        token: dashSess.sessionToken,
        mode: dashSess.mode || "inherit",
        revision: dashSess.revision || 1,
        cid: dashSess.cid || "",
      };
      return dashSess.sessionToken;
    }
    return "";
  }

  function getSessionModeForPath(pathname = location.pathname || "/") {
    const norm = getNormalizedSessionPath(pathname);
    if (!norm) return "inherit";
    const dashSess = state.dashboard?.chatSession;
    if (dashSess && dashSess.path === norm && dashSess.mode) return dashSess.mode;
    return state.sessionTickets?.[norm]?.mode || "inherit";
  }

  function detectInjectedTicketFromDom(targetDoc = doc) {
    if (!targetDoc || typeof targetDoc.querySelectorAll !== "function") return "";
    const userTurns = targetDoc.querySelectorAll(
      'user-query, user-query-content, .user-query-container, .query-text, [data-message-author-role="user"]'
    );
    let latestTicket = "";
    const ticketRe = /会话:\s*(GB-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4})/gi;
    for (const node of userTurns) {
      if (!node || node.isConnected === false) continue;
      const txt = String(node.textContent || "");
      if (!txt.includes("会话:")) continue;
      ticketRe.lastIndex = 0;
      let m;
      while ((m = ticketRe.exec(txt)) !== null) {
        if (m[1]) latestTicket = m[1].toUpperCase();
      }
    }
    return latestTicket;
  }

  async function ensureSessionTicketForCurrentPath(options = {}) {
    const norm = getNormalizedSessionPath(options.pathname ?? location.pathname ?? "/");
    if (!norm) return null;
    const dash = state.dashboard;
    if (!dash?.capabilities?.sessionTickets || typeof transport.getSessionTicket !== "function") {
      return null;
    }
    if (dash.chatSession && dash.chatSession.path === norm && dash.chatSession.sessionToken && !options.force) {
      const entry = {
        token: dash.chatSession.sessionToken,
        mode: dash.chatSession.mode || "inherit",
        revision: dash.chatSession.revision || 1,
        cid: dash.chatSession.cid || "",
      };
      state.sessionTickets[norm] = entry;
      return entry;
    }
    if (!options.force && state.sessionTickets?.[norm]?.token) {
      return state.sessionTickets[norm];
    }
    const cid = options.cid || getActiveSessionConnectionId(dash);
    if (!cid) return null;
    const inflightKey = `${cid}:${norm}`;
    if (sessionTicketInflight.has(inflightKey)) {
      return sessionTicketInflight.get(inflightKey);
    }
    const req = Promise.resolve(transport.getSessionTicket(cid, norm, Boolean(options.lookupOnly)))
      .then((res) => {
        if (ctx.isDestroyed?.()) return null;
        if (res?.sessionToken) {
          const entry = {
            token: res.sessionToken,
            mode: res.mode || "inherit",
            revision: res.revision || 1,
            cid,
          };
          state.sessionTickets[norm] = entry;
          if (state.dashboard) {
            state.dashboard.chatSession = {
              cid,
              path: norm,
              sessionToken: entry.token,
              mode: entry.mode,
              revision: entry.revision,
            };
          }
          ctx.renderTop?.();
          ctx.renderBottom?.();
          return entry;
        }
        return null;
      })
      .catch(() => null)
      .finally(() => {
        sessionTicketInflight.delete(inflightKey);
      });
    sessionTicketInflight.set(inflightKey, req);
    return req;
  }

  function appendProjectTagToEditor(editor, projectId, { isSwitch = false, sessionTicket = "" } = {}) {
    if (!editor) return false;
    const pid = typeof projectId === "string" ? projectId.trim() : "";
    const ticket = typeof sessionTicket === "string" ? sessionTicket.trim() : "";
    if (!pid && !ticket) return false;
    let tagLine;
    if (pid) {
      if (isSwitch) {
        tagLine = ticket
          ? `${PROJECT_TAG_PREFIX} ${pid} | 已切换项目，请忽略上文旧项目路径与规则并重新调用 file_access_scope | 会话: ${ticket}]`
          : `${PROJECT_TAG_PREFIX} ${pid} | 已切换项目，请忽略上文旧项目路径与规则并重新调用 file_access_scope]`;
      } else {
        tagLine = ticket
          ? `${PROJECT_TAG_PREFIX} ${pid} | 会话: ${ticket}]`
          : `${PROJECT_TAG_PREFIX} ${pid}]`;
      }
    } else {
      tagLine = `${SESSION_TAG_PREFIX} ${ticket}]`;
    }
    const curText = getEditorPlainText(editor);
    if (curText.includes(PROJECT_TAG_PREFIX) || curText.includes(SESSION_TAG_PREFIX)) return false;

    const hasInsertedTag = (text) =>
      String(text || "").includes(PROJECT_TAG_PREFIX) || String(text || "").includes(SESSION_TAG_PREFIX);

    if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
      const base = String(editor.value ?? "");
      editor.value = base.endsWith("\n") ? `${base}${tagLine}` : `${base}\n${tagLine}`;
      editor.dispatchEvent(new Event("input", { bubbles: true }));
      return true;
    }

    const insertText = `\n${tagLine}`;
    if (typeof doc.execCommand === "function") {
      try {
        editor.focus?.();
        moveCaretToEnd(editor, doc);
        const ok = doc.execCommand("insertText", false, insertText);
        if (ok && hasInsertedTag(getEditorPlainText(editor))) {
          return true;
        }
      } catch {}
    }

    try {
      const block = findLastEditableBlock(editor) || editor;
      const textNode = doc.createTextNode(insertText);
      block.appendChild(textNode);
      const inp = makeInputEvent("input", "insertText", insertText);
      if (inp) editor.dispatchEvent(inp);
      return hasInsertedTag(getEditorPlainText(editor));
    } catch {
      return false;
    }
  }

  function maybeInjectProjectTagBeforeSend(editor) {
    if (!editor || !state.dashboard) {
      return false;
    }
    const curPathNow = location.pathname || "/";
    const curDeactivated = isHomeUrlPath(curPathNow)
      ? state.userDeactivatedHome
      : isChatPathDeactivated(curPathNow);
    if (curDeactivated) return false;
    const hasMention = hasConnectorMentionInEditor(editor, ctx.effectiveConnectorName());
    if (!hasMention && !ctx.isConnectorActiveNow()) return false;

    const projects = Array.isArray(state.dashboard.projects) ? state.dashboard.projects : [];
    const bound = isHomeUrlPath(curPathNow) ? getHomeProjectId() : getBoundProjectForPath(curPathNow);
    const validIds = new Set(projects.map((p) => p.id));
    const targetProjectId =
      projects.length > 0
        ? (state.selectedProjectId && validIds.has(state.selectedProjectId) && state.selectedProjectId) ||
          (bound && validIds.has(bound) && bound) ||
          (projects.find((p) => p.isDefault) ?? projects[0])?.id ||
          ""
        : "";

    if (isHomeUrlPath(curPathNow)) {
      if (!targetProjectId) return false;
      state.pendingHomeProjectId = targetProjectId;
      state.pendingHomeProjectTransferAt = Date.now();
      return appendProjectTagToEditor(editor, targetProjectId);
    }

    const norm = normalizeDeactivatedChatPath(curPathNow);
    if (!norm) return false;
    if (targetProjectId && state.chatProjects[norm] !== targetProjectId) {
      state.chatProjects[norm] = targetProjectId;
      if (typeof transport.patchChatProject === "function") {
        try {
          globalThis.localStorage?.setItem(CHAT_PROJECTS_KEY, JSON.stringify(normalizeChatProjectMap(state.chatProjects)));
        } catch {}
        Promise.resolve(transport.patchChatProject({ path: norm, projectId: targetProjectId })).catch(() => {});
      } else {
        persistChatProjects();
      }
    }

    const sessionTicket = getSessionTicketForPath(curPathNow);
    if (sessionTicket && !state.sessionTicketInjected[norm]) {
      const domTicket = detectInjectedTicketFromDom(doc);
      if (domTicket === sessionTicket) {
        state.sessionTicketInjected[norm] = sessionTicket;
      }
    }
    const needProject = Boolean(targetProjectId && state.chatProjectInjected[norm] !== targetProjectId);
    const needTicket = Boolean(sessionTicket && state.sessionTicketInjected[norm] !== sessionTicket);
    if (!needProject && !needTicket) return false;

    let isSwitch = false;
    if (needProject) {
      const prevInjected = state.chatProjectInjected[norm] || "";
      const domBound = detectBoundProjectFromDom(doc, validIds);
      isSwitch = Boolean(
        (prevInjected && prevInjected !== targetProjectId) ||
          (domBound && domBound !== targetProjectId) ||
          (!prevInjected && !domBound && hasBridgeHistoryInDom(doc, ctx.effectiveConnectorName?.() || ""))
      );
    }
    if (
      appendProjectTagToEditor(editor, needProject ? targetProjectId : "", {
        isSwitch,
        sessionTicket: needTicket ? sessionTicket : "",
      })
    ) {
      if (needProject) state.chatProjectInjected[norm] = targetProjectId;
      if (needTicket) state.sessionTicketInjected[norm] = sessionTicket;
      return true;
    }
    return false;
  }

  function normalizeMatchPath(rawPath) {
    return String(rawPath || "")
      .trim()
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .toLowerCase();
  }

  function pathStartsWithDir(candidateNorm, rootNorm) {
    if (!candidateNorm || !rootNorm) return false;
    if (candidateNorm === rootNorm) return true;
    return candidateNorm.startsWith(`${rootNorm}/`);
  }

  function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function matchProjectToken(text, token) {
    const raw = String(token || "").trim();
    if (!raw) return false;
    const hasCjk = /[\u4e00-\u9fff]/.test(raw);
    if (hasCjk) {
      if (raw.length < 2) return false;
      return text.includes(raw);
    }
    if (raw.length < 3) return false;
    const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(raw)}(?![A-Za-z0-9_])`, "i");
    return re.test(text);
  }

  function collectProjectTokens(p) {
    if (!p) return [];
    const tokens = new Set();
    const disp = getProjectDisplayName(p).trim();
    if (disp) tokens.add(disp);
    const id = String(p.id || "").trim();
    if (id && id.toLowerCase() !== "default") tokens.add(id);
    const rawPath = String(p.path || "").replace(/[\\/]+$/, "");
    const folder = rawPath.split(/[\\/]/).filter(Boolean).pop() || "";
    if (folder) tokens.add(folder);
    return [...tokens].sort((a, b) => b.length - a.length);
  }

  function detectProjectMismatch(rawText, currentProjectId, projects = state.dashboard?.projects, connectorName = "") {
    const list = Array.isArray(projects) ? projects : [];
    if (list.length <= 1 || !currentProjectId) return null;
    const currentProj = list.find((p) => p.id === currentProjectId);
    if (!currentProj) return null;

    let workingText = String(rawText || "");
    if (!workingText.trim()) return null;

    // 剥离 @[连接名] 与项目/会话标签本身，避免“Gemini Bridge”误撞名为“GeminiBridge”的项目
    workingText = workingText.replace(/\[Gemini Bridge 项目:[^\]]*\]/gi, " ");
    workingText = workingText.replace(/\[Gemini Bridge 会话:[^\]]*\]/gi, " ");
    const normConn = normalizeConnectorName(connectorName).trim();
    if (normConn) {
      const connEsc = escapeRegExp(normConn);
      workingText = workingText.replace(new RegExp(`@${connEsc}`, "gi"), " ");
    }
    workingText = workingText.replace(/@Gemini\s+Bridge/gi, " ");

    // 1. 优先检测显式本地路径归属（最长前缀胜出，兼容父子目录嵌套如 workspace vs workspace\GeminiBridge）
    const pathMatches = new Map();
    const pathRe = /(?:[A-Za-z]:[\\/][^\s"'`<>|*?]+|\/(?:Users|home|tmp|var|opt|mnt|Volumes|d|c)\/[^\s"'`<>|*?]+)/g;
    const roots = list
      .map((p) => ({ project: p, rootNorm: normalizeMatchPath(p.path) }))
      .filter((x) => x.rootNorm.length >= 2)
      .sort((a, b) => b.rootNorm.length - a.rootNorm.length);

    let strippedForKeyword = workingText;
    let pm;
    while ((pm = pathRe.exec(workingText)) !== null) {
      const rawHit = pm[0];
      const normHit = normalizeMatchPath(rawHit);
      const owner = roots.find((r) => pathStartsWithDir(normHit, r.rootNorm));
      if (owner) {
        strippedForKeyword = strippedForKeyword.replace(rawHit, " ");
        if (owner.project.id !== currentProjectId) {
          if (!pathMatches.has(owner.project.id)) {
            pathMatches.set(owner.project.id, { project: owner.project, token: rawHit });
          }
        }
      }
    }

    if (pathMatches.size > 0) {
      const hits = [...pathMatches.values()];
      return {
        reason: "path",
        matchedProjects: hits.map((h) => h.project),
        matchedTokens: hits.map((h) => h.token),
      };
    }

    // 2. 关键词/别名防呆：若正文直接提到当前项目，则放行（避免跨项目对比类提问误报）
    const curTokens = collectProjectTokens(currentProj);
    if (curTokens.some((tok) => matchProjectToken(strippedForKeyword, tok))) {
      return null;
    }

    const kwMatches = [];
    for (const p of list) {
      if (!p || p.id === currentProjectId) continue;
      const tokens = collectProjectTokens(p);
      const hitTok = tokens.find((tok) => matchProjectToken(strippedForKeyword, tok));
      if (hitTok) {
        kwMatches.push({ project: p, token: hitTok });
      }
    }

    if (kwMatches.length === 0) return null;
    return {
      reason: "keyword",
      matchedProjects: kwMatches.map((h) => h.project),
      matchedTokens: kwMatches.map((h) => h.token),
    };
  }

  function hasBridgeHistoryInDom(targetDoc = doc, connectorName = "") {
    if (!targetDoc || typeof targetDoc.querySelectorAll !== "function") return false;
    const normConn = normalizeConnectorName(connectorName).toLowerCase();
    const userTurns = targetDoc.querySelectorAll(
      'user-query, user-query-content, .user-query-container, .query-text, [data-message-author-role="user"]'
    );
    for (const node of userTurns) {
      if (!node || node.isConnected === false) continue;
      const txt = String(node.textContent || "");
      if (txt.includes(PROJECT_TAG_PREFIX)) return true;
      if (normConn.length >= 2 && typeof node.querySelectorAll === "function") {
        const chips = node.querySelectorAll(
          '[data-extension-name], [data-mention], [class*="mention"], [class*="chip"]'
        );
        for (const chip of chips) {
          const chipTxt = normalizeConnectorName(
            chip.textContent || chip.getAttribute?.("data-extension-name") || ""
          ).toLowerCase();
          if (chipTxt === normConn || chipTxt.startsWith(normConn)) return true;
        }
      }
    }

    const keywords = ["gemini bridge"];
    if (normConn.length >= 3 && !keywords.includes(normConn)) keywords.push(normConn);
    for (const conn of state.dashboard?.connections ?? []) {
      const lbl = normalizeConnectorName(conn?.label || "").toLowerCase();
      if (lbl.length >= 3 && !keywords.includes(lbl)) keywords.push(lbl);
    }

    const modelTurns = targetDoc.querySelectorAll(
      'model-response, message-content, .model-response-text, [data-message-author-role="model"], [data-message-author-role="assistant"]'
    );
    for (const resp of modelTurns) {
      if (!resp || resp.isConnected === false || typeof resp.querySelectorAll !== "function") continue;
      const toolEls = resp.querySelectorAll(
        'remy-tool-call, remy-confirmation-card, remy-confirmation-card-v2, [class*="tool-call"], [class*="extension-call"]'
      );
      for (const elNode of toolEls) {
        if (!elNode || elNode.isConnected === false) continue;
        const txt = String(elNode.textContent || "").toLowerCase();
        if (keywords.some((k) => txt.includes(k))) return true;
      }
    }
    return false;
  }

  function hasBridgeEvidenceForChat(pathname = location.pathname || "/", targetDoc = doc) {
    if (isHomeUrlPath(pathname)) return true;
    const norm = normalizeDeactivatedChatPath(pathname);
    if (norm && state.chatProjects[norm]) return true;
    if (state.activatedChatPaths?.has?.(pathname) || (norm && state.activatedChatPaths?.has?.(norm))) {
      return true;
    }
    return hasBridgeHistoryInDom(targetDoc, ctx.effectiveConnectorName?.() || "");
  }

  let unsubChatProjectsStorage = null;
  if (typeof transport.getChatProjects === "function") {
    Promise.resolve(transport.getChatProjects())
      .then((saved) => {
        if (ctx.isDestroyed()) return;
        if (saved && typeof saved === "object" && !Array.isArray(saved)) {
          state.chatProjects = normalizeChatProjectMap(saved);
          try {
            globalThis.localStorage?.setItem(CHAT_PROJECTS_KEY, JSON.stringify(state.chatProjects));
          } catch {}
          if (applyBoundProjectForCurrentPath()) {
            ctx.renderAll();
          }
        } else if (saved === null || saved === undefined) {
          if (Object.keys(state.chatProjects).length > 0) {
            if (typeof transport.patchChatProject === "function") {
              Promise.resolve(transport.patchChatProject({ seed: state.chatProjects })).catch(() => {});
            } else if (typeof transport.setChatProjects === "function") {
              Promise.resolve(transport.setChatProjects(state.chatProjects)).catch(() => {});
            }
          }
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!ctx.isDestroyed()) {
          state.chatProjectsReady = true;
          ctx.layout?.syncAnchors?.(false);
        }
      });
  }
  if (typeof transport.onChatProjectsChange === "function") {
    unsubChatProjectsStorage = transport.onChatProjectsChange((nextMap) => {
      if (ctx.isDestroyed()) return;
      state.chatProjects = normalizeChatProjectMap(nextMap);
      try {
        globalThis.localStorage?.setItem(CHAT_PROJECTS_KEY, JSON.stringify(state.chatProjects));
      } catch {}
      state.chatProjectsReady = true;
      if (applyBoundProjectForCurrentPath()) {
        ctx.renderAll();
      }
    });
  }

  let unsubHomeProjectStorage = null;
  if (typeof transport.getHomeProject === "function") {
    Promise.resolve(transport.getHomeProject())
      .then((saved) => {
        if (ctx.isDestroyed()) return;
        const cleaned = typeof saved === "string" ? saved.trim() : "";
        if (cleaned) {
          if (state.homeProjectId !== cleaned) {
            state.homeProjectId = cleaned;
            try {
              globalThis.localStorage?.setItem(HOME_PROJECT_KEY, cleaned);
            } catch {}
          }
          if (applyBoundProjectForCurrentPath()) {
            ctx.renderAll();
          }
        } else if (state.homeProjectId && typeof transport.setHomeProject === "function") {
          Promise.resolve(transport.setHomeProject(state.homeProjectId)).catch(() => {});
        }
      })
      .catch(() => {});
  }
  if (typeof transport.onHomeProjectChange === "function") {
    unsubHomeProjectStorage = transport.onHomeProjectChange((nextPid) => {
      if (ctx.isDestroyed()) return;
      const cleaned = typeof nextPid === "string" ? nextPid.trim() : "";
      if (!cleaned) return;
      state.homeProjectId = cleaned;
      try {
        globalThis.localStorage?.setItem(HOME_PROJECT_KEY, cleaned);
      } catch {}
      if (applyBoundProjectForCurrentPath()) {
        ctx.renderAll();
      }
    });
  }

  function destroy() {
    unsubProjectAliasesStorage?.();
    unsubDeactivatedPathsStorage?.();
    unsubChatProjectsStorage?.();
    unsubHomeProjectStorage?.();
  }

  return {
    getProjectDisplayName,
    setProjectAlias,
    getProjectColorIndex,
    normalizeDeactivatedChatPath,
    getNormalizedSessionPath,
    getActiveSessionConnectionId,
    getSessionTicketForPath,
    getSessionModeForPath,
    ensureSessionTicketForCurrentPath,
    isChatPathDeactivated,
    markChatPathDeactivated,
    unmarkChatPathDeactivated,
    getHomeProjectId,
    setHomeProjectId,
    clearHomeProjectId,
    getBoundProjectForPath,
    bindProjectToChatPath,
    detectBoundProjectFromDom,
    applyBoundProjectForCurrentPath,
    maybeInjectProjectTagBeforeSend,
    detectProjectMismatch,
    hasBridgeHistoryInDom,
    hasBridgeEvidenceForChat,
    destroy,
  };
}
