import { isHomeUrlPath, MODEL_REPLY_SELECTOR, queryUserTurns } from "./dom_helpers.js";
import { normalizeConnectorName } from "./mention_menu.js";
import { createEditorAdapter } from "./editor_adapter.js";
import {
  detectBoundProjectFromDom as matchBoundProjectFromDom,
  detectInjectedTicketFromDom as matchInjectedTicketFromDom,
  detectProjectMismatch as matchProjectMismatch,
} from "./project_matcher.js";

const PROJECT_ALIASES_KEY = "gb_project_aliases_v1";
const HIDDEN_PROJECTS_KEY = "gb_hidden_projects_v1";
const DEACTIVATED_PATHS_KEY = "gemini_bridge_deactivated_paths_v1";
const CHAT_PROJECTS_KEY = "gemini_bridge_chat_projects_v1";
const HOME_PROJECT_KEY = "gemini_bridge_home_project_v1";
const PROJECT_TAG_PREFIX = "[Gemini Bridge 项目:";
const SESSION_TAG_PREFIX = "[Gemini Bridge 会话:";
const SESSION_PATH_RE = /^\/app\/[\w-]{1,160}$/;
const PENDING_TICKET_TTL_MS = 12 * 3600_000;
const PROJ_COLOR_COUNT = 8;

const readLocal = (key, parseJson = false, fallback = null) => {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (!raw) return fallback;
    return parseJson ? JSON.parse(raw) : raw;
  } catch { return fallback; }
};
const writeLocal = (key, value, asJson = false) => {
  try { globalThis.localStorage?.setItem(key, asJson ? JSON.stringify(value) : String(value)); } catch {}
};

export function createChatBindingController(ctx) {
  const { transport, doc, state } = ctx;
  const adapter = ctx.editorAdapter || createEditorAdapter({ doc });
  if (!state.sessionTickets || typeof state.sessionTickets !== "object") state.sessionTickets = {};
  if (!state.sessionTicketInjected || typeof state.sessionTicketInjected !== "object") state.sessionTicketInjected = {};
  if (!state.pendingBindInflight || typeof state.pendingBindInflight !== "object") state.pendingBindInflight = {};
  const sessionTicketInflight = new Map();
  let pendingHomeTicketInflight = null;
  let pendingHomeTicketInflightCid = "";
  const isObj = (v) => Boolean(v && typeof v === "object" && !Array.isArray(v));
  const rawAliases = readLocal(PROJECT_ALIASES_KEY, true, {});
  let projectAliases = isObj(rawAliases) ? rawAliases : {};
  const normalizeHiddenProjectList = (raw) => {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      const pid = typeof item === "string" ? item.trim() : "";
      if (pid && !seen.has(pid)) {
        seen.add(pid);
        out.push(pid);
        if (out.length >= 128) break;
      }
    }
    return out;
  };
  let hiddenProjectSet = new Set(normalizeHiddenProjectList(readLocal(HIDDEN_PROJECTS_KEY, true, [])));

  function isProjectHidden(projectId) {
    const pid = typeof projectId === "string" ? projectId.trim() : "";
    return pid ? hiddenProjectSet.has(pid) : false;
  }

  function getHiddenProjectIds() {
    return [...hiddenProjectSet];
  }

  function setProjectHidden(projectId, hidden) {
    const pid = typeof projectId === "string" ? projectId.trim() : "";
    if (!pid) return false;
    const nextHidden = Boolean(hidden);
    const changed = nextHidden ? !hiddenProjectSet.has(pid) : hiddenProjectSet.has(pid);
    if (!changed) return false;
    if (nextHidden) hiddenProjectSet.add(pid);
    else hiddenProjectSet.delete(pid);
    const arr = [...hiddenProjectSet].slice(0, 128);
    if (typeof transport.setHiddenProjects === "function") {
      Promise.resolve(transport.setHiddenProjects(arr)).catch(() => {});
    }
    writeLocal(HIDDEN_PROJECTS_KEY, arr, true);
    return true;
  }

  function toggleProjectHidden(projectId) {
    return setProjectHidden(projectId, !isProjectHidden(projectId));
  }

  function getProjectDisplayName(p) {
    if (!p) return "";
    const alias = typeof projectAliases[p.id] === "string" ? projectAliases[p.id].trim() : "";
    if (alias) return alias;
    return String(p.path || "").replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() || p.id || "";
  }

  function setProjectAlias(projectId, nextAlias) {
    if (!projectId) return;
    const cleaned = String(nextAlias ?? "").trim();
    if (cleaned) projectAliases[projectId] = cleaned; else delete projectAliases[projectId];
    if (typeof transport.patchProjectAlias === "function") Promise.resolve(transport.patchProjectAlias({ projectId, alias: cleaned })).catch(() => {});
    else if (typeof transport.setProjectAliases === "function") Promise.resolve(transport.setProjectAliases({ ...projectAliases })).catch(() => {});
    writeLocal(PROJECT_ALIASES_KEY, projectAliases, true);
  }

  function normalizeDeactivatedChatPath(pathname) {
    if (typeof pathname !== "string") return "";
    const trimmed = pathname.trim();
    if (!trimmed.startsWith("/") || isHomeUrlPath(trimmed)) return "";
    const m = trimmed.match(/^\/(?:u\/\d+\/)?app\/([^/?#]+)/);
    return m?.[1] ? `/app/${m[1]}` : trimmed;
  }

  function isChatPathDeactivated(pathname) {
    const key = normalizeDeactivatedChatPath(pathname);
    return key ? state.userDeactivatedPaths.has(key) : false;
  }

  const rawDeact = readLocal(DEACTIVATED_PATHS_KEY, true, []);
  if (Array.isArray(rawDeact)) {
    for (const p of rawDeact.slice(-300)) {
      const norm = normalizeDeactivatedChatPath(p);
      if (norm) state.userDeactivatedPaths.add(norm);
    }
  }

  function persistDeactivatedPaths() {
    const arr = [...state.userDeactivatedPaths].slice(-300);
    if (typeof transport.setDeactivatedPaths === "function") Promise.resolve(transport.setDeactivatedPaths(arr)).catch(() => {});
    writeLocal(DEACTIVATED_PATHS_KEY, arr, true);
  }

  function toggleChatPathDeactivated(pathname, deactivated) {
    const norm = normalizeDeactivatedChatPath(pathname);
    if (!norm) return;
    const changed = deactivated ? !state.userDeactivatedPaths.has(norm) : state.userDeactivatedPaths.has(norm);
    if (!changed) return;
    if (deactivated) state.userDeactivatedPaths.add(norm);
    else state.userDeactivatedPaths.delete(norm);
    if (typeof transport.patchDeactivatedPath === "function") {
      writeLocal(DEACTIVATED_PATHS_KEY, [...state.userDeactivatedPaths].slice(-300), true);
      Promise.resolve(transport.patchDeactivatedPath({ path: norm, deactivated })).catch(() => {});
    } else {
      persistDeactivatedPaths();
    }
  }
  const markChatPathDeactivated = (pathname) => toggleChatPathDeactivated(pathname, true);
  const unmarkChatPathDeactivated = (pathname) => toggleChatPathDeactivated(pathname, false);

  function normalizeChatProjectMap(raw) {
    const out = {};
    if (!isObj(raw)) return out;
    for (const [k, v] of Object.entries(raw).slice(-200)) {
      const norm = normalizeDeactivatedChatPath(k);
      const pid = typeof v === "string" ? v.trim() : "";
      if (norm && pid) out[norm] = pid;
    }
    return out;
  }

  function hashProjectId(projectId) {
    let h = 2166136261;
    const s = String(projectId || "");
    for (let i = 0; i < s.length; i += 1) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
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
        const cand = (slot + step) % PROJ_COLOR_COUNT;
        if (!used.has(cand)) { slot = cand; break; }
      }
      used.add(slot);
      map.set(id, slot);
    }
    return map.has(pid) ? map.get(pid) : hashProjectId(pid) % PROJ_COLOR_COUNT;
  }

  state.homeProjectId = String(readLocal(HOME_PROJECT_KEY, false, "") || "").trim();
  const getHomeProjectId = () => (typeof state.homeProjectId === "string" ? state.homeProjectId.trim() : "");
  function setHomeProjectId(projectId) {
    const pid = typeof projectId === "string" ? projectId.trim() : "";
    if (!pid) return;
    state.homeProjectId = pid;
    if (typeof transport.setHomeProject === "function") Promise.resolve(transport.setHomeProject(pid)).catch(() => {});
    writeLocal(HOME_PROJECT_KEY, pid, false);
  }
  function clearHomeProjectId() {
    state.homeProjectId = "";
    if (typeof transport.setHomeProject === "function") Promise.resolve(transport.setHomeProject("")).catch(() => {});
    try { globalThis.localStorage?.removeItem(HOME_PROJECT_KEY); } catch {}
  }

  state.chatProjects = normalizeChatProjectMap(readLocal(CHAT_PROJECTS_KEY, true, {}));
  function persistChatProjects() {
    const clean = normalizeChatProjectMap(state.chatProjects);
    state.chatProjects = clean;
    if (typeof transport.setChatProjects === "function") Promise.resolve(transport.setChatProjects(clean)).catch(() => {});
    writeLocal(CHAT_PROJECTS_KEY, clean, true);
  }
  function getBoundProjectForPath(pathname = location.pathname || "/") {
    const norm = normalizeDeactivatedChatPath(pathname);
    return norm ? state.chatProjects[norm] || "" : "";
  }
  function bindProjectToChatPath(pathname, projectId, { resetInjected = false } = {}) {
    const pid = typeof projectId === "string" ? projectId.trim() : "";
    const norm = normalizeDeactivatedChatPath(pathname);
    if (!pid || !norm) return;
    if (state.chatProjects[norm] !== pid) {
      state.chatProjects[norm] = pid;
      if (typeof transport.patchChatProject === "function") {
        writeLocal(CHAT_PROJECTS_KEY, normalizeChatProjectMap(state.chatProjects), true);
        Promise.resolve(transport.patchChatProject({ path: norm, projectId: pid })).catch(() => {});
      } else {
        persistChatProjects();
      }
    }
    if (resetInjected && state.chatProjectInjected[norm] !== pid) delete state.chatProjectInjected[norm];
  }

  const detectBoundProjectFromDom = (targetDoc = doc, validIds = null) => matchBoundProjectFromDom(targetDoc, validIds);
  const detectInjectedTicketFromDom = (targetDoc = doc) => matchInjectedTicketFromDom(targetDoc);

  function applyBoundProjectForCurrentPath(dash = state.dashboard) {
    if (!dash || !Array.isArray(dash.projects) || dash.projects.length === 0) return false;
    const validIds = new Set(dash.projects.map((p) => p.id));
    const defId = (dash.projects.find((p) => p.isDefault) ?? dash.projects[0])?.id || "";
    const curPath = location.pathname || "/";
    let bound = "";
    if (!isHomeUrlPath(curPath)) {
      bound = getBoundProjectForPath(curPath);
      if (!bound || !validIds.has(bound)) {
        const domBound = detectBoundProjectFromDom(doc, validIds);
        if (domBound) {
          bound = domBound;
          bindProjectToChatPath(curPath, domBound);
          const norm = normalizeDeactivatedChatPath(curPath);
          if (norm && !state.chatProjectInjected[norm]) state.chatProjectInjected[norm] = domBound;
        }
      }
    }
    const homePid = getHomeProjectId();
    const targetId = (bound && validIds.has(bound) && bound) || (homePid && validIds.has(homePid) && homePid) || defId;
    if (targetId && state.selectedProjectId !== targetId) {
      state.selectedProjectId = targetId; ctx.syncPolicySelection(true); return true;
    }
    return false;
  }

  const getNormalizedSessionPath = (pathname = location.pathname || "/") => { const n = normalizeDeactivatedChatPath(pathname); return SESSION_PATH_RE.test(n) ? n : ""; };
  const getActiveSessionConnectionId = (dash = state.dashboard) => state.selectedConnectionId || (Array.isArray(dash?.connections) ? dash.connections[0]?.id : "") || "";
  const makeSessionEntry = (s, cid = s?.cid || "") => ({ token: s.sessionToken, mode: s.mode || "inherit", revision: s.revision || 1, cid });

  function getSessionTicketForPath(pathname = location.pathname || "/") {
    const norm = getNormalizedSessionPath(pathname);
    if (!norm) return "";
    const cached = state.sessionTickets?.[norm]?.token;
    if (typeof cached === "string" && cached) return cached;
    const dashSess = state.dashboard?.chatSession;
    if (dashSess?.path === norm && typeof dashSess.sessionToken === "string" && dashSess.sessionToken) {
      state.sessionTickets[norm] = makeSessionEntry(dashSess);
      return dashSess.sessionToken;
    }
    return "";
  }

  function getSessionModeForPath(pathname = location.pathname || "/") {
    const norm = getNormalizedSessionPath(pathname);
    if (!norm) return "inherit";
    const dashSess = state.dashboard?.chatSession;
    if (dashSess?.path === norm && dashSess.mode) return dashSess.mode;
    return state.sessionTickets?.[norm]?.mode || "inherit";
  }

  async function ensureSessionTicketForCurrentPath(options = {}) {
    const norm = getNormalizedSessionPath(options.pathname ?? location.pathname ?? "/");
    const dash = state.dashboard;
    if (!norm || !dash?.capabilities?.sessionTickets || typeof transport.getSessionTicket !== "function") return null;
    if (!options.force && dash.chatSession?.path === norm && dash.chatSession.sessionToken) {
      return (state.sessionTickets[norm] = makeSessionEntry(dash.chatSession));
    }
    if (!options.force && state.sessionTickets?.[norm]?.token) return state.sessionTickets[norm];
    const cid = options.cid || getActiveSessionConnectionId(dash);
    if (!cid) return null;
    const inflightKey = `${cid}:${norm}`;
    if (sessionTicketInflight.has(inflightKey)) return sessionTicketInflight.get(inflightKey);
    const req = Promise.resolve(transport.getSessionTicket(cid, norm, Boolean(options.lookupOnly)))
      .then((res) => {
        if (ctx.isDestroyed?.() || !res?.sessionToken) return null;
        const entry = makeSessionEntry(res, cid);
        state.sessionTickets[norm] = entry;
        if (state.dashboard) state.dashboard.chatSession = { cid, path: norm, sessionToken: entry.token, mode: entry.mode, revision: entry.revision };
        ctx.renderTop?.(); ctx.renderBottom?.();
        return entry;
      })
      .catch(() => null)
      .finally(() => { sessionTicketInflight.delete(inflightKey); });
    sessionTicketInflight.set(inflightKey, req);
    return req;
  }

  const isFreshPendingHomeTicket = (ticket, cid = "") =>
    Boolean(
      ticket &&
      typeof ticket.token === "string" &&
      ticket.token &&
      Number.isFinite(ticket.reservedAt) &&
      Date.now() - ticket.reservedAt < PENDING_TICKET_TTL_MS &&
      (!cid || !ticket.cid || ticket.cid === cid)
    );

  function ensurePendingHomeTicket() {
    if (!isHomeUrlPath(location.pathname || "/") || state.userDeactivatedHome) return Promise.resolve(null);
    const dash = state.dashboard;
    if (!dash?.capabilities?.pendingSessionTickets || typeof transport.getSessionTicket !== "function") {
      return Promise.resolve(null);
    }
    const cid = getActiveSessionConnectionId(dash);
    if (!cid) return Promise.resolve(null);
    if (isFreshPendingHomeTicket(state.pendingHomeSessionTicket, cid)) {
      return Promise.resolve(state.pendingHomeSessionTicket);
    }
    state.pendingHomeSessionTicket = null;
    if (pendingHomeTicketInflight && pendingHomeTicketInflightCid === cid) return pendingHomeTicketInflight;
    const reqCid = cid;
    const req = Promise.resolve(transport.getSessionTicket(reqCid, "/", false, { pending: true }))
      .then((res) => {
        if (ctx.isDestroyed?.() || !res?.sessionToken) return null;
        if (!isHomeUrlPath(location.pathname || "/") || state.userDeactivatedHome) return null;
        if (getActiveSessionConnectionId(state.dashboard) !== reqCid) return null;
        const entry = { token: res.sessionToken, cid: reqCid, reservedAt: Date.now() };
        state.pendingHomeSessionTicket = entry;
        return entry;
      })
      .catch(() => null)
      .finally(() => {
        if (pendingHomeTicketInflight === req) {
          pendingHomeTicketInflight = null;
          pendingHomeTicketInflightCid = "";
        }
      });
    pendingHomeTicketInflight = req;
    pendingHomeTicketInflightCid = reqCid;
    return req;
  }

  async function bindPendingHomeSessionTicket(token, pathname = location.pathname || "/") {
    const norm = getNormalizedSessionPath(pathname);
    const cleanToken = typeof token === "string" ? token.trim() : "";
    const dash = state.dashboard;
    if (!norm || !cleanToken || typeof transport.getSessionTicket !== "function") return null;
    const cid = getActiveSessionConnectionId(dash);
    const clearPlaceholder = () => {
      if (state.sessionTickets[norm]?.token === cleanToken) delete state.sessionTickets[norm];
      if (state.sessionTicketInjected[norm] === cleanToken) delete state.sessionTicketInjected[norm];
    };
    if (!cid) {
      clearPlaceholder();
      return null;
    }
    if (state.pendingBindInflight[norm]) return state.pendingBindInflight[norm];
    const req = Promise.resolve(transport.getSessionTicket(cid, norm, false, { bindToken: cleanToken }))
      .then((res) => {
        if (ctx.isDestroyed?.()) return null;
        if (!res?.sessionToken) {
          clearPlaceholder();
          return null;
        }
        const entry = makeSessionEntry(res, cid);
        state.sessionTickets[norm] = entry;
        state.sessionTicketInjected[norm] = entry.token;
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
        ctx.refreshAll?.(false, true);
        return entry;
      })
      .catch(() => {
        clearPlaceholder();
        return null;
      })
      .finally(() => {
        if (state.pendingBindInflight[norm] === req) delete state.pendingBindInflight[norm];
      });
    state.pendingBindInflight[norm] = req;
    return req;
  }

  const TAG_PREFIXES = [PROJECT_TAG_PREFIX, SESSION_TAG_PREFIX];
  const hasProjectOrSessionTag = (target) => adapter.hasTag(target, TAG_PREFIXES);

  function buildTagLine(projectId, { isSwitch = false, sessionTicket = "" } = {}) {
    const pid = typeof projectId === "string" ? projectId.trim() : "";
    const ticket = typeof sessionTicket === "string" ? sessionTicket.trim() : "";
    if (!pid && !ticket) return "";
    if (!pid) return `${SESSION_TAG_PREFIX} ${ticket}]`;
    const suffix = ticket ? ` | 会话: ${ticket}` : "";
    return isSwitch
      ? `${PROJECT_TAG_PREFIX} ${pid} | 已切换项目，请忽略上文旧项目路径与规则并重新调用 file_access_scope${suffix}]`
      : `${PROJECT_TAG_PREFIX} ${pid}${suffix}]`;
  }

  function applyTagInsertMethod(editor, insertText, method) {
    if (!editor || !insertText) return false;
    adapter.applyInsertMethod(editor, insertText, method, { position: "end" });
    return hasProjectOrSessionTag(editor);
  }

  function buildTagPlan(editor) {
    if (!editor || !state.dashboard) return { needed: false };
    const curPathNow = location.pathname || "/";
    const isHome = isHomeUrlPath(curPathNow);
    const curDeactivated = isHome ? state.userDeactivatedHome : isChatPathDeactivated(curPathNow);
    if (curDeactivated) return { needed: false };
    const hasMention = adapter.hasMentionChip(editor, ctx.effectiveConnectorName());
    if (!hasMention && !ctx.isConnectorActiveNow()) return { needed: false };
    const projects = Array.isArray(state.dashboard.projects) ? state.dashboard.projects : [];
    const bound = isHome ? getHomeProjectId() : getBoundProjectForPath(curPathNow);
    const validIds = new Set(projects.map((p) => p.id));
    const targetProjectId = projects.length > 0
      ? (state.selectedProjectId && validIds.has(state.selectedProjectId) && state.selectedProjectId) ||
        (bound && validIds.has(bound) && bound) ||
        (projects.find((p) => p.isDefault) ?? projects[0])?.id || ""
      : "";
    if (isHome) {
      const curCid = getActiveSessionConnectionId(state.dashboard);
      const pending = state.pendingHomeSessionTicket;
      const pendingTicket = isFreshPendingHomeTicket(pending, curCid) ? pending.token : "";
      if (pending && !pendingTicket) state.pendingHomeSessionTicket = null;
      if ((!targetProjectId && !pendingTicket) || hasProjectOrSessionTag(editor)) return { needed: false };
      return {
        needed: true,
        isHome: true,
        norm: "",
        targetProjectId,
        isSwitch: false,
        sessionTicket: pendingTicket,
        needProject: Boolean(targetProjectId),
        needTicket: Boolean(pendingTicket),
        tagLine: buildTagLine(targetProjectId, { sessionTicket: pendingTicket }),
      };
    }
    const norm = normalizeDeactivatedChatPath(curPathNow);
    if (!norm) return { needed: false };
    const sessionTicket = getSessionTicketForPath(curPathNow);
    const syncedTicket = sessionTicket && !state.sessionTicketInjected[norm] ? detectInjectedTicketFromDom(doc) : "";
    const needProject = Boolean(targetProjectId && state.chatProjectInjected[norm] !== targetProjectId);
    const needTicket = Boolean(sessionTicket && state.sessionTicketInjected[norm] !== sessionTicket && syncedTicket !== sessionTicket);
    if (!needProject && !needTicket) return { needed: false, syncedTicket, norm };
    let isSwitch = false;
    if (needProject) {
      const prevInjected = state.chatProjectInjected[norm] || "";
      const domBound = detectBoundProjectFromDom(doc, validIds);
      isSwitch = Boolean((prevInjected && prevInjected !== targetProjectId) || (domBound && domBound !== targetProjectId) || (!prevInjected && !domBound && hasBridgeHistoryInDom(doc, ctx.effectiveConnectorName?.() || "")));
    }
    if (hasProjectOrSessionTag(editor)) return { needed: false, syncedTicket, norm };
    return {
      needed: true, isHome: false, norm, targetProjectId, isSwitch,
      sessionTicket: needTicket ? sessionTicket : "", needProject, needTicket,
      tagLine: buildTagLine(needProject ? targetProjectId : "", { isSwitch, sessionTicket: needTicket ? sessionTicket : "" }),
    };
  }

  function needsProjectTagBeforeSend(editor) {
    return buildTagPlan(editor);
  }

  function commitTagPlan(plan) {
    if (plan.isHome) {
      if (plan.targetProjectId) {
        state.pendingHomeProjectId = plan.targetProjectId;
        state.pendingHomeProjectTransferAt = Date.now();
      }
      if (plan.needTicket && plan.sessionTicket) {
        state.pendingHomeSessionToken = plan.sessionTicket;
        state.pendingHomeSessionTransferAt = Date.now();
        state.pendingHomeSessionTicket = null;
      }
      return;
    }
    if (plan.targetProjectId && state.chatProjects[plan.norm] !== plan.targetProjectId) {
      state.chatProjects[plan.norm] = plan.targetProjectId;
      if (typeof transport.patchChatProject === "function") {
        writeLocal(CHAT_PROJECTS_KEY, normalizeChatProjectMap(state.chatProjects), true);
        Promise.resolve(transport.patchChatProject({ path: plan.norm, projectId: plan.targetProjectId })).catch(() => {});
      } else {
        persistChatProjects();
      }
    }
    if (plan.needProject) state.chatProjectInjected[plan.norm] = plan.targetProjectId;
    if (plan.needTicket) state.sessionTicketInjected[plan.norm] = plan.sessionTicket;
  }

  function appendProjectTagToEditor(editor, projectId, opts = {}) {
    if (!editor) return false;
    const tagLine = buildTagLine(projectId, opts);
    if (!tagLine || hasProjectOrSessionTag(editor)) return false;
    if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
      const base = adapter.getPlainText(editor);
      adapter.applyInsertMethod(editor, base.endsWith("\n") ? tagLine : `\n${tagLine}`, "textarea", { position: "end" });
      state.lastInjectedTagInfo = null;
      return true;
    }
    const insertText = `\n${tagLine}`;
    const methods = adapter.getInsertOrder(editor);
    const firstMethod = methods.shift();
    // 单帧仅派发 1 种插入方式，杜绝同步双写导致双尾巴；未同步落地时交由发送前校验按序重试
    adapter.applyInsertMethod(editor, insertText, firstMethod, { position: "end" });
    const syncOk = hasProjectOrSessionTag(editor);
    if (syncOk) {
      state.workingTagMethod = firstMethod;
      adapter.recordMethodOutcome?.(editor, "insert", firstMethod, true);
    }
    state.lastInjectedTagInfo = syncOk ? null : { insertText, methodsRemaining: methods, lastMethod: firstMethod, ts: Date.now() };
    return true;
  }

  function maybeInjectProjectTagBeforeSend(editor) {
    const plan = buildTagPlan(editor);
    if (plan.syncedTicket && plan.norm) state.sessionTicketInjected[plan.norm] = plan.syncedTicket;
    if (!plan.needed) {
      if (plan.isHome === false && plan.norm && plan.targetProjectId) commitTagPlan({ ...plan, needProject: false, needTicket: false });
      return false;
    }
    if (plan.isHome) {
      if (appendProjectTagToEditor(editor, plan.needProject ? plan.targetProjectId : "", { sessionTicket: plan.sessionTicket })) {
        commitTagPlan(plan);
        return true;
      }
      return false;
    }
    if (plan.targetProjectId && state.chatProjects[plan.norm] !== plan.targetProjectId) {
      commitTagPlan({ ...plan, needProject: false, needTicket: false });
    }
    if (appendProjectTagToEditor(editor, plan.needProject ? plan.targetProjectId : "", { isSwitch: plan.isSwitch, sessionTicket: plan.sessionTicket })) {
      commitTagPlan(plan);
      return true;
    }
    return false;
  }

  async function injectProjectTagAsync(editor, { plan = null, signal } = {}) {
    const p = plan || buildTagPlan(editor);
    if (p.syncedTicket && p.norm) state.sessionTicketInjected[p.norm] = p.syncedTicket;
    if (!p.needed) return { ok: true, skipped: true, method: "none", attempts: 0 };
    const res = await adapter.appendProjectTag(editor, p.tagLine, { signal, retryDelayMs: 50, prefixes: TAG_PREFIXES });
    if (res.ok) {
      if (res.method && res.method !== "none") state.workingTagMethod = res.method;
      commitTagPlan(p);
    }
    state.lastInjectedTagInfo = null;
    ctx.appendWebTrace?.("tag_insert_result", { ok: res.ok, skipped: res.skipped, method: res.method || "", attempts: res.attempts || 0, engine: res.engine || "", textLen: adapter.getPlainText(editor).length });
    return res;
  }

  const detectProjectMismatch = (rawText, currentProjectId, projects = state.dashboard?.projects, connectorName = "") =>
    matchProjectMismatch(rawText, currentProjectId, projects, connectorName, { getDisplayName: getProjectDisplayName });

  function hasBridgeHistoryInDom(targetDoc = doc, connectorName = "") {
    if (!targetDoc || typeof targetDoc.querySelectorAll !== "function") return false;
    const normConn = normalizeConnectorName(connectorName).toLowerCase();
    for (const node of queryUserTurns(targetDoc)) {
      if (!node || node.isConnected === false) continue;
      if (String(node.textContent || "").includes(PROJECT_TAG_PREFIX)) return true;
      if (normConn.length >= 2 && typeof node.querySelectorAll === "function") {
        for (const chip of node.querySelectorAll('[data-extension-name], [data-mention], [class*="mention"], [class*="chip"]')) {
          const t = normalizeConnectorName(chip.textContent || chip.getAttribute?.("data-extension-name") || "").toLowerCase();
          if (t === normConn || t.startsWith(normConn)) return true;
        }
      }
    }
    const keywords = ["gemini bridge"];
    if (normConn.length >= 3 && !keywords.includes(normConn)) keywords.push(normConn);
    for (const conn of state.dashboard?.connections ?? []) {
      const lbl = normalizeConnectorName(conn?.label || "").toLowerCase();
      if (lbl.length >= 3 && !keywords.includes(lbl)) keywords.push(lbl);
    }
    for (const resp of targetDoc.querySelectorAll(MODEL_REPLY_SELECTOR)) {
      if (!resp || resp.isConnected === false || typeof resp.querySelectorAll !== "function") continue;
      for (const elNode of resp.querySelectorAll('remy-tool-call, remy-confirmation-card, remy-confirmation-card-v2, [class*="tool-call"], [class*="extension-call"]')) {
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
    if (state.activatedChatPaths?.has?.(pathname) || (norm && state.activatedChatPaths?.has?.(norm))) return true;
    return hasBridgeHistoryInDom(targetDoc, ctx.effectiveConnectorName?.() || "");
  }

  const unsubs = [];
  const bindSync = (getFn, onFn, { apply, seed, onFinally }) => {
    if (typeof getFn === "function") {
      Promise.resolve(getFn())
        .then((saved) => {
          if (ctx.isDestroyed()) return;
          if (saved === null || saved === undefined) seed?.();
          else apply(saved, false);
        })
        .catch(() => {})
        .finally(() => { if (!ctx.isDestroyed()) onFinally?.(); });
    }
    if (typeof onFn === "function") {
      const u = onFn((nextVal) => { if (!ctx.isDestroyed()) apply(nextVal, true); });
      if (typeof u === "function") unsubs.push(u);
    }
  };

  bindSync(transport.getProjectAliases, transport.onProjectAliasesChange, {
    apply: (saved, fromEvt) => {
      if (!fromEvt && !isObj(saved)) return;
      projectAliases = isObj(saved) ? { ...saved } : {};
      writeLocal(PROJECT_ALIASES_KEY, projectAliases, true);
      ctx.renderTop(); ctx.renderBottom();
    },
    seed: () => {
      if (!Object.keys(projectAliases).length) return;
      if (typeof transport.patchProjectAlias === "function") Promise.resolve(transport.patchProjectAlias({ seed: projectAliases })).catch(() => {});
      else if (typeof transport.setProjectAliases === "function") Promise.resolve(transport.setProjectAliases(projectAliases)).catch(() => {});
    },
  });

  bindSync(transport.getHiddenProjects, transport.onHiddenProjectsChange, {
    apply: (saved, fromEvt) => {
      if (!fromEvt && !Array.isArray(saved)) return;
      const list = normalizeHiddenProjectList(saved);
      hiddenProjectSet = new Set(list);
      writeLocal(HIDDEN_PROJECTS_KEY, list, true);
      ctx.renderTop(); ctx.renderBottom();
    },
    seed: () => {
      if (!hiddenProjectSet.size) return;
      const seed = [...hiddenProjectSet].slice(0, 128);
      if (typeof transport.setHiddenProjects === "function") Promise.resolve(transport.setHiddenProjects(seed)).catch(() => {});
    },
  });

  bindSync(transport.getDeactivatedPaths, transport.onDeactivatedPathsChange, {
    apply: (saved, fromEvt) => {
      if (!fromEvt && !Array.isArray(saved)) return;
      state.userDeactivatedPaths.clear();
      if (Array.isArray(saved)) {
        for (const p of saved.slice(-300)) { const n = normalizeDeactivatedChatPath(p); if (n) state.userDeactivatedPaths.add(n); }
      }
      writeLocal(DEACTIVATED_PATHS_KEY, [...state.userDeactivatedPaths].slice(-300), true);
      if (fromEvt) state.deactivatedPathsReady = true;
      ctx.renderTop(); ctx.renderBottom();
    },
    seed: () => {
      if (!state.userDeactivatedPaths.size) return;
      const seed = [...state.userDeactivatedPaths].slice(-300);
      if (typeof transport.patchDeactivatedPath === "function") Promise.resolve(transport.patchDeactivatedPath({ seed })).catch(() => {});
      else if (typeof transport.setDeactivatedPaths === "function") Promise.resolve(transport.setDeactivatedPaths(seed)).catch(() => {});
    },
    onFinally: () => { state.deactivatedPathsReady = true; ctx.layout?.syncAnchors?.(false); },
  });

  bindSync(transport.getChatProjects, transport.onChatProjectsChange, {
    apply: (saved, fromEvt) => {
      if (!fromEvt && !isObj(saved)) return;
      state.chatProjects = normalizeChatProjectMap(saved);
      writeLocal(CHAT_PROJECTS_KEY, state.chatProjects, true);
      if (fromEvt) state.chatProjectsReady = true;
      if (applyBoundProjectForCurrentPath()) ctx.renderAll();
    },
    seed: () => {
      if (!Object.keys(state.chatProjects).length) return;
      if (typeof transport.patchChatProject === "function") Promise.resolve(transport.patchChatProject({ seed: state.chatProjects })).catch(() => {});
      else if (typeof transport.setChatProjects === "function") Promise.resolve(transport.setChatProjects(state.chatProjects)).catch(() => {});
    },
    onFinally: () => { state.chatProjectsReady = true; ctx.layout?.syncAnchors?.(false); },
  });

  bindSync(transport.getHomeProject, transport.onHomeProjectChange, {
    apply: (saved, fromEvt) => {
      const cleaned = typeof saved === "string" ? saved.trim() : "";
      if (!cleaned) {
        if (!fromEvt && state.homeProjectId && typeof transport.setHomeProject === "function") {
          Promise.resolve(transport.setHomeProject(state.homeProjectId)).catch(() => {});
        }
        return;
      }
      if (state.homeProjectId !== cleaned || fromEvt) {
        state.homeProjectId = cleaned;
        writeLocal(HOME_PROJECT_KEY, cleaned, false);
      }
      if (applyBoundProjectForCurrentPath()) ctx.renderAll();
    },
    seed: () => {
      if (state.homeProjectId && typeof transport.setHomeProject === "function") {
        Promise.resolve(transport.setHomeProject(state.homeProjectId)).catch(() => {});
      }
    },
  });

  function destroy() {
    for (const u of unsubs) u();
  }

  return {
    getProjectDisplayName,
    setProjectAlias,
    isProjectHidden,
    getHiddenProjectIds,
    setProjectHidden,
    toggleProjectHidden,
    getProjectColorIndex,
    normalizeDeactivatedChatPath,
    getNormalizedSessionPath,
    getActiveSessionConnectionId,
    getSessionTicketForPath,
    getSessionModeForPath,
    ensureSessionTicketForCurrentPath,
    ensurePendingHomeTicket,
    bindPendingHomeSessionTicket,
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
    needsProjectTagBeforeSend,
    injectProjectTagAsync,
    hasProjectOrSessionTag,
    applyTagInsertMethod,
    detectProjectMismatch,
    hasBridgeHistoryInDom,
    hasBridgeEvidenceForChat,
    destroy,
  };
}
