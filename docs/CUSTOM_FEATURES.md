# Gemini Bridge 定制增强功能清单 (`v0.1.2-mod70`)

本分享包基于上游 `Sword-New-New/Gemini-Bridge` `v0.1.2`（MIT）进行深度增强，**零新增第三方 Python 依赖**，完全复用上游 `v0.1.2` 的 venv 与运行机制。

---

## 1. 前端扩展增强 (`extension-chromium/`)

前端已完成模块化拆分（`bridge_overlay.js` + `overlay/` 下 11 个原生 ESM 模块），主要增强如下：

1. **全会话与每轮自动挂载 `@Gemini Bridge`（防误触与非项目会话隔离）**
   - 打开 Gemini 首页或具备 Bridge 关联证据的新/历史对话且输入框为空时，自动触发一次 `@Gemini Bridge` 挂载；页面框架就绪即注入（`document_end`），遇到用户开始输入或粘贴正文会自动中止并清理临时 `@`。
   - 用户手动删除 `@Gemini Bridge` 芯片、或未挂载直接发送首条消息时，按整段会话解除激活，不再强行插回或污染普通纯问答会话。
2. **精准 `@` 浮层识别与防误触**
   - 仅在 `.cdk-overlay-container` 内识别真正的 `@` 连接菜单，过滤导航栏、技能页与网页问答表单的 `[role="option"]`，彻底消除误跳技能页或静默弹窗问题。
3. **按会话绑定项目、发前防串台拦截与中文别名**
   - 按会话路径（`/app/<id>`）独立记录绑定项目并持久化到 `chrome.storage.local`；支持记住最近一次手动切换的项目供后续新会话自动沿用，已绑定过的历史会话保持各自隔离。
   - 默认提取目录末级名称作为显示名，支持 8 色圆点区分与在快捷列表中**右键修改中文别名**；首次发消息或切换绑定后自动附带 `[Gemini Bridge 项目: <project_id>]` 提示。
   - 发送前结合路径前缀与项目关键词检测串台风险，疑似发错项目窗口时在顶栏弹出确认卡拦截，支持一键切换目标项目再发送。
4. **默认模型、思考等级与对话/任务模式固定 (`overlay/model_lock.js`)**
   - 支持在新会话自动切换至用户偏好的模型与思考深度，内置首页切换稳定期防抖与二级浮层子菜单兼容。
   - 侧栏新增「新会话模式」三态切换（`不固定` / `对话` / `任务`），与模型锁定独立生效。
5. **网页端确认卡自动放行与活动监控 (`overlay/web_consent.js` / `overlay/mcp_activity.js`)**
   - 支持自动点击跳过网页端 MCP 确认卡（含首页思考超 15 秒跳新会话保护），若原卡因网页安全策略未响应脚本点击，1.2 秒后自动解除遮罩并展开原确认卡兜底。
   - 独立可观测模块采集脱敏操作轨迹（`gb_web_trace_v1`），助力定位网页交互问题。
6. **网页端用量配额查询 (`overlay/usage_quota.js`)**
   - 通过后台标签静默读取 `/usage` 页面，在页内控制栏展示并缓存当前账号用量百分比。
7. **侧栏原生文件夹选择器与网页改版快照 (`overlay/ui_panels.js` / `overlay/dom_snapshot.js`)**
   - 侧栏与页内「添加工作目录」表单支持点击「选择…」调用 Windows 原生文件夹对话框。
   - 侧栏内置「采集界面结构（3秒后）」按钮，Gemini 网页改版时可一键导出脱敏 DOM 骨架与确认卡结构到 `%LOCALAPPDATA%\GeminiBridge\logs\dom_snapshot.json` 辅助快速适配。
8. **高并发与单页长连接性能优化 (`api.js` / `background.js` / `consent_detector.js` / `bridge_overlay.js`)**
   - `api.js` 改用 `chrome.runtime.connectNative` 复用持久化 Native Messaging 通道（60 秒空闲自动断开、断线自动重建、15 秒单次超时防死锁），避免高频轮询反复拉起 `cmd.exe + python.exe`；`background.js` 对 `dashboard.get` 增加 450 ms 短缓存与并发合并，并对 `approvals.list` / `activity.list` 做并发去重。
   - `consent_detector.js` 增加零重排快速预筛；`bridge_overlay.js` 为 `scanRevealablePaths` 增加节点级增量缓存，并优化 `refreshAll` 静默比对与轮询调度，消除流式重排与后台多会话串联重绘风暴。

---

## 2. 后端服务增强 (`backend/gemini_bridge/`，16 个补丁模块)

1. **多项目防串台拦截 (`project_registry.py` / `permission_scope.py` / `files.py`)**
   - 为全量文件工具补齐 `project` 参数；注册多个项目时，除 `file_access_scope` 外，省略 `project` 且传相对路径会被直接拦截；省略 `project` 调用 `file_access_scope` 时返回 `project_required` 与项目清单，避免静默泄露默认项目。
2. **自动读取项目规范 `AGENTS.md` (`project_registry.py` / `service.py`)**
   - `file_access_scope` 会自动扫描项目根目录的 `AGENTS.md`、`Agents.md`、`GEMINI.md`、`CLAUDE.md`，随 `instruction_contents` 一并返回给模型。
3. **新连接自动继承权限 (`permission_engine.py`)**
   - 同一台电脑切换或新增 Google 账号配对后，首次调用可自动继承已有主连接的项目权限，无需手工操作数据库。
4. **更稳健的 PowerShell 7 并发执行、反引号预检与大文件读取 (`windows_jobs.py` / `windows_shell.py` / `command_runtime.py` / `powershell_guard.py` / `files.py`)**
   - 优先解析独立版或 Store 版真实 `pwsh.exe` 避开 AppExecLink 并发 `WinError 5` 缺陷，并保留系统 `powershell.exe` 回退；补充失败命令 `stderr_tail` 日志采集。
   - 新增 `powershell_guard.py` 在审批入队前拦截双引号内未转义的反引号；放宽并发命令上限至 `48` 路、单次命令上限至 `12000` 字符、单次 `read_file` 读取上限至 `64 KiB`（硬上限 `128 KiB`），并为 `command_status` 增加有界短等待 `wait_seconds`（`0..20` 秒）。
5. **写/改前自动 Undo 撤回快照 (`undo_store.py` / `scripts/undo_restore.ps1`)**
   - 通过 `write_file` 覆写或 `apply_patch` 修改文件前，自动保存快照到独立 Undo 索引（`%LOCALAPPDATA%\GeminiBridge\undo\index.json`），支持通过 `gemini-bridge undo` 或 `scripts/undo_restore.ps1` 查看差异并一键撤回。
6. **控制面 SQLite WAL 加固与跨对话交接单 (`control_store.py` / `session_handoff.py`)**
   - 控制面数据库统一使用 `WAL` 模式与 10 秒锁等待超时，避免多窗口并发读写报错；新增 `project_handoff`（`save` / `read` / `list` / `close`）工具支持长任务跨会话断点交接。
7. **全量追踪日志、只读自检与睡眠唤醒自愈 (`service.py` / `scripts/diagnose.ps1` / `scripts/manage_autostart.ps1` / `scripts/run_tunnel_hidden.ps1`)**
   - 每次 MCP 工具调用写入 `%LOCALAPPDATA%\GeminiBridge\logs\mcp_trace.jsonl`（2 MB 自动滚动），配合 `scripts/diagnose.ps1`（支持按时间/连接/项目/错误过滤与公网探测）一键排查。
   - `manage_autostart.ps1` 支持注册系统睡眠唤醒事件任务 `GeminiBridgeWakeCheck`，休眠醒来自动探测公网 `/healthz` 并秒级重启 `cloudflared`；支持 `-RestartMcp` 不断隧道平滑重启后端。
8. **后端工具与控制面全链路异步化 (`files.py` / `project_edit.py` / `permission_engine.py`)**
   - 将全量文件与补丁工具（`file_access_scope`、`list_directory`、`read_file`、`write_file`、`create_upload_url`、`create_download_url`、`create_directory`、`move_file`、`read_lines`、`apply_patch`）及控制面事务/追踪落盘统一下放 `asyncio.to_thread` 线程池，消除同步 `git` 子进程与磁盘 I/O 对事件循环的阻塞。
9. **可选增强与平滑降级**
   - `native_host.py` 的 `projects.pick` 使用标准库 `tkinter`，若环境缺少 Tk 会自动提示手动粘贴路径，不影响服务运行。
   - `service.py` 自动探测 `rtk`，未安装时静默跳过。
   - `antigravity_sessions.py` 为可选功能（读取本机 Antigravity 会话库）；未安装 Antigravity 不影响服务启动与其他工具正常使用。

---

## 3. 近期版本变更日志

- **`v0.1.2-mod70`（2026-12-15）**：单页高频连开/高并发性能优化（前端消除流式重排与后台串联重绘风暴、Native Messaging 持久长连接与后台 450 ms 短缓存/并发去重、后端文件工具与控制面全链路 `asyncio.to_thread` 异步化，新增性能与并发回归测试）。
- **`v0.1.2-mod69`（2026-12-15）**：分享包文档与原地升级指南完善（补充从旧版如 `mod53` 原地升级 SOP、对齐前后端模块说明与脱敏校验）。
- **`v0.1.2-mod68`（2026-12-15）**：高并发接力与 SQLite 控制面加固（并发命令上限提至 `48` 路、SQLite WAL 与连接统一加固、`read_file` 单次读取上限放宽至 `64 KiB` / 硬上限 `128 KiB`）。
- **`v0.1.2-mod67`（2026-12-15）**：新会话与首页恢复“最近一次切换的项目”自动沿用，同时保留已绑定历史会话隔离与防串台门禁。
- **`v0.1.2-mod66`（2026-12-15）**：精简项目按钮视觉、修复下拉菜单圆点左侧裁切并将项目色板扩展至 8 色。
