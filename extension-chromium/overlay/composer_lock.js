// 输入框独占锁：epoch 代际抢占、同步抢占、watchdog 超时回收与快照（零 DOM 依赖）。
const DEFAULT_TIMEOUTS = Object.freeze({
  send_pipeline: 1500,
  manual_mount: 4000,
  manual_deactivate: 4000,
  auto_mount: 4000,
});

const PRIORITY = Object.freeze({
  route_abort: 0,
  send_pipeline: 1,
  manual_mount: 1,
  manual_deactivate: 1,
  auto_mount: 2,
});

function lockReasonForHolder(holder) {
  if (!holder || holder === "send_pipeline") return "locked_by_send";
  return `locked_by_${holder}`;
}

function canPreempt(requester, holder) {
  if (!holder) return true;
  if (requester === "route_abort") return true;
  if (requester === "auto_mount") return false;
  if (requester === "send_pipeline" && holder === "send_pipeline") return false;
  return (PRIORITY[requester] ?? 9) < (PRIORITY[holder] ?? 9);
}

function shouldBumpAbort(reason, holder) {
  if (!holder) return false;
  if (reason === "route_change" || reason === "route_abort" || reason === "destroy") return true;
  if (reason === "turn_sent" || reason === "send_preempt" || reason === "manual_preempt" || reason === "manual_deactivate") {
    return holder === "auto_mount";
  }
  return false;
}

export function createComposerLock({
  now = () => Date.now(),
  defaultTimeoutMs = 4000,
  preemptWaitMs = 250,
  onTrace = null,
} = {}) {
  let epoch = 0;
  let current = null;
  let sendCooldownUntil = 0;
  let lastPreemptReason = "";
  const trace = (op, extra = {}) => {
    try { onTrace?.("composer_lock", { op, epoch, ...extra }); } catch {}
  };

  function finalizeEntry(entry, force = false) {
    if (!entry || entry.released) return;
    entry.released = true;
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
    if (current === entry) current = null;
    if (force) trace("force_release", { holder: entry.owner });
    entry.resolveReleased?.();
  }

  function createEntry(owner, timeoutMs) {
    const controller = new AbortController();
    const myEpoch = epoch;
    let resolveReleased;
    const releasedPromise = new Promise((r) => { resolveReleased = r; });
    const effTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : (DEFAULT_TIMEOUTS[owner] ?? defaultTimeoutMs);
    const entry = {
      owner,
      epoch: myEpoch,
      acquiredAt: now(),
      controller,
      released: false,
      releasedPromise,
      resolveReleased,
      timer: null,
    };
    entry.timer = setTimeout(() => {
      if (entry.released) return;
      lastPreemptReason = "watchdog_timeout";
      try { controller.abort("watchdog_timeout"); } catch {}
      trace("watchdog_timeout", { holder: owner, heldMs: Math.max(0, now() - entry.acquiredAt) });
      finalizeEntry(entry, true);
    }, effTimeout);
    entry.timer?.unref?.();

    const lease = {
      owner,
      epoch: myEpoch,
      signal: controller.signal,
      isValid: () => current === entry && !entry.released && !controller.signal.aborted,
      release: () => finalizeEntry(entry, false),
    };
    current = entry;
    return lease;
  }

  function isLocked() { return current !== null; }
  function getHolder() { return current ? current.owner : null; }
  function getEpoch() { return epoch; }
  function getSnapshot() {
    const ts = now();
    return {
      locked: current !== null,
      holder: current ? current.owner : null,
      epoch,
      heldMs: current ? Math.max(0, ts - current.acquiredAt) : 0,
      lastPreemptReason,
      cooldownActive: ts < sendCooldownUntil,
    };
  }

  function bumpEpoch(reason = "bump", { cooldownMs = 0 } = {}) {
    epoch += 1;
    if (cooldownMs > 0) {
      sendCooldownUntil = Math.max(sendCooldownUntil, now() + cooldownMs);
    }
    if (current && shouldBumpAbort(reason, current.owner)) {
      lastPreemptReason = String(reason || "bump");
      const victim = current;
      trace("bump_abort", { holder: victim.owner, reason: lastPreemptReason });
      try { victim.controller.abort(lastPreemptReason); } catch {}
    }
    return epoch;
  }

  function tryAcquireSync(owner, { timeoutMs } = {}) {
    const who = String(owner || "auto_mount");
    if (who === "auto_mount" && now() < sendCooldownUntil) {
      return { acquired: false, reason: "locked_by_send" };
    }
    if (current) {
      return { acquired: false, reason: lockReasonForHolder(current.owner) };
    }
    const lease = createEntry(who, timeoutMs);
    return { acquired: true, lease };
  }

  async function acquireWithPreempt(owner, { reason = "preempt", timeoutMs, waitMs = preemptWaitMs } = {}) {
    const who = String(owner || "send_pipeline");
    if (!current) return { ...tryAcquireSync(who, { timeoutMs }), preemptedOwner: null, timedOutWait: false };
    if (!canPreempt(who, current.owner)) {
      return { acquired: false, reason: lockReasonForHolder(current.owner), preemptedOwner: null, timedOutWait: false };
    }
    // 同步置位代际并中止旧持锁者，关闭微任务重入窗口
    const victim = current;
    const preemptedOwner = victim.owner;
    epoch += 1;
    lastPreemptReason = String(reason || "preempt");
    trace("preempt_start", { owner: who, holder: preemptedOwner, reason: lastPreemptReason });
    try { victim.controller.abort(lastPreemptReason); } catch {}

    let timedOutWait = false;
    if (waitMs > 0) {
      let wt = null;
      const waitRace = new Promise((r) => { wt = setTimeout(() => r("timeout"), waitMs); wt?.unref?.(); });
      const res = await Promise.race([victim.releasedPromise.then(() => "released"), waitRace]);
      if (wt) clearTimeout(wt);
      if (res === "timeout" && !victim.released) {
        timedOutWait = true;
        finalizeEntry(victim, true);
      }
    } else if (!victim.released) {
      timedOutWait = true;
      finalizeEntry(victim, true);
    }

    if (current && !canPreempt(who, current.owner)) {
      return { acquired: false, reason: lockReasonForHolder(current.owner), preemptedOwner, timedOutWait };
    }
    if (current) finalizeEntry(current, true);
    const lease = createEntry(who, timeoutMs);
    return { acquired: true, lease, preemptedOwner, timedOutWait };
  }

  function destroy() {
    if (current) {
      try { current.controller.abort("destroy"); } catch {}
      finalizeEntry(current, false);
    }
    sendCooldownUntil = 0;
  }

  return {
    isLocked,
    getHolder,
    getEpoch,
    getSnapshot,
    bumpEpoch,
    tryAcquireSync,
    acquireWithPreempt,
    destroy,
  };
}
