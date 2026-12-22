# Gemini Bridge 定制分享包 (`v0.1.2-mod112`)

基于开源项目 [`Sword-New-New/Gemini-Bridge`](https://github.com/Sword-New-New/Gemini-Bridge)（`v0.1.2`，MIT）深度定制的本地 MCP 桥接增强版，让 **Gemini 网页端** 在逐次审批的安全边界内直接读写本机项目文件、检索代码、运行终端命令并管理多项目会话。

---

## 一键让你的 AI 接管安装（推荐）

如果你不熟悉 PowerShell 或命令行，**直接把本压缩包解压后交给你的 AI**（支持 Cursor / Claude Code / Codex / Antigravity / Windsurf 等带终端权限的 AI，也支持 Gemini / Claude / ChatGPT 网页版），然后复制下面这段提示词发给它：

```markdown
请你帮我在这台 Windows 电脑上安装并配置这个 Gemini Bridge 定制分享包。

执行规则（请严格遵守）：
1. 先完整阅读当前分享包内的 `AI_INSTALL_GUIDE.md`，严格按其中的分步 SOP 推进，不要凭猜测跳步或改用未锁定版本的上游安装命令。
2. 环境适配：
   - 如果你可以直接读取本地文件和运行 PowerShell 命令：先做环境预检，每执行一步都验证输出是否符合预期再进入下一步；
   - 如果你是纯对话模式、无法直接操作我的电脑：请不要假装已执行，而是每次只给我 1 步可直接复制粘贴到 PowerShell 的命令，等我把输出结果发给你后再继续下一步。
3. 遇到必须由我手动在浏览器完成的操作（如打开 `chrome://extensions` 加载未解压扩展、复制 32 位扩展 ID、在 `gemini.google.com/apps` 添加 MCP 连接并获取配对码）时，请主动暂停并给出清晰的操作说明，等我完成后再继续。
4. 安全红线：不要把 `C:\`、桌面或整个用户目录注册为项目（等我指定具体工作目录再注册）；不要修改写文件/删文件/执行命令的默认审批策略；不要把 `runtime.json` 里的敏感字段或本机数据库内容原样发到公网。

现在请开始第一步：读取 `AI_INSTALL_GUIDE.md` 并执行环境预检。
```

> 手动安装、**旧版升级**或想了解每一步细节，请直接查阅 [`AI_INSTALL_GUIDE.md`](./AI_INSTALL_GUIDE.md)。

---

## 已装过旧版如何更新（原地升级，保留全部配置）

如果你之前已经装过本定制版的旧分享包（如 `v0.1.2-mod53`），**不需要重装上游底座，也不需要重新绑定扩展 ID 或重新配对 Gemini 网页**——你已授权的项目列表、权限设置和对话绑定都会完整保留。

### 方式 1：让你的 AI 一键帮你升级（推荐）

把新压缩包解压（如果你之前在旧包的 `scripts/` 下自己建过固定域名配置 `tunnel.config.json`，先顺手留存一份或直接覆盖解压到原分享包目录），然后对你的 AI 发送下面这段话：

```markdown
我已经下载了新版 Gemini Bridge 定制分享包，请帮我从旧版原地升级到当前版本。

执行规则（请严格遵守）：
1. 先读取新包内的 `AI_INSTALL_GUIDE.md` 第 2.5 节「已安装旧版的原地升级路径」，按步骤执行，不要重装上游 `v0.1.2`，也不要删除 `%LOCALAPPDATA%\GeminiBridge` 下的 `projects.json`、`control.sqlite3` 等本机数据。
2. 覆盖同步代码时运行 `.\sync_to_appdata.ps1`；如果我之前用过 `manage_autostart.ps1` 开机自启，请再运行一次 `Install`（补装新增的睡眠唤醒自愈任务，并把任务路径更新到当前目录）和重启命令；如果我原先目录里有自建的 `scripts\tunnel.config.json`，提醒我先拷过来再执行。
3. 执行完后明确提醒我在 `chrome://extensions` 点刷新并在 `gemini.google.com` 按 `F5`，最后运行 `.\scripts\diagnose.ps1` 验收。
```

### 方式 2：自己手动 4 步升级

1. **同步新版代码**：解压新包后，在**新包根目录**打开 PowerShell 运行：
   ```powershell
   powershell -ExecutionPolicy Bypass -File ".\sync_to_appdata.ps1"
   ```
   *(若你之前自己配置过 `scripts\tunnel.config.json` 固定域名，请先把旧目录里的该文件复制到新包的 `scripts\` 下。)*
2. **重启后端服务**：
   - **之前配过开机自启**：依次执行（顺便注册新版自带的「电脑休眠唤醒自动救活隧道」任务）：
     ```powershell
     powershell -ExecutionPolicy Bypass -File ".\scripts\manage_autostart.ps1" -Action Install
     powershell -ExecutionPolicy Bypass -File ".\scripts\manage_autostart.ps1" -Action Restart
     ```
     *(如果你用的是免费临时隧道，重连后 `/mcp` 地址会变化，按终端/剪贴板提示到 `gemini.google.com/apps` 更新并 `approve` 新配对码即可；若使用固定域名且只想不断连重启后端，可改用 `-Action RestartMcp`。)*
   - **平时手动开窗口跑 `gemini-bridge tunnel`**：按 `Ctrl+C` 关掉旧窗口再重新运行一次即可。
3. **刷新浏览器扩展和网页**：打开 `chrome://extensions`（Edge 为 `edge://extensions`），点 **Gemini Bridge** 卡片上的**刷新**图标（确认版本号变为 `0.1.2-mod112`），再切回 `gemini.google.com` 按 **`F5`**。
4. **验证正常**：运行 `powershell -ExecutionPolicy Bypass -File ".\scripts\diagnose.ps1"` 确认进程、端口和连接正常。

---

## 核心增强亮点

- **全自动 `@Gemini Bridge` 挂载与防误触**：进入首页或新对话自动挂载连接，按会话独立记录解除状态；精准限定 `@` 浮层范围，避免误点技能页、表单选项或普通历史会话。
- **按会话绑定项目 + 发前防串台拦截**：每个 Gemini 对话独立记住绑定的本机项目目录（新会话自动沿用最近一次切换的项目），支持中文显示名、8 色圆点区分与右键改名；发消息前自动检测路径/关键词串台并在顶栏弹卡拦截，后端同步强制多项目防串台门禁。
- **自动读取项目规范 (`AGENTS.md`)**：调用 `file_access_scope` 时自动带回项目根目录的 `AGENTS.md` / `GEMINI.md` / `CLAUDE.md`，让 AI 开局就懂你的项目约定。
- **默认模型、思考等级与对话/任务模式固定 + 用量显示**：支持新会话自动切换指定模型、思考深度与「对话 / 任务」模式，并在控制栏展示当前账号用量。
- **网页确认卡稳健放行 + 原生选目录与改版快照**：支持自动跳过网页端确认卡（含未消费自动展开原卡兜底）；侧栏与页内面板可直接调起 Windows 原生文件夹选择框，遇到 Gemini 网页改版可一键采集脱敏 DOM 快照辅助适配。
- **高并发与长连接性能优化（`mod70`）**：Native Messaging 改用持久长连接复用并增加后台请求去重与短缓存；前端消除流式重排与后台会话重绘风暴；后端文件工具与控制面全链路 `asyncio.to_thread` 异步化，多标签高频并发下稳定流畅。
- **单会话收紧、中途插话与上下文/文件卡片增强（`mod76`–`mod89`）**：支持单会话权限收紧、任务执行中途 `note`/`steer` 插话、会话上下文 Token 估算与分模型轮次用量统计、`GB_FILES_V1` 交互式文件卡片、`read_file` 多字节 UTF-8 边界自动对齐、底栏执行态自适应瘦身，以及全面适配新版 Gemini React/Base-UI/Lexical 界面与一体化排障现场包。
- **输入层统一重构与全会话防降级锁定（`mod90`–`mod102`）**：新增统一编辑器适配层（`overlay/editor_adapter.js`）与独占锁调度（`overlay/composer_lock.js`），根治新版 Lexical 下 `@` 残留、重复/丢失项目尾巴与并发抢占竞态；升级默认模型锁定为全会话持续防官方切走（含会话级手动接管与限流自动暂停轻提示），补齐统一自动化作用域守卫、输入法组合态自愈与挂载耗时瀑布流诊断，并彻底废除隐式拉黑（仅认显式点击「已激活」取消）。
- **防改版加固、连接诊断与会话统计精准化（`mod103`–`mod108`）**：加固 Lexical 芯片/多框优先/轮次流式检测与模型嵌套文本空格解析，支持模型改名后代号兜底匹配与旧目标名自动自愈，并在新版 Lexical 下通过 `beforeinput` 异步删芯片与取消防回弹守卫根治点击「已激活」后芯片复生回弹；后端新增单文件搜索托管、项目指令二级原子账本兜底注入、显式省略字数回执、Git 安全放宽与 `GET /healthz/trace` 连接诊断；上下文统计升级为批量 `recentToolCalls` + 活跃归属门禁、首页预发口令原子认领与 CJK Token 除数实测校准（`1.1`），消除首轮漏计与中文估算偏差。
- **工作区隐藏收纳、后台防抢跑与后端并发/搜索加速（`mod109`–`mod112`）**：灵动岛与设置抽屉新增工作区一键「隐藏/收纳」（不删本地文件、保留权限与历史绑定，采用悬停图标按钮且支持展开「已隐藏」临时切回）；扩展首页慢跳转保护至 `15s`（生成中兜底 `60s`）并新增后台标签页自动挂起恢复；后端新增同会话并发变更纯内存 FIFO 自动排队串行（消除并发审批弹窗打扰）、Windows 无窗口子进程（消除命令闪黑框）、`command_status` 增量日志回传、`search_files` 二进制跳过与字节预检加速、`read_project_files` 批内符号缓存与载荷预算护栏，以及固定隧道 `--protocol http2`、启动假死自动重试与 `diagnose.ps1 -Snapshot` 单屏快照诊断。
- **代码智能、三档防泄密脱敏与唤醒自愈**：支持 `code_outline` 按符号读取与 `apply_patch` 静态语法校验、三档纯标准库防泄密脱敏与诊断打包、PowerShell 7 实机定位与 48 路高并发、SQLite WAL 加固、`run_command` 反引号预检、写/改前自动保存 Undo 撤回快照（`undo_restore.ps1`）、`project_handoff` 跨对话交接单，以及睡眠唤醒后秒级自动救活隧道。

完整增强清单见 [`docs/CUSTOM_FEATURES.md`](./docs/CUSTOM_FEATURES.md)。

---

## 运行前提

- **操作系统**：Windows 10 / 11
- **浏览器**：Chromium 内核浏览器（Chrome / Edge / Brave）
- **Python**：Python 3.11+（推荐 3.12，包含标准 `tkinter` 组件）
- **Gemini 账号**：已开通 Gemini 网页端 Apps / MCP 自定义连接功能

---

## 安全红线（务必阅读）

1. **只注册具体工作子目录**：切勿把 `C:\`、`D:\`、桌面目录或整个用户主目录（`C:\Users\<用户名>`）注册为项目。
2. **保留默认审批策略**：写文件（`write`）、删文件（`delete`）、执行命令（`command`）请保持默认的「每次审批（`ask`）」，先看清 Diff 或命令内容再点允许。
3. **切勿泄露运行态目录与地址**：不要将 `%LOCALAPPDATA%\GeminiBridge`（含 `runtime.json`、`control.sqlite3`、`owner.sqlite3`、`projects.json`）或正在运行的 `/mcp` 地址发给他人，也不要同步到公开网盘。

---

## 目录说明

| 路径 | 用途 |
| --- | --- |
| `AI_INSTALL_GUIDE.md` | 面向 AI 与进阶用户的确定性分步安装、绑定与排障 SOP |
| `sync_to_appdata.ps1` | 前端/后端语法校验 + 上游 `0.1.2` 强版本门禁 + 同步脚本 |
| `backend/gemini_bridge/` | 39 个后端定制补丁模块（覆盖安装到上游 `v0.1.2` venv 中） |
| `extension-chromium/` | 完整定制版 Chromium 扩展（`0.1.2-mod112`） |
| `scripts/` | 一键只读自检（`diagnose.ps1`）、开机与唤醒自愈（`manage_autostart.ps1` / `run_tunnel_hidden.ps1`）、Undo 撤回（`undo_restore.ps1`）与可选固定域名配置示例 |
| `docs/` | 定制功能清单、多账号接入、故障速查与网页改版适配 SOP |
| `templates/` | 可直接复制到 Gemini 的助手技能模板与 `AGENTS.md` 示例 |

---

## 开源协议与致谢

本项目基于 [`Sword-New-New/Gemini-Bridge`](https://github.com/Sword-New-New/Gemini-Bridge) `v0.1.2` 定制，沿用 **MIT License**，详见 [`LICENSE`](./LICENSE)。
