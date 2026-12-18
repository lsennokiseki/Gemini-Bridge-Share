# Gemini 网页改版与挂载稳定性标准 SOP

当 Google Gemini 网页端改版或出现 `@` 挂载、项目尾巴、输入区定位、模型锁定或网页确认卡异常时，后续会话严格按以下四步与硬不变量推进，**无需用户手动开 F12 找 HTML**。

## 1. 第一步：引导用户一键采集结构快照

让用户在 Chrome 右侧打开 **Gemini Bridge 侧栏**（点击浏览器右上角扩展图标即可展开，不依赖网页内嵌栏是否正常）：
- 在侧栏 **「改版排查」** 一行点击 **「采集界面结构（3秒后）」**；
- 若异常涉及浮动菜单（如 `@` 菜单、`+` 上传菜单、模型切换下拉），提示用户在 **3 秒倒计时内** 在左侧 Gemini 网页点开对应菜单。

快照通过 `native_host.py`（`dom.snapshot`）写入 `%LOCALAPPDATA%\GeminiBridge\logs\dom_snapshot.json`（脱敏骨架，`schemaVersion: 1`，不含正文；未连本机服务时回退剪贴板）。

## 2. 第二步：读快照定位（优先查新增观测字段）

用脚本提取 `dom_snapshot.json` 精简摘要，不要把整份 JSON 倒进上下文：

| 现象 | 核心快照字段 | 对应源码模块 |
| --- | --- | --- |
| 自动挂载不触发 / 自锁 / `@` 残留 | `composer.detectedEngine`、`runtimeState.composerLock`、`fsmSnapshot.transitions`、`lastActivateDiag`、`webTraceTail` | `overlay/editor_adapter.js`、`composer_lock.js`、`activation_fsm.js`、`connector_actions.js`、`connector.js` |
| `@` 菜单抓错项 / 误点 Skill | `overlayContainer`、`menus`、`menuItems` | `overlay/mention_menu.js`、`connector.js` |
| 项目尾巴漏写 / 双写 / 错项目 | `webTraceTail`（`tag_insert_result`、`send_intent`、`project_mismatch_guard`）、`composer.detectedEngine` | `overlay/editor_adapter.js`、`composer_events.js`、`chat_binding.js`、`project_matcher.js` |
| 控制栏遮挡输入区 / 找不到输入框 | `composer`、`bottomControls` | `overlay/dom_helpers.js`、`layout_shuttle.js` |
| 自动锁定模型 / 思考深度失效 | `meta.modelLock`、`bottomControls`、`menus`、`menuItems` | `overlay/model_lock.js`、`model_menu_dom.js` |
| 网页确认卡未识别或未自动放行 | `consentCards`、`meta.consentDiag`、`webTraceTail` | `consent_detector.js`、`overlay/web_consent.js`、`overlay/ui_panels.js` |
| 用量百分比读取失败 | 后台 `/usage` 文本匹配 | `background.js`、`overlay/usage_quota.js` |

### `mod93`–`mod102` 高频症状速查

- **`locked_by_send` 反复刷屏但 `composerLock` 是 `{ locked: false, epoch: 0 }`**：检查 `activation_fsm.js` 的 `getPreInsertAbortReason` 是否误拦截了 `auto_mount` 自身持有的锁（`allowSelfAutoMount: true`）。
- **首页发出首条消息后新会话残留孤立 `<span data-lexical-text="true">@</span>`**：检查 `TURN_SENT` 冷却、`home_redirect` 前是否抢跑，以及 `revertPrefix` 清理等待是否误传入已中止的 `signal`。
- **Lexical 项目尾巴双写或零尾巴**：检查是否绕过 `editor_adapter.js` 同步连发了两种写入方法，或 `execCommand` 假成功回滚未被微任务/异步复检捕获。
- **所有新会话都报 `user_typing` 不挂载**：检查 `runtimeState.isEditorComposing` 是否残留未清理（`compositionend`、`focusout`、`ROUTE_CHANGE`）。

## 3. 挂载与输入层 6 条硬不变量（改前必核对）

1. **单一适配层，严禁同帧双插**：`connector.js`、`chat_binding.js`、`composer_events.js` 不得直接调用 `doc.execCommand`、`makeInputEvent("beforeinput", ...)` 或 `createTextNode`；一切读写、选区、清理与发送统一走 `overlay/editor_adapter.js`。每次尝试只派发 **1 种**写入原语，未确认落地才异步降级。
2. **自持锁放行与显式取消同步落地**：`auto_mount` 拿到锁后的插入前自检必须传入 `allowSelfAutoMount: true`（仍严格拦截 `send_pipeline` 与冷却期）；`triggerDeactivateConnector` 必须先同步写入取消态再异步清理 DOM；首页显式取消且抢按 Enter 带非空正文时，抢占分支必须同步记录 `pendingHomeDeactivatedTransferAt`。
3. **清理阶段禁止传已中止 `signal`**：`revertPrefix` 等异步清理等待必须走独立 `waitMs`，否则 `signal.aborted === true` 会令等待变为 `0ms`，导致 Lexical 内部状态未清空而残留 `@`。
4. **发送异步前同步按发起路由记账**：`composer_events.js` 凡含 `await` 的发送路径，必须在进入异步前捕获 `sourcePath` 并同步完成归属记账（含 `replaySendAfterMismatch`）；异步恢复后必须校验 `!signal.aborted && location.pathname === sourcePath` 才允许重放发送。
5. **见芯片即退锁 & 隐身 `@` 菜单特例**：`activateGeminiConnector` 轮询中一旦检测到芯片已出现，立刻清理并退出为 `already_active` 释放锁；发送捕获遇到 `isExternalPopupMenuOpen()` 且 `composerLock.getHolder() === "auto_mount"` 时，必须同步拦截并向下抢占，不得按普通外部弹层放行。
6. **禁止只测孤立函数**：任何涉及挂载、锁、发送或编辑器的改动，**必须跑通“整机联动”测试**（状态机 → `connector_actions` → `composer_lock` → `shouldAbortBeforeInsert`），不能只单测单个工具函数。

## 4. 第三步：修改源码、递增版本与必跑验证

1. 仅修改本项目源码目录（`extension-chromium\`），绝不手改 `AppData\Local\GeminiBridge`。
2. 递增 `extension-chromium\manifest.json` 的 `version` 与 `version_name`，并在 `docs/CHANGELOG_MODS.md` 顶部倒序记日志。
3. **必跑验证清单**：
   ```powershell
   node tests/run_all.mjs --scope=activation,frontend-ui
   node tests/browser/run_browser_tests.mjs
   powershell -ExecutionPolicy Bypass -File ".\sync_to_appdata.ps1"
   ```
   - `sync_to_appdata.ps1` 会自动刷新并校验 `docs/CODE_MAP.md`（上限 `14,336 B`）、执行 `scripts/check_arch.py --strict`（不得调大阈值）并平滑重启探活 `/healthz`。
4. 验证通过后在根目录执行本地 `git add` 与 `git commit`（不主动 `git push`）。
5. 提醒用户在 `chrome://extensions` 点 **刷新**，并在 `gemini.google.com` 按 **`F5`**；若改了 `native_host.py`，刷新扩展后下次原生消息自动拉起（改了 `service.py` 则由 `sync_to_appdata.ps1` 自动平滑重启）。
