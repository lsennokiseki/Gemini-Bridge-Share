import { el } from "../renderers.js";

function getUsagePageUrl() {
  const match = (location.pathname || "").match(/^(\/u\/\d+)\//);
  const prefix = match ? match[1] : "";
  return `${location.origin}${prefix}/usage`;
}

export function loadCachedUsage() {
  try {
    const raw = globalThis.localStorage?.getItem("gb_usage_quota_v1");
    if (!raw) return null;
    const map = JSON.parse(raw);
    const entry = map && typeof map === "object" ? map[getUsagePageUrl()] : null;
    if (entry && (entry.current || entry.weekly)) return entry;
  } catch {}
  return null;
}

function saveCachedUsage(data) {
  if (!data?.url) return;
  try {
    const raw = globalThis.localStorage?.getItem("gb_usage_quota_v1");
    const map = raw ? JSON.parse(raw) : {};
    const next = map && typeof map === "object" ? map : {};
    next[data.url] = data;
    globalThis.localStorage?.setItem("gb_usage_quota_v1", JSON.stringify(next));
  } catch {}
}

function parseUsageBlock(sectionText) {
  if (!sectionText) return null;
  const pctMatch =
    sectionText.match(/已使用\s*(\d+(?:\.\d+)?)\s*%/) ||
    sectionText.match(/(\d+(?:\.\d+)?)\s*%\s*used/i);
  if (!pctMatch) return null;
  const pct = Math.max(0, Math.min(100, Number(pctMatch[1])));
  const resetMatch =
    sectionText.match(/重置时间[:：]\s*([^\r\n]+)/) ||
    sectionText.match(/Resets?(?:\s+at|\s+in)?[:：]?\s*([^\r\n]+)/i);
  return {
    pct,
    reset: resetMatch ? resetMatch[1].trim() : "",
  };
}

function parseUsagePageText(rawText, url) {
  const text = String(rawText || "").replace(/\r/g, "");
  if (!text.trim()) return null;
  const tierMatch =
    text.match(/(?:用量限额|Usage\s*limits?)\s+([A-Z0-9+_-]{2,12})/i) ||
    text.match(/\b(PRO|ULTRA|PLUS|FREE)\b/);
  const currentIdx = text.search(/当前用量|Current\s*usage/i);
  const weeklyIdx = text.search(/每周限额|Weekly\s*limit/i);
  if (currentIdx < 0 && weeklyIdx < 0) return null;

  let current = null;
  let weekly = null;
  if (currentIdx >= 0) {
    const endIdx = weeklyIdx > currentIdx ? weeklyIdx : currentIdx + 240;
    current = parseUsageBlock(text.slice(currentIdx, endIdx));
  }
  if (weeklyIdx >= 0) {
    weekly = parseUsageBlock(text.slice(weeklyIdx, weeklyIdx + 240));
  }
  if (!current && !weekly) return null;
  return {
    tier: tierMatch ? tierMatch[1].toUpperCase() : "",
    current,
    weekly,
    updatedAt: Date.now(),
    url,
  };
}

export function createUsageQuotaController(ctx) {
  const { transport, doc, state } = ctx;
  let activeUsagePromise = null;

  async function refreshUsageQuota() {
    if (activeUsagePromise) return activeUsagePromise;
    const usageUrl = getUsagePageUrl();
    state.usageLoading = true;
    state.usageError = null;
    ctx.renderAll();

    activeUsagePromise = (async () => {
      try {
        if (typeof transport.fetchUsageText !== "function") {
          throw new Error("当前运行模式不支持读取用量页面");
        }
        const res = await transport.fetchUsageText(usageUrl);
        const parsed = parseUsagePageText(res?.text || "", usageUrl);
        if (!parsed) {
          throw new Error("未在 /usage 页面解析到用量数据");
        }
        saveCachedUsage(parsed);
        if (!ctx.isDestroyed()) {
          state.usageData = parsed;
          state.usageError = null;
          state.usageLoading = false;
          ctx.renderAll();
        }
        return parsed;
      } catch (err) {
        if (!ctx.isDestroyed()) {
          state.usageError = err?.message || "读取用量失败";
          state.usageLoading = false;
          ctx.renderAll();
        }
        return null;
      } finally {
        activeUsagePromise = null;
      }
    })();

    return activeUsagePromise;
  }

  function renderUsageRing(pct, tone) {
    const ns = "http://www.w3.org/2000/svg";
    const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
    const r = 7;
    const c = 2 * Math.PI * r;
    const offset = c * (1 - clamped / 100);
    const svg = doc.createElementNS(ns, "svg");
    svg.setAttribute("class", "gb-usage-ring");
    svg.setAttribute("viewBox", "0 0 18 18");
    svg.setAttribute("aria-hidden", "true");
    const bg = doc.createElementNS(ns, "circle");
    bg.setAttribute("class", "gb-usage-ring-bg");
    bg.setAttribute("cx", "9");
    bg.setAttribute("cy", "9");
    bg.setAttribute("r", String(r));
    const fg = doc.createElementNS(ns, "circle");
    fg.setAttribute("class", "gb-usage-ring-fg");
    fg.setAttribute("data-tone", tone);
    fg.setAttribute("cx", "9");
    fg.setAttribute("cy", "9");
    fg.setAttribute("r", String(r));
    fg.setAttribute("stroke-dasharray", c.toFixed(2));
    fg.setAttribute("stroke-dashoffset", offset.toFixed(2));
    svg.append(bg, fg);
    return svg;
  }

  function renderUsageBlock(title, info) {
    const tone = info.pct >= 90 ? "danger" : info.pct >= 70 ? "warn" : "normal";
    return el("div", { class: "gb-usage-item" }, [
      el("div", { class: "gb-usage-meta" }, [
        el("span", { class: "gb-usage-label", text: title }),
        info.reset ? el("span", { class: "gb-usage-sub", text: `重置：${info.reset}` }) : null,
      ]),
      el("div", { class: "gb-usage-right" }, [
        el("span", { class: "gb-usage-pct", text: `已用 ${info.pct}%` }),
        renderUsageRing(info.pct, tone),
      ]),
    ]);
  }

  function renderUsagePopover(placement = "above") {
    if (!state.usageMenuOpen || state.drawerTab) return null;
    const refreshBtn = el("button", {
      type: "button",
      class: "gb-usage-mini-btn",
      disabled: state.usageLoading,
      text: state.usageLoading ? "读取中…" : "↻ 刷新",
    });
    refreshBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      refreshUsageQuota();
    });

    const card = el("div", {
      class: "gb-usage-card",
      role: "dialog",
      "aria-label": "Gemini 用量限额",
      "data-placement": placement,
    });
    card.addEventListener("click", (ev) => ev.stopPropagation());

    const topSlotNodes = ctx.featureRegistry?.renderSlot?.("usage-popover-top") || [];
    for (const slotNode of topSlotNodes) {
      if (slotNode) card.append(slotNode);
    }

    const officialSec = el("div", {
      class: topSlotNodes.length > 0 ? "gb-usage-official-sec gb-usage-divider" : "gb-usage-official-sec",
    });

    if (state.usageLoading && !state.usageData) {
      officialSec.append(el("div", { class: "gb-usage-sub", text: "正在读取当前用量…" }));
    } else if (state.usageError) {
      officialSec.append(
        el("div", { class: "gb-usage-sub", style: "color:var(--danger,#dc2626);", text: state.usageError })
      );
    }

    if (state.usageData) {
      const list = el("div", { class: "gb-usage-list" });
      if (state.usageData.current) list.append(renderUsageBlock("当前用量", state.usageData.current));
      if (state.usageData.weekly) list.append(renderUsageBlock("每周限额", state.usageData.weekly));
      officialSec.append(list);
    }

    let footText = "";
    if (state.usageData?.updatedAt) {
      const t = new Date(state.usageData.updatedAt);
      const timeStr = `${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}:${String(t.getSeconds()).padStart(2, "0")}`;
      footText = `${timeStr} 更新`;
    }
    officialSec.append(
      el("div", { class: "gb-usage-foot" }, [
        el("span", { text: footText }),
        refreshBtn,
      ])
    );
    card.append(officialSec);
    return card;
  }

  return {
    refreshUsageQuota,
    renderUsagePopover,
  };
}
