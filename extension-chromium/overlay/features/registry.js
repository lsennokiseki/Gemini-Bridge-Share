/**
 * Feature plugin registry with per-plugin error isolation.
 * Plugins receive a restricted read-only `app` facade and must never
 * instantiate MutationObserver or mutate top-level overlay state directly.
 */
export function createFeatureRegistry(app) {
  const features = [];
  const registeredIds = new Set();

  function register(factory) {
    if (typeof factory !== "function") return null;
    try {
      const instance = factory(app);
      if (!instance || typeof instance !== "object") return null;
      const id = String(instance.id || `feature_${features.length}`);
      if (registeredIds.has(id)) return null;
      registeredIds.add(id);
      features.push({ ...instance, id });
      return instance;
    } catch {
      return null;
    }
  }

  function emit(hook, payload) {
    if (!hook) return;
    for (const feat of features) {
      const fn = feat[hook];
      if (typeof fn !== "function") continue;
      try {
        fn.call(feat, payload);
      } catch {
        // Isolate plugin failures so host UI stays responsive.
      }
    }
  }

  function renderSlot(slotName) {
    if (!slotName) return [];
    const nodes = [];
    for (const feat of features) {
      if (typeof feat.renderSlot !== "function") continue;
      try {
        const rendered = feat.renderSlot(slotName);
        if (!rendered) continue;
        if (Array.isArray(rendered)) {
          for (const item of rendered) {
            if (item) nodes.push(item);
          }
        } else {
          nodes.push(rendered);
        }
      } catch {
        // Isolate plugin slot rendering failures.
      }
    }
    return nodes;
  }

  function collectDebugSnapshots() {
    const snapshots = {};
    for (const feat of features) {
      if (typeof feat.getDebugSnapshot !== "function") continue;
      try {
        const snap = feat.getDebugSnapshot();
        if (snap && typeof snap === "object") {
          snapshots[feat.id] = snap;
        }
      } catch {
        snapshots[feat.id] = { error: "snapshot_failed" };
      }
    }
    return snapshots;
  }

  function destroyAll() {
    for (const feat of features) {
      if (typeof feat.destroy !== "function") continue;
      try {
        feat.destroy();
      } catch {
        // Ignore plugin teardown error.
      }
    }
    features.length = 0;
    registeredIds.clear();
  }

  return {
    register,
    emit,
    renderSlot,
    collectDebugSnapshots,
    destroyAll,
    getFeatureIds: () => features.map((f) => f.id),
  };
}
