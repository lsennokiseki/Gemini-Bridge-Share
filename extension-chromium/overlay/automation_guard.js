import { redactGeminiPath } from "./dom_helpers.js";

/**
 * Create a unified automation scope guard and activation waterfall tracker.
 * Uses reference-counted scopes instead of scattered booleans so automated
 * actions (chat_mode, model_lock, connector_mount) never trigger user-yield guards.
 */
export function createAutomationGuard({ now = () => Date.now(), maxWaterfalls = 10 } = {}) {
  const scopeCounts = new Map();
  let totalScopes = 0;

  let cycleSeq = 0;
  let activeCycle = null;
  const waterfalls = [];

  function enter(kind = "unknown") {
    const key = String(kind || "unknown");
    totalScopes += 1;
    scopeCounts.set(key, (scopeCounts.get(key) || 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      totalScopes = Math.max(0, totalScopes - 1);
      const next = Math.max(0, (scopeCounts.get(key) || 0) - 1);
      if (next === 0) scopeCounts.delete(key);
      else scopeCounts.set(key, next);
    };
  }

  function runAutomated(kind, fn) {
    const release = enter(kind);
    let handedOff = false;
    try {
      const res = fn();
      if (res && typeof res.then === "function") {
        handedOff = true;
        return Promise.resolve(res).finally(release);
      }
      return res;
    } finally {
      if (!handedOff) release();
    }
  }

  function isAutomated(kind) {
    if (kind === undefined || kind === null || kind === "") {
      return totalScopes > 0;
    }
    return (scopeCounts.get(String(kind)) || 0) > 0;
  }

  function isGenuineUserEvent(ev) {
    return !isAutomated() && ev?.isTrusted !== false;
  }

  function cloneWaterfall(rec) {
    return {
      ...rec,
      chatMode: rec.chatMode ? { ...rec.chatMode } : null,
      modelLock: rec.modelLock ? { ...rec.modelLock } : null,
      gateWait: rec.gateWait
        ? {
            ms: rec.gateWait.ms,
            gateReasons: { ...(rec.gateWait.gateReasons || {}) },
          }
        : { ms: 0, gateReasons: {} },
      connector: rec.connector ? { ...rec.connector } : null,
    };
  }

  function finishCycle(outcome = "done", extra = null) {
    if (!activeCycle) return null;
    const endAt = now();
    const record = activeCycle;
    activeCycle = null;
    record.outcome = String(outcome || "done");
    record.totalMs = Math.max(0, Math.round(endAt - record.routeEnterAt));
    if (extra && typeof extra === "object") {
      for (const [k, v] of Object.entries(extra)) {
        if (k === "path") {
          record.path = redactGeminiPath(v);
        } else if (k !== "cycleId" && k !== "routeEnterAt" && k !== "gateWait") {
          record[k] = v;
        }
      }
    }
    waterfalls.push(cloneWaterfall(record));
    while (waterfalls.length > maxWaterfalls) {
      waterfalls.shift();
    }
    return cloneWaterfall(record);
  }

  function beginCycle({ path = "/", isHome = false, trigger = "" } = {}) {
    if (activeCycle) {
      finishCycle("superseded");
    }
    cycleSeq += 1;
    activeCycle = {
      cycleId: cycleSeq,
      path: redactGeminiPath(path),
      isHome: Boolean(isHome),
      trigger: String(trigger || ""),
      routeEnterAt: now(),
      chatMode: null,
      modelLock: null,
      gateWait: { ms: 0, gateReasons: {} },
      connector: null,
      outcome: "",
      totalMs: 0,
    };
    return activeCycle.cycleId;
  }

  function markStage(stageName, ms = 0, meta = {}) {
    if (!activeCycle) return;
    const dur = Math.max(0, Math.round(Number(ms) || 0));
    if (stageName === "chatMode") {
      activeCycle.chatMode = {
        ms: dur,
        clicked: Boolean(meta?.clicked),
        from: String(meta?.from || ""),
        to: String(meta?.to || ""),
      };
    } else if (stageName === "modelLock") {
      activeCycle.modelLock = {
        ms: dur,
        openedMenu: Boolean(meta?.openedMenu),
        cacheHit: Boolean(meta?.cacheHit),
        switched: Boolean(meta?.switched),
      };
    } else if (stageName === "gateWait") {
      const reason = String(meta?.reason || "unknown");
      activeCycle.gateWait.ms += dur;
      activeCycle.gateWait.gateReasons[reason] = (activeCycle.gateWait.gateReasons[reason] || 0) + dur;
    } else if (stageName === "connector") {
      activeCycle.connector = {
        menuOpenMs: Math.max(0, Math.round(Number(meta?.menuOpenMs) || 0)),
        chipConfirmMs: Math.max(0, Math.round(Number(meta?.chipConfirmMs) || 0)),
        totalMs: dur,
        status: String(meta?.status || ""),
      };
    }
  }

  function getRecentWaterfalls() {
    return waterfalls.map(cloneWaterfall);
  }

  return {
    enter,
    runAutomated,
    isAutomated,
    isGenuineUserEvent,
    beginCycle,
    markStage,
    finishCycle,
    hasActiveCycle: () => Boolean(activeCycle),
    getRecentWaterfalls,
  };
}
