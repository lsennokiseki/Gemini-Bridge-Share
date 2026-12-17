# Gemini Bridge 排查、诊断日志与常见故障速查

当用户反馈“网页端跑着跑着停了 / 报错 / 无权限 / 隧道连不上”时，按以下顺序执行诊断：

## 1. 一键只读自检（首选）

在项目根目录运行只读诊断脚本（不修改任何配置或数据库），一次输出进程与自启状态、本地端口连通性、各连接权限与并发积压、`mcp_trace*.jsonl` 聚合统计与隧道日志：
```powershell
powershell -ExecutionPolicy Bypass -File "<项目目录>\scripts\diagnose.ps1"
```

### `diagnose.ps1` 常用参数与组合示例

| 参数 | 默认值 | 说明 |
| --- | --- | --- |
| `-Hours <double>` | `0` | 仅统计最近 N 小时的 `mcp_trace.prev.jsonl` + `mcp_trace.jsonl` 记录；`0` 表示不限时间窗 |
| `-Cid <string>` | `""` | 按连接 ID 子串（支持完整 `link-<32位十六进制>` 或尾缀）过滤数据库与追踪日志 |
| `-Project <string>` | `""` | 按项目 ID（如 `my-project`）过滤 `activity`、`approvals` 与 `mcp_trace*.jsonl` |
| `-OnlyErrors` | 关 | 仅显示非成功/非批准的异常或拒绝记录 |
| `-IncludeSnapshot` | 关 | 附加输出第 6 节 `%LOCALAPPDATA%\GeminiBridge\logs\dom_snapshot.json` 摘要 |
| `-TraceLimit <int>` | `5` | 最多展示最近几条异常追踪明细 |
| `-ActivityLimit <int>` | `10` | 最多展示最近几条数据库活动记录 |
| `-AppDataRoot <string>` | `%LOCALAPPDATA%\GeminiBridge` | 指定诊断数据根目录（常用于沙箱或离线目录排查） |

```powershell
# 查看最近 24 小时全部异常，并附带网页 DOM 快照与决策轨迹尾部
powershell -ExecutionPolicy Bypass -File "<项目目录>\scripts\diagnose.ps1" -Hours 24 -OnlyErrors -IncludeSnapshot

# 按连接 ID 尾缀与项目筛选最近 6 小时记录
powershell -ExecutionPolicy Bypass -File "<项目目录>\scripts\diagnose.ps1" -Hours 6 -Cid "abcd1234" -Project "my-project"
```

## 2. 库表、日志与快照字段速查

1. **后端全量工具调用追踪日志**：
   - 路径：`%LOCALAPPDATA%\GeminiBridge\logs\mcp_trace.jsonl`（超过 2 MB 自动滚动到 `mcp_trace.prev.jsonl`）。
   - 核心字段：`ts`（ISO 带时区时间戳）、`cid`、`tool`、`project`、`mode`、`status`（`succeeded` / `failed` / `denied` / `running`）、`duration_ms`、`args`（长文本自动截断）、`result_summary`（可为字典或 JSON 字符串，含 `exit_code` / `stderr_tail` / `stdout_tail`）与 `error`（`windows_shell.py` 失败时会附带 `winerror`、`executable`、`cwd`、`command_line`）。
2. **本机控制面数据库**：
   - 路径：`%LOCALAPPDATA%\GeminiBridge\control.sqlite3`（必须使用 `?mode=ro` 只读方式打开）。
   - 核心表速查：
     - `connections` / `policies`：已配对连接（`id`、`label`）与按 `(cid, project)` 存储的授权策略；
     - `activity`：最近操作流水（`seq`、`cid`、`project`、`action`、`status`、`summary`、`log`）；
     - `approvals`：逐次审批记录（`id`、`cid`、`project`、`action`、`status`、`impact`、`created`）；
     - `active_tool_calls`：当前正在执行中的工具调用（`instance`、`id`、`project`、`action`、`started`）；
     - `local_job_controls`：长耗时命令的本机控制与取消记录（`id`、`approval_id`、`cid`、`requested`、`finished`、`outcome`）；
     - `session_handoffs`：跨会话交接快照（`id`、`project`、`cid`、`title`、`status`、`updated`）。
3. **后台隧道与自启日志**：
   - 路径：`%LOCALAPPDATA%\GeminiBridge\logs\tunnel.log`、`tunnel.err.log`，以及固定隧道守护日志 `cloudflared.err.log`（超过 2 MB 自动轮转）。
   - 查看自启与当前 `/mcp` 地址：`powershell -ExecutionPolicy Bypass -File "<项目目录>\scripts\manage_autostart.ps1" -Action Status`。
4. **网页前端轨迹与 DOM 快照**：
   - 环形决策轨迹：`gemini.google.com` 的 `localStorage["gb_web_trace_v1"]`（上限 120 条，含 `tab` 标签页标识、脱敏后的 `path`，记录 `gen_start`、`gen_end`、`mcp_dom_change`、`send_intent`、`nav_redirect`、`web_consent_nav`、`auto_activate_skip`、`auto_activate_run`、`web_consent_action`）。
   - DOM 快照：`%LOCALAPPDATA%\GeminiBridge\logs\dom_snapshot.json`（含 `meta.tabSessionId`、`meta.pathKind`、`meta.consentDiag`、`consentCards` 按钮状态及最多 30 条脱敏后的 `webTraceTail`）。
   - 持久化存储：项目别名（`gb_project_aliases_v1`）与取消激活列表（`gemini_bridge_deactivated_paths_v1`）保存在扩展的 `chrome.storage.local` 并跨标签实时同步；近 30 秒内的拒绝/失败会在控制栏上方亮出可点击中文警告胶囊。

## 3. 问题现象 → 模块与核心函数排障定位地图

| 问题现象 | 优先检查模块 | 核心函数 / 关键字段 |
| --- | --- | --- |
| 发送时未自动带 `@` 或反复挂载/跳过 | `extension-chromium/overlay/layout_shuttle.js`、`overlay/connector.js` | `syncAnchors()`、`tryAutoActivate()`；查 `gb_web_trace_v1` 中 `auto_activate_skip` / `auto_activate_run` |
| 从首页发问跳转到会话页后状态丢失 | `extension-chromium/overlay/layout_shuttle.js`、`bridge_overlay.js` | `markSendIntent()`、`syncAnchors()`；查 `send_intent`、`nav_redirect` 与 `web_consent_nav` |
| 确认卡未自动放行或手动点击后卡死/无反应 | `extension-chromium/overlay/web_consent.js`、`overlay/ui_panels.js`、`consent_detector.js` | `scanWebConsent()`、`actOnWebConsentCard()`、`safeClickHiddenCardButton()`；查 `consentDiag`、`consentCards` 与 `web_consent_action` |
| 模型锁定失效或切错思考模式 | `extension-chromium/overlay/model_lock.js` | `ensureModelLock()`、`openModelPicker()`；结合 `dom_snapshot.json` 的 `menus` / `menuItems` |
| 控制栏 MCP 呼吸灯/生成态误判或定时泄漏 | `extension-chromium/overlay/mcp_activity.js` | `scanDomMcpActivity()`、`isGeminiGenerating()`、`getActiveMcpSignal()`、`destroy()` |
| 工具调用无权限 / 命令拒绝 / 长命令卡住 | `backend/gemini_bridge/service.py`、`windows_shell.py`、`control_store.py` | 查 `diagnose.ps1 -Hours 24 -OnlyErrors` 的 `mcp_trace*.jsonl` 错误摘要与 `active_tool_calls` / `local_job_controls` |
| 公网隧道断连或 502 / 超时 | `scripts/manage_autostart.ps1`、`run_tunnel_hidden.ps1` | 查 `diagnose.ps1` 第 1~2 节及第 5 节 `cloudflared.err.log` / `tunnel.err.log` |

## 4. 本地核心单测命令

在 `<项目目录>` 根目录执行：
```powershell
# 一键运行全部前后端单测（带 30 秒进程树硬超时，防泄漏定时器挂死）
node tests/run_all.mjs

# 前端单文件/回归单测
node --test --test-timeout=15000 tests/test_project_anti_crosstalk.mjs tests/test_web_consent_click.mjs tests/test_auto_activate_deactivation.mjs tests/test_chat_mode_lock.mjs tests/test_observability_modules.mjs

# 后端核心单测（多项目防串台、Windows Shell 并发、PowerShell 反引号防护、撤销存储）
foreach ($f in Get-ChildItem tests -Filter "test_*.py") { & "$env:LOCALAPPDATA\GeminiBridge\install\venv\Scripts\python.exe" -B $f.FullName }
```

## 5. 常见故障速查表

| 现象 | 优先检查位置 | 常见原因与处理 |
| --- | --- | --- |
| 网页提示 `Connection lacks permission` / 控制栏亮「当前连接无权限」 | `control.sqlite3` 的 `connections` 与 `policies` 表 | 检查是否新配对了 `cid`；`T1.3` 已支持首次调用自动继承主连接权限，若仍无权限可在「权限设置」保存或重启服务使新代码生效 |
| `run_command` 报 `WinError 5` / 控制栏亮「命令执行被拒绝」 | `mcp_trace.jsonl` 与 `approvals` 表 | 查看 `error` 中的 `executable` 与 `cwd`；确认已重启 `gemini-bridge tunnel` 加载 `windows_shell.py` 修复 |
| 网页端调工具报路径不存在 / `[WinError 2]` | `mcp_trace.jsonl` 的 `args.path` | 检查模型是否拼错路径或超出项目根目录；`write_file` 在项目内会自动建父目录 |
| 网页端连不上本机 / 超时 | `diagnose.ps1` 第 1~2 节 + `runtime.json` | 隧道重启后 `/mcp` 域名会变，需在 `gemini.google.com/apps` 编辑旧连接更新 URL 并配对 |
| 网页提示「未能唤起 Gemini @ 菜单」且刷新（`F5`）无效 | 当前账号对应的 `gemini.google.com/apps`（多账号为 `/u/<n>/apps`） | Gemini 网页端未将该账号的自定义应用列表同步进聊天输入框；进入 `/apps` 页面，在「自定义应用」中找到 `Gemini Bridge`，点击 `…` → **「立即使用」** 重新唤醒上下文即可恢复 |
| 改了前端代码但网页没变化 | `chrome://extensions` 版本号 | 先运行 `sync_to_appdata.ps1`，再到 `chrome://extensions` 点刷新并按 `F5` 刷新 Gemini 页面 |
