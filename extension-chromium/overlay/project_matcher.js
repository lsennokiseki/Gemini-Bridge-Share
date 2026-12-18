import { normalizeConnectorName } from "./mention_menu.js";

const PROJECT_TAG_PREFIX = "[Gemini Bridge 项目:";
const USER_TURN_SELECTOR =
  'user-query, user-query-content, .user-query-container, .query-text, [data-message-author-role="user"]';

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
  if (hasCjk) return raw.length >= 2 && text.includes(raw);
  if (raw.length < 3) return false;
  const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(raw)}(?![A-Za-z0-9_])`, "i");
  return re.test(text);
}

function collectProjectTokens(p, getDisplayName = null) {
  if (!p) return [];
  const tokens = new Set();
  const disp = String(typeof getDisplayName === "function" ? getDisplayName(p) : p.name || "").trim();
  if (disp) tokens.add(disp);
  const id = String(p.id || "").trim();
  if (id && id.toLowerCase() !== "default") tokens.add(id);
  const rawPath = String(p.path || "").replace(/[\\/]+$/, "");
  const folder = rawPath.split(/[\\/]/).filter(Boolean).pop() || "";
  if (folder) tokens.add(folder);
  return [...tokens].sort((a, b) => b.length - a.length);
}

export function detectBoundProjectFromDom(targetDoc, validIds = null) {
  if (!targetDoc || typeof targetDoc.querySelectorAll !== "function") return "";
  const userTurns = targetDoc.querySelectorAll(USER_TURN_SELECTOR);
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

export function detectInjectedTicketFromDom(targetDoc) {
  if (!targetDoc || typeof targetDoc.querySelectorAll !== "function") return "";
  const userTurns = targetDoc.querySelectorAll(USER_TURN_SELECTOR);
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

export function detectProjectMismatch(rawText, currentProjectId, projects = [], connectorName = "", options = null) {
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
    workingText = workingText.replace(new RegExp(`@${escapeRegExp(normConn)}`, "gi"), " ");
  }
  workingText = workingText.replace(/@Gemini\s+Bridge/gi, " ");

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
      if (owner.project.id !== currentProjectId && !pathMatches.has(owner.project.id)) {
        pathMatches.set(owner.project.id, { project: owner.project, token: rawHit });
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

  const getDisplayName = options?.getDisplayName || null;
  const curTokens = collectProjectTokens(currentProj, getDisplayName);
  if (curTokens.some((tok) => matchProjectToken(strippedForKeyword, tok))) {
    return null;
  }

  const kwMatches = [];
  for (const p of list) {
    if (!p || p.id === currentProjectId) continue;
    const hitTok = collectProjectTokens(p, getDisplayName).find((tok) => matchProjectToken(strippedForKeyword, tok));
    if (hitTok) kwMatches.push({ project: p, token: hitTok });
  }
  if (kwMatches.length === 0) return null;
  return {
    reason: "keyword",
    matchedProjects: kwMatches.map((h) => h.project),
    matchedTokens: kwMatches.map((h) => h.token),
  };
}
