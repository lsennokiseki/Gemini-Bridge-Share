import { svgIcon } from "./styles.js";
import { extractRevealableLocalPath, isCodeInModelReply } from "./dom_helpers.js";

export function createPathRevealController(ctx) {
  const { doc, win, transport, topHost, bottomHost, state } = ctx;

  let pathRevealToastEl = null;
  let pathRevealToastTimer = null;

  function canRevealPath() {
    const dash = state.dashboard;
    return Boolean(dash?.capabilities?.pathReveal) && typeof transport.revealPath === "function";
  }

  function clearPathRevealToast() {
    clearTimeout(pathRevealToastTimer);
    pathRevealToastTimer = null;
    pathRevealToastEl?.remove?.();
    pathRevealToastEl = null;
  }

  function showPathRevealToast(anchorEl, message, tone = "info") {
    clearPathRevealToast();
    if (!message || !doc.body) return;
    const toast = doc.createElement("div");
    toast.className = "gb-path-reveal-toast";
    toast.setAttribute("data-gb-path-toast", "1");
    toast.setAttribute("data-tone", tone);
    toast.setAttribute("role", "status");
    toast.textContent = message;
    const rect = anchorEl?.getBoundingClientRect?.();
    if (rect && rect.width > 0 && rect.height > 0) {
      const vw = win.innerWidth || 1280;
      const left = Math.max(12, Math.min(vw - 352, rect.left));
      const top = rect.top > 48 ? rect.top - 38 : rect.bottom + 8;
      toast.style.left = `${Math.round(left)}px`;
      toast.style.top = `${Math.round(top)}px`;
    } else {
      toast.style.right = "16px";
      toast.style.bottom = "16px";
    }
    doc.body.append(toast);
    pathRevealToastEl = toast;
    pathRevealToastTimer = setTimeout(() => clearPathRevealToast(), tone === "error" ? 3200 : 1800);
  }

  function clearRevealablePathButtons() {
    clearPathRevealToast();
    for (const btn of doc.querySelectorAll('[data-gb-path-reveal="1"]')) {
      const prev = btn.previousSibling;
      if (prev && prev.nodeType === 1) {
        prev._gbPathSig = null;
        prev._gbPathResolved = "";
      }
      btn.remove();
    }
  }

  function setRevealButtonVisual(btn, visual) {
    btn.setAttribute("data-state", visual);
    const iconName = visual === "ok" ? "check" : visual === "error" ? "alert" : "folder";
    btn.replaceChildren(svgIcon(iconName, 12));
  }

  function createPathRevealButton(targetPath) {
    const btn = doc.createElement("button");
    btn.type = "button";
    btn.className = "gb-path-reveal-btn";
    btn.setAttribute("data-gb-path-reveal", "1");
    btn.setAttribute("data-gb-path", targetPath);
    btn.setAttribute("data-state", "idle");
    btn.setAttribute("title", `在文件管理器中显示：${targetPath}`);
    btn.setAttribute("aria-label", `在文件管理器中显示 ${targetPath}`);
    btn.append(svgIcon("folder", 12));

    let resetTimer = null;
    btn.addEventListener("click", async (event) => {
      // 防御网页恶意脚本伪造点击：真实扩展环境下仅响应用户真实点击
      if (transport.mode === "extension" && event && event.isTrusted !== true) {
        return;
      }
      event?.preventDefault?.();
      event?.stopPropagation?.();
      if (btn.getAttribute("data-state") === "busy") return;
      if (!canRevealPath()) return;
      clearTimeout(resetTimer);
      btn.setAttribute("data-state", "busy");
      const currentPath = btn.getAttribute("data-gb-path") || targetPath;
      try {
        await transport.revealPath(currentPath, state.selectedProjectId || null);
        setRevealButtonVisual(btn, "ok");
        btn.setAttribute("title", `已在文件管理器中定位：${currentPath}`);
        resetTimer = setTimeout(() => {
          setRevealButtonVisual(btn, "idle");
          btn.setAttribute("title", `在文件管理器中显示：${currentPath}`);
        }, 1500);
      } catch (err) {
        const msg = err?.message || "无法在文件管理器中打开该路径。";
        setRevealButtonVisual(btn, "error");
        btn.setAttribute("title", msg);
        showPathRevealToast(btn, msg, "error");
        resetTimer = setTimeout(() => {
          setRevealButtonVisual(btn, "idle");
          btn.setAttribute("title", `在文件管理器中显示：${currentPath}`);
        }, 2800);
      }
    });
    return btn;
  }

  function scanRevealablePaths() {
    if (!canRevealPath()) {
      clearRevealablePathButtons();
      return;
    }
    const projects = state.dashboard?.projects ?? [];
    const hasWorkspace = projects.length > 0;
    const projectsSig = projects.map((p) => `${p?.id || ""}:${p?.path || ""}`).join("|");
    const codes = doc.querySelectorAll("code");
    for (const codeEl of codes) {
      if (!codeEl || !codeEl.parentElement) continue;
      if (topHost.contains(codeEl) || bottomHost.contains(codeEl)) continue;
      const existingNext = codeEl.nextSibling;
      const hasBtn = Boolean(
        existingNext &&
          existingNext.nodeType === 1 &&
          existingNext.getAttribute?.("data-gb-path-reveal") === "1"
      );

      const rawText = codeEl.textContent || "";
      const scanSig = `${projectsSig}|${rawText.length}|${rawText.slice(0, 48)}`;
      if (codeEl._gbPathSig === scanSig && (codeEl._gbPathResolved ? hasBtn : !hasBtn)) {
        continue;
      }

      const insideModelReply = isCodeInModelReply(codeEl);
      const insideExcluded =
        !insideModelReply ||
        Boolean(
          codeEl.closest?.(
            'pre, a, button, textarea, input, [contenteditable="true"], [contenteditable=""], [data-gb-hijacked], remy-confirmation-card, remy-confirmation-card-v2, [data-preview-consent-card]'
          )
        );
      const resolvedPath = insideExcluded
        ? null
        : extractRevealableLocalPath(rawText, { projects, hasWorkspace });

      codeEl._gbPathSig = scanSig;
      codeEl._gbPathResolved = resolvedPath || "";

      if (!resolvedPath) {
        if (hasBtn) existingNext.remove();
        continue;
      }
      if (hasBtn) {
        if (existingNext.getAttribute("data-gb-path") !== resolvedPath) {
          existingNext.setAttribute("data-gb-path", resolvedPath);
          existingNext.setAttribute("title", `在文件管理器中显示：${resolvedPath}`);
          existingNext.setAttribute("aria-label", `在文件管理器中显示 ${resolvedPath}`);
        }
        continue;
      }
      const btn = createPathRevealButton(resolvedPath);
      codeEl.parentElement.insertBefore(btn, codeEl.nextSibling);
    }
  }

  return {
    canRevealPath,
    showPathRevealToast,
    scanRevealablePaths,
    clearRevealablePathButtons,
    destroy: clearRevealablePathButtons,
  };
}
