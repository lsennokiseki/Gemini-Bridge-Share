# Gemini Bridge 定制增强功能清单 (`v0.1.2-mod112`)

本分享包基于上游 `Sword-New-New/Gemini-Bridge` `v0.1.2`（MIT）进行深度增强，**零新增第三方 Python 依赖**，完全复用上游 `v0.1.2` 的 venv 与运行机制。

---

## 1. 前端扩展增强 (`extension-chromium/`)

前端已完成模块化拆分（`bridge_overlay.js` + `overlay/` 下 32 个原生 ESM 模块，含 `panels/` 与 `features/`），主要增强如下：

1. **全会话与每轮自动挂载 `@Gemini Bridge`（防误触与非项目会话隔离）**
   - 打开 Gemini 首页或具备 Bridge 关联证据的新/历史对话且输入框为空时，自动触发一次 `@Gemini Bridge` 挂载；页面框架就绪即注入（`document_end`），遇到用户开始输入或粘贴正文会自动中止并清理临时 `@`。
   - 用户手动删除 `@Gemini Bridge` 芯片、或未挂载直接发送首条消息时，按整段会话解除激活，不再强行插回或污染普通纯问答会话。
2. **精准 `@` 浮层识别与防误触（含新版 Base-UI / Lexical 适配）**
   - 兼容旧版 `.cdk-overlay-container` 与新版 Gemini React + Base-UI `at-mentions-v2` 菜单及 `<span data-at-mention-chip="true">` 标签，过滤导航栏、技能分区与网页问答表单，消除误跳技能页、Skill 挤占失灵与回车误发送问题。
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
8. **单会话权限收紧、中途插话、交互式文件卡片与上下文用量统计**
   - 控制栏支持单会话 4 态收紧（`继承` / `只读` / `逐次确认` / `禁用`）与任务执行中途 `note` / `steer` 插话排队；
   - 回复中的 `GB_FILES_V1` 代码块在流式稳定后自动渲染为可直达本机定位的交互式文件卡片；底栏实时估算会话上下文 Token、分模型近 24 小时发送轮次，并在执行态自动瘦身释放工具名与项目名宽度。
9. **高并发与单页长连接性能优化 (`api.js` / `background.js` / `consent_detector.js` / `bridge_overlay.js`)**
   - `api.js` 改用 `chrome.runtime.connectNative` 复用持久化 Native Messaging 通道（60 秒空闲自动断开、断线自动重建、15 秒单次超时防死锁），避免高频轮询反复拉起 `cmd.exe + python.exe`；`background.js` 对 `dashboard.get` 增加 450 ms 短缓存与并发合并，并对 `approvals.list` / `activity.list` 做并发去重。
   - `consent_detector.js` 增加零重排快速预筛；`bridge_overlay.js` 为 `scanRevealablePaths` 增加节点级增量缓存，并优化 `refreshAll` 静默比对与轮询调度，消除流式重排与后台多会话串联重绘风暴。
10. **输入层统一适配、独占锁与全会话模型防降级 (`overlay/editor_adapter.js` / `overlay/composer_lock.js` / `overlay/automation_guard.js` / `overlay/model_lock.js`)**
    - 收口全部编辑器读写、选区、异步清理与发送重放逻辑，结合三层探测与单次写入原语闭环校验，根治新版 Lexical 下 `@` 残留、项目尾巴重复或丢失；
    - 通过 P0/P1/P2 独占锁、代际中止与发送后冷却消除挂载与发送并发竞态，并以统一自动化作用域守卫取代分散旗标，彻底废除隐式拉黑（仅认显式点击「已激活」取消）；
    - 默认模型锁定升级为全会话防官方切走，支持会话级手动接管、思考等级三维缓存、限流/不可选自动暂停轻提示，并在 `dom_snapshot.json` 中输出挂载耗时瀑布流与编辑器/锁状态。
11. **防改版加固、模型改名自愈、Lexical 异步取消与统计校准（`mod103`–`mod108`）**
    - 加固 Lexical 芯片与 `<form>` 内多框优先探测、轮次/流式状态兼容（含 `/agent`）及嵌套模型文本空格解析；抽离统一模型匹配器，在官方模型改名时通过唯一尾部代号兜底匹配并自动自愈已保存的旧目标名，排障轨迹保留 `seenOptions` 便于排查；
    - 针对新版 Lexical 编辑器新增 `beforeinput` 异步删芯片阶梯与取消防回弹守卫（禁用引发状态撕裂的直接 `chip.remove()`），根治点击「已激活」后芯片滞留并反向弹回激活态的问题；
    - 统计层改为批量消费 `recentToolCalls` 配合冷启动水位线、活跃归属门禁、项目强隔离及工具/思考/折叠头节点排除（阈值 `60k / 150k`），并通过首页预发口令 + 单事务原子认领根治新会话首轮漏计与跳转竞态；前后端同步将 CJK Token 估算除数校准为 `1.1`（基于官方 256k SentencePiece 词表实测）；`dom_snapshot.json` 新增零正文采样的 `conversationDomDiag` 诊断。
12. **工作区隐藏收纳、图标化排版与慢跳转/后台挂起保护（`mod109`–`mod112`）**
    - 灵动岛与设置抽屉的工作区下拉菜单新增一键「隐藏/收纳」功能（跨标签页持久化同步，不删本地文件，完整保留后端权限与历史会话绑定）；隐藏项统一收入菜单底部折叠分组「已隐藏 (N)」，支持展开后直接临时切换或一键恢复，隐藏当前首页默认项目时自动顺延至首个可见项目；
    - 操作按钮全面图标化（`eye` / `eyeOff` / `edit`）并采用悬停淡入与右侧同位蓝点叠放槽位，避免文字折行与横向错位；
    - 首页等待跳转新会话保护扩展至 `15s`（生成中兜底 `60s`），新增后台标签页 `tab_hidden` 挂起门禁（切后台不消耗重试、切回前台自动恢复），修复带芯片属性的 Quill 误判为 Lexical 并补齐发送按钮「中断」排除。

---

## 2. 后端服务增强 (`backend/gemini_bridge/`，39 个补丁模块)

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
7. **全量追踪日志、三档防泄密脱敏、只读自检与睡眠唤醒自愈 (`service.py` / `secret_redactor.py` / `scripts/diagnose.ps1` / `scripts/manage_autostart.ps1` / `scripts/run_tunnel_hidden.ps1`)**
   - 每次 MCP 工具调用写入 `%LOCALAPPDATA%\GeminiBridge\logs\mcp_trace.jsonl`（2 MB 自动滚动，附带体量与耗时计量），配合 `secret_redactor.py` 三档脱敏与 `scripts/diagnose.ps1`（支持 `-Summary` 单屏摘要与 `-Bundle` 脱敏排障打包）一键排查。
   - `manage_autostart.ps1` 支持注册系统睡眠唤醒事件任务 `GeminiBridgeWakeCheck`，休眠醒来自动探测公网 `/healthz` 并秒级重启 `cloudflared`；支持计划任务脱钩平滑重启后端（`-RestartMcp`），不断隧道不误杀。
8. **零依赖代码大纲、输出压缩与 UTF-8 安全读取 (`code_outline.py` / `output_compact.py` / `files.py` / `git_tools.py` / `file_cards.py`)**
   - `read_lines` 支持 `symbol="__outline__"` 零依赖提取 Python/JS/TS/PS1/MD/Go/Rust 代码大纲或按符号精准读取；`apply_patch` 支持 `check_syntax=true` 静态语法校验与近似行提示；`git_read(action="diff")` 自动生成符号变更摘要；`run_command` 支持清理 CLIXML/ANSI 噪声与框架感知压缩。
   - `read_file` 在 `offset > 0` 劈断多字节 UTF-8 字符时自动验证续字节并前移对齐边界；后端存储层已完成按域拆仓（`store/`）与全链路 `asyncio.to_thread` 异步化。
9. **单文件搜索托管、指令兜底注入与连接诊断（`project_tree.py` / `instruction_delivery.py` / `connection_diagnostics.py` / `output_compact.py` / `git_tools.py`）**
   - 托管 `project_tree.py` 支持单文件 `under` 搜索并拦截 `.git` 路径段与符号链接；Windows 下 `tree_stamp` 移除 `st_ctime_ns` 减少误报，并放宽安全 Git 子命令（范围 diff、`add`/`restore` 免 `--`、`checkout -b`/`switch --create`、`push -u`）；
   - 新增纯内存二级原子账本 `InstructionDeliveryLedger`（会话级 + 跨临时会话 600s TTL），跳过 `file_access_scope` 时由只读白名单工具自动兜底注入 `project_instructions`；命令与 Git 输出压缩补充显式 `omitted_chars` 遗漏回执与续取线索；
   - 新增脱敏环形 `ConnectionTrace` 与鉴权 `GET /healthz/trace` 端点，`scripts/diagnose.ps1` 默认打印最近 10 条连接诊断流水并支持 `-CheckTools`；`store/metrics.py` 与 `store/sessions.py` 扩展 `recentToolCalls` 批量返回及 `/__pending__/*` 预发口令原子认领合并。
10. **同会话 FIFO 并发串行、增量命令日志、搜索加速与启动自愈（`session_concurrency.py` / `command_runtime.py` / `project_tree.py` / `project_edit.py` / `code_outline.py` / `run_tunnel_hidden.ps1` / `diagnose.ps1`）**
    - 新增纯内存叶锁 `SessionConcurrencyGuard`：同一会话内已放行的并发写操作与 `run_command` 自动按到达顺序 FIFO 排队逐条执行，不再误弹并发审批弹窗打扰，只读/控制类动作与跨会话零等待并发；
    - Windows 子进程补齐 `CREATE_NO_WINDOW` 消除控制台闪黑框；`command_status` 默认 `incremental=True` 增量回传新增输出（支持 `incremental=False` 回看全量尾部），`compact=True` 结束态摘要零重复；命令环境白名单放行 `GITHUB_TOKEN`/`GH_TOKEN` 并纳入脱敏兜底；
    - `search_files` 新增 91 项二进制扩展名跳过、4 MiB 前置短路、整文件字节预检与非 Git 目录跳过 `git ls-files`；`read_project_files` 补齐 `symbol`/`__outline__` 批内同文件缓存与 120 KB 整批载荷预算护栏；修复 `code_outline.py` JS 正则字面量词法解析；
    - `run_tunnel_hidden.ps1` 固定隧道显式 `--protocol http2` 并在启动假死或 `/healthz` 未就绪时最多自动重试 3 次（失败弹出气泡提醒）；`diagnose.ps1` 新增 `-Snapshot` 单屏排障快照诊断。
11. **可选增强与平滑降级**
   - `native_host.py` 的 `projects.pick` 使用标准库 `tkinter`，若环境缺少 Tk 会自动提示手动粘贴路径，不影响服务运行。
   - `service.py` 自动探测 `rtk`，未安装时静默跳过。
   - `antigravity_sessions.py` 为可选功能（读取本机 Antigravity 会话库）；未安装 Antigravity 不影响服务启动与其他工具正常使用。

---

## 3. 近期版本变更日志

- **后端与运维综合优化（2026-12-23，基于 `v0.1.2-mod112`）**：新增 `session_concurrency.py` 实现同会话已放行变更调用纯内存 FIFO 排队串行（消除并发审批弹窗打扰）；Windows 补齐 `CREATE_NO_WINDOW` 消除闪黑框；`command_status` 改为默认增量日志回传并支持 `compact=True` 结束态零重复摘要；`search_files` 增加二进制扩展名跳过、4 MiB 短路与整文件字节预检加速；`read_project_files` 补齐批内同文件符号缓存与 120 KB 载荷预算护栏；修复 `code_outline.py` JS 正则词法解析；命令环境放行 `GITHUB_TOKEN`/`GH_TOKEN` 并加脱敏兜底；固定隧道显式 `--protocol http2` 并加固启动假死 3 次自动重试，`diagnose.ps1` 新增 `-Snapshot` 单屏快照诊断。
- **`v0.1.2-mod112`（2026-12-22）**：修复首页展开「已隐藏」工作区后点击隐藏项目无法切回的问题，隐藏当前首页默认项目时自动顺延至首个可见项目。
- **`v0.1.2-mod111`（2026-12-22）**：首页慢跳转保护扩展至 `15s`（生成中兜底 `60s`）防止抢跑自动挂载，新增后台标签 `tab_hidden` 挂起与切回前台自动恢复；修复带芯片属性的 Quill 误判为 Lexical 并补齐发送按钮「中断」排除。
- **`v0.1.2-mod109`–`mod110`（2026-12-21）**：新增网页端工作区「隐藏/收纳」功能（跨标签页持久化、保留权限与历史绑定，统一折叠至底部「已隐藏」分组），并将菜单操作按钮升级为悬停淡入图标与同位蓝点叠放槽位。
- **`v0.1.2-mod108`（2026-12-19）**：基于官方 Gemini/Gemma 256k SentencePiece 词表实测校准前后端 Token 估算公式（`usage_metrics.py`、`overlay/features/context_meter.js`），将 CJK 除数由 `1.4` 同步调整为 `1.1`（非 CJK 保持 `3.8`），显著收敛中文技术文档与混合源码的估算偏差。
- **`v0.1.2-mod107`（2026-12-19）**：修复新版 React + Base-UI + Lexical 页面点击「已激活」取消后芯片未被删除并立即弹回「已激活」的问题——新增引擎适配的 `beforeinput` 异步删芯片阶梯与诚实复检，禁用 Lexical 直接 `chip.remove()`，并增加 1000 ms 取消防回弹守卫与 `deactivate_diag` 诊断轨迹。
- **`v0.1.2-mod106`（2026-12-19）**：首页预发口令治本与原子认领（`store/sessions.py`、`native_host.py`、`chat_binding.js`、`activation_fsm.js`），消除新会话首轮无口令竞态；补充 `[data-test-id="model-response"] [aria-busy="true"]` 流式检测与任务折叠头噪声排除。
- **`v0.1.2-mod105`（2026-12-19）**：上下文统计精准化（`tool_call_metrics` 上限 `200`、新增 `recentToolCalls` 批量返回、冷启动水位线与活跃归属门禁、阈值调整为 `60k / 150k`），并在排障快照中新增脱敏 `conversationDomDiag`。
- **`v0.1.2-mod104`（2026-12-19）**：抽离共用 `findModelOptionMatch` 统一精确/代号兜底匹配，修复模型改名后误报“限流或额度紧张”并自动自愈存储中的旧目标名；排障轨迹保留 `seenOptions` 基础类型数组。
- **`v0.1.2-mod103`（2026-12-19）**：前后端防改版加固与诊断增强——前端加固 Lexical 芯片、多框优先、流式轮次兼容及嵌套文本空格解析；后端新增 `project_tree.py` 单文件搜索、`instruction_delivery.py` 二级原子账本兜底注入、`connection_diagnostics.py` 脱敏连接诊断与 `GET /healthz/trace`、显式省略字数回执及安全 Git 放宽。
- **`v0.1.2-mod101`–`mod102`（2026-12-19）**：完成输入层统一重构，新增 `overlay/editor_adapter.js`、`composer_lock.js`、`mention_menu.js` 与 `project_matcher.js`，建立 P0/P1/P2 独占锁与发送精确决策树并补充原生 CDP 回归夹具；`mod102` 修复 `auto_mount` 自持锁误判为 `locked_by_send` 的回归问题并闭合取消/芯片并发竞态。
- **`v0.1.2-mod96`–`mod100`（2026-12-19）**：全面适配新版 React + Base-UI + Lexical 界面：实时解析 `已选模型：Neon 中` 按钮、剥离 Material Symbols 图标字形与飞出式思考等级子菜单精确识别；将项目尾巴插入改为单次发射 + 发送前 DOM 校验闭环（消除双尾巴/零尾巴），阻止首页跳转窗口抢跑自动挂载并增强 Lexical `@` 异步回退清理。
- **`v0.1.2-mod93`–`mod95`（2026-12-18）**：升级默认模型锁定为全会话持续防官方切走（含会话级手动接管、限流自动暂停轻提示）；新增 `overlay/automation_guard.js` 统一作用域守卫、思考等级三维缓存与挂载耗时瀑布流；废除隐式猜测拉黑（仅认显式取消）；修复 `isEditorComposing` 残留卡死问题。
- **`v0.1.2-mod90`–`mod92`（2026-12-18）**：修复多会话切换/刷新后自动跳过网页确认失效问题；屏蔽合成探测点击污染菜单计时，消除模型锁定后假卡顿并优化门控定时唤醒。
- **`v0.1.2-mod89`（2026-12-17）**：全面适配 Gemini 新版 React + Base-UI + Lexical 界面（识别 `data-at-mention-chip="true"` 与无 `.cdk-overlay-container` 的 `at-mentions-v2` 菜单，排障快照新增编辑器芯片骨架与激活诊断）。
- **`v0.1.2-mod85`–`mod87`（2026-12-17）**：`read_file` 多字节 UTF-8 切片边界自动对齐；底部灵动岛执行态（含后台调用胶囊）自适应瘦身；`sync_to_appdata.ps1` 同步后自动脱钩平滑拉活 MCP。
- **`v0.1.2-mod81`–`mod84`（2026-12-17）**：架构防膨胀棘轮与插件插槽落地、激活逻辑状态机化、后端 `control_store` 按域拆仓至 `store/`；新增会话上下文 Token 估算、分模型近 24 小时发送轮次统计与后端 MCP 体量计量。
- **`v0.1.2-mod76`–`mod80`（2026-12-16）**：新增单会话权限收紧、中途 `note`/`steer` 插话、`GB_FILES_V1` 交互式文件卡片；补全 `@` 菜单 Skill 分区过滤与慢加载状态机退避重试。
- **`v0.1.2-mod71`–`mod75`（2026-12-15 – 2026-12-16）**：新增三档纯标准库防泄密脱敏、无状态 `GET /mcp` 守卫与优雅退出、打字/IME/外部菜单防打扰、`code_outline` 零依赖代码大纲、`apply_patch` 静态语法校验、终端输出智能压缩与结构化跨对话交接单。
- **`v0.1.2-mod70`（2026-12-15）**：单页高频连开/高并发性能优化（前端消除流式重排与后台串联重绘风暴、Native Messaging 持久长连接与后台 450 ms 短缓存/并发去重、后端文件工具与控制面全链路 `asyncio.to_thread` 异步化，新增性能与并发回归测试）。
- **`v0.1.2-mod69`（2026-12-15）**：分享包文档与原地升级指南完善（补充从旧版如 `mod53` 原地升级 SOP、对齐前后端模块说明与脱敏校验）。
- **`v0.1.2-mod68`（2026-12-15）**：高并发接力与 SQLite 控制面加固（并发命令上限提至 `48` 路、SQLite WAL 与连接统一加固、`read_file` 单次读取上限放宽至 `64 KiB` / 硬上限 `128 KiB`）。
- **`v0.1.2-mod67`（2026-12-15）**：新会话与首页恢复“最近一次切换的项目”自动沿用，同时保留已绑定历史会话隔离与防串台门禁。
- **`v0.1.2-mod66`（2026-12-15）**：精简项目按钮视觉、修复下拉菜单圆点左侧裁切并将项目色板扩展至 8 色。
