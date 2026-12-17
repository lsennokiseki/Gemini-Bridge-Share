# Gemini Bridge 定制版 AI 辅助安装指南 (`v0.1.2-mod89`)

本指南面向协助用户完成部署的 **AI 助手**（以及希望按确定性步骤手动安装的进阶用户）。请严格按阶段顺序推进，每一步均先验证退出码与预期输出再进入下一步。

---

## 1. AI 执行总原则与护栏

1. **区分执行环境**：
   - **有本地终端权限（Cursor / Claude Code / Codex / Antigravity / Windsurf 等）**：直接读取文件、在当前分享包根目录运行 PowerShell 命令并核对输出；遇到标有 `【人类操作】` 的浏览器步骤时必须暂停，向用户给出清晰指引并等待回复。
   - **纯对话模式（网页版 Gemini / Claude / ChatGPT）**：严禁假装已执行命令。每次只给出 **1 步** 可直接复制粘贴到 PowerShell 的命令，等用户贴回输出后再判断并推进下一步。
2. **强制锁定上游版本 `v0.1.2`**：
   - 本分享包中的 `backend/gemini_bridge/` 是针对上游 `Sword-New-New/Gemini-Bridge` **`v0.1.2`** 的 35 文件增量补丁。
   - **严禁**直接运行未锁版本的 `irm .../main/scripts/bootstrap.ps1 | iex`（上游 `main` 分支已演进至不兼容的 `v0.2.x`）。
   - `sync_to_appdata.ps1` 内置强版本门禁：若检测到已安装版本不是 `0.1.2`，会自动中止覆写。
3. **安全护栏（不可违背）**：
   - 严禁把 `C:\`、`D:\`、桌面目录或整个用户目录注册为项目，必须让用户指定具体工作子目录（如 `D:\Projects\my-notes`）。
   - 严禁修改写文件、删文件、执行命令的默认审批策略（保持 `ask`）。
   - 严禁将 `%LOCALAPPDATA%\GeminiBridge\runtime.json`、`control.sqlite3`、`owner.sqlite3` 原文外泄。

---

## 2. Phase 0：环境预检

在分享包根目录打开 PowerShell，一次性执行以下只读预检命令：

```powershell
Write-Host "=== OS ===" -ForegroundColor Cyan
[System.Environment]::OSVersion.VersionString

Write-Host "=== PowerShell ExecutionPolicy ===" -ForegroundColor Cyan
Get-ExecutionPolicy -List

Write-Host "=== Python & tkinter ===" -ForegroundColor Cyan
$py = Get-Command python -ErrorAction SilentlyContinue
if ($py) {
    & python --version
    & python -c "import sys, tkinter; print('py_ok=', sys.version_info >= (3, 11), 'tk_ok=True')"
} else {
    Write-Warning "未找到 python（需要 Python 3.11+，推荐 3.12）"
}

Write-Host "=== Git / Node / Cloudflared ===" -ForegroundColor Cyan
foreach ($cmd in @("git", "node", "cloudflared")) {
    $found = Get-Command $cmd -ErrorAction SilentlyContinue
    if ($found) { Write-Host "${cmd}: $($found.Source)" } else { Write-Host "${cmd}: NOT FOUND" -ForegroundColor Yellow }
}

Write-Host "=== Existing GeminiBridge AppData ===" -ForegroundColor Cyan
$appData = Join-Path $env:LOCALAPPDATA "GeminiBridge"
if (Test-Path $appData) {
    Write-Host "已存在目录: $appData" -ForegroundColor Yellow
    $venvPy = Join-Path $appData "install\venv\Scripts\python.exe"
    if (Test-Path $venvPy) {
        & $venvPy -c "import gemini_bridge; print('installed_version=', gemini_bridge.__version__)"
    }
} else {
    Write-Host "未检测到旧版目录（全新安装）" -ForegroundColor Green
}
```

**验收与分支判定**：
- 需要 **Windows 10/11** 且 **Python ≥ 3.11**（`py_ok= True`）。若未安装 Python，请先引导用户安装 Python 3.12（勾选 `Add python.exe to PATH` 与默认 `tcl/tk` 组件）。
- `node` 为可选项（有则做 JS 语法校验，无则自动跳过）。
- 若已存在 `%LOCALAPPDATA%\GeminiBridge` 且 `installed_version= 0.1.2`：
  - 若这是**已安装过旧版分享包的用户要升级到新版**：直接跳至 **2.5 节（已安装旧版的原地升级路径）**，无需重装底座或重新绑定扩展 ID。
  - 若是首次应用定制补丁：直接跳至 **Phase 2**。
- 若是其他版本（如 `0.2.x`），须先询问用户备份后清理旧安装再执行 **Phase 1**。

---

## 2.5 已安装旧版（如 `mod53`）的原地升级路径

当用户本机已经运行着旧版定制包且 `installed_version= 0.1.2` 时，**严禁删除 `%LOCALAPPDATA%\GeminiBridge` 下的 `projects.json`、`control.sqlite3`、`owner.sqlite3` 或 `runtime.json`**。按以下 4 步原地升级即可保留全部授权目录、权限策略与已配对连接：

1. **迁移可选的固定域名配置（仅自备域名用户）**：
   - 检查用户旧分享包目录下是否存在 `scripts\tunnel.config.json`。若存在且用户把新版解压到了新目录，先将该文件复制到新包的 `scripts\` 下；临时隧道用户忽略此步。
2. **校验并覆盖同步新代码**：
   ```powershell
   powershell -ExecutionPolicy Bypass -File ".\sync_to_appdata.ps1"
   ```
   - 确认输出 `上游底座版本校验通过: gemini_bridge 0.1.2`、前后端语法检查通过并同步完成。
3. **重启后端进程（并按需补装唤醒自愈任务）**：
   - **若用户使用 `manage_autostart.ps1` 后台自启**（推荐再执行一次 `Install` 以更新任务指向目录并补装 `GeminiBridgeWakeCheck` 睡眠唤醒自愈任务）：
     ```powershell
     powershell -ExecutionPolicy Bypass -File ".\scripts\manage_autostart.ps1" -Action Install
     powershell -ExecutionPolicy Bypass -File ".\scripts\manage_autostart.ps1" -Action Restart
     ```
     - 若用户使用**免费临时隧道**，`-Action Restart` 后 `/mcp` 域名会变更，须提示用户在 `https://gemini.google.com/apps` 更新服务器地址并执行 `gemini-bridge.exe approve <新配对码>`；
     - 若用户使用**固定域名**且此前已执行过新版的 `Install`，后续小升级可直接用 `.\sync_to_appdata.ps1 -RestartMcp`（不断隧道平滑重启）。
   - **若用户手动前台运行 `gemini-bridge tunnel`**：提示用户关掉旧终端窗口后重新运行一次即可。
4. **`【人类操作】` 刷新扩展、刷新网页并自检验收**：
   - 引导用户在 `chrome://extensions`（或 `edge://extensions`）点击 **Gemini Bridge** 的 **刷新** 按钮（只要扩展目录仍在 `%LOCALAPPDATA%\GeminiBridge\extension-chromium`，32 位扩展 ID 不会改变，**无需**重跑 `install-host`），再在 `https://gemini.google.com` 按 `F5`。
   - 最后执行一次只读自检确认正常：
     ```powershell
     powershell -ExecutionPolicy Bypass -File ".\scripts\diagnose.ps1"
     ```

---

## 3. Phase 1：安装上游 `v0.1.2` 底座与 `cloudflared`

### 方式 1（首选，最稳妥：锁定 `v0.1.2` 源码归档 + 官方本地安装脚本）

```powershell
$ErrorActionPreference = "Stop"

# 1. 下载并解压上游 v0.1.2 源码包到临时目录
$tmpZip = Join-Path $env:TEMP "Gemini-Bridge-v0.1.2.zip"
$tmpDir = Join-Path $env:TEMP "Gemini-Bridge-v0.1.2-src"
Invoke-WebRequest -Uri "https://github.com/Sword-New-New/Gemini-Bridge/archive/refs/tags/v0.1.2.zip" -OutFile $tmpZip
if (Test-Path $tmpDir) { Remove-Item $tmpDir -Recurse -Force }
Expand-Archive -Path $tmpZip -DestinationPath $tmpDir -Force

# 2. 进入解压目录并运行官方 v0.1.2 安装脚本（自动建 venv、装依赖、注册基础 Native Host）
$srcRoot = (Get-ChildItem $tmpDir -Directory | Select-Object -First 1).FullName
Push-Location $srcRoot
try {
    powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
} finally {
    Pop-Location
}

# 3. 验收底座版本确为 0.1.2
& "$env:LOCALAPPDATA\GeminiBridge\install\venv\Scripts\python.exe" -c "import gemini_bridge; print(gemini_bridge.__version__)"
```

### 方式 2（备选：按 tag 锁定拉取官方 bootstrap）

若方式 1 的归档下载受限，可改用锁定 `v0.1.2` tag 的脚本：

```powershell
$env:GEMINI_BRIDGE_VERSION = 'v0.1.2'
irm https://raw.githubusercontent.com/Sword-New-New/Gemini-Bridge/v0.1.2/scripts/bootstrap.ps1 | iex
```

### 补充安装 `cloudflared`（若 Phase 0 显示 `cloudflared: NOT FOUND` 且 `install.ps1` 未自动安装）

```powershell
winget install --id Cloudflare.cloudflared -e
```

**Phase 1 验收标准**：
- `& "$env:LOCALAPPDATA\GeminiBridge\install\venv\Scripts\python.exe" -c "import gemini_bridge; print(gemini_bridge.__version__)"` 必须精确输出 `0.1.2`。
- `%LOCALAPPDATA%\GeminiBridge\install\bin\gemini-bridge.exe` 存在。

---

## 4. Phase 2：应用定制补丁包

回到本分享包根目录，运行同步脚本：

```powershell
powershell -ExecutionPolicy Bypass -File ".\sync_to_appdata.ps1"
```

**Phase 2 验收标准**：
- 控制台输出 `上游底座版本校验通过: gemini_bridge 0.1.2`。
- 前端 JS 校验通过（或无 `node` 时平滑提示跳过）、后端 35 个 Python 文件 `py_compile` 通过。
- 输出 `已同步扩展目录 -> ...` 与 `已同步后端文件 -> ...`，退出码为 `0`。

---

## 5. Phase 3：浏览器加载扩展与 Native Messaging ID 绑定

由于本定制包未写入固定私钥，在新电脑加载未打包扩展时浏览器会生成新的 32 位小写字母扩展 ID，**必须重新注册 Native Messaging 白名单**，否则扩展侧栏会显示「本机服务未连」。

### 步骤 3.1 `【人类操作】` 加载已解压的扩展并复制扩展 ID

请暂停并引导用户完成以下浏览器操作：
1. 在 Chrome 中打开 `chrome://extensions`（Edge 打开 `edge://extensions`）。
2. 打开右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择目录：
   `%LOCALAPPDATA%\GeminiBridge\extension-chromium`
   （可在资源管理器地址栏直接粘贴 `%LOCALAPPDATA%\GeminiBridge\extension-chromium` 回车定位）。
4. 在新出现的 **Gemini Bridge** 扩展卡片上，复制 **32 位小写字母 ID**（形如 `abcdefghijklmnopqrstuvwxyzabcdef`）并发回给 AI。

### 步骤 3.2 注册 Native Messaging Host 白名单

拿到用户提供的 `<新扩展ID>` 后，执行：

```powershell
& "$env:LOCALAPPDATA\GeminiBridge\install\bin\gemini-bridge.exe" install-host --chrome-id <新扩展ID>
```

> 若用户同时在 Chrome 和 Edge 加载了扩展，可一次注册多个 ID：
> `& "$env:LOCALAPPDATA\GeminiBridge\install\bin\gemini-bridge.exe" install-host --chrome-id <Chrome_ID> --chrome-id <Edge_ID>`

### 步骤 3.3 `【人类操作】` 刷新扩展与页面

引导用户：
1. 回到 `chrome://extensions` 点击 **Gemini Bridge** 卡片上的 **刷新** 图标。
2. 打开或刷新 `https://gemini.google.com`（按 `F5`），确认页面顶部出现 Gemini Bridge 控制栏，且扩展侧栏能正常连通本机服务。

---

## 6. Phase 4：注册首个安全工作目录与启动隧道

### 步骤 4.1 注册首个工作目录

请先询问用户希望授权给 AI 的具体工作目录路径（例如 `D:\Projects\my-notes`，**禁止**根目录、桌面或整个用户目录），确认后执行：

```powershell
& "$env:LOCALAPPDATA\GeminiBridge\install\bin\gemini-bridge.exe" add "<用户指定的具体工作目录>"
```

### 步骤 4.2 启动免费临时隧道（默认零配置，推荐首次验证使用）

- **方式 A（前台终端启动，直观看到 `/mcp` 地址）**：
  ```powershell
  & "$env:LOCALAPPDATA\GeminiBridge\install\bin\gemini-bridge.exe" tunnel
  ```
- **方式 B（注册 Windows 登录静默自启，就绪后自动复制 `/mcp` 地址到剪贴板并弹通知）**：
  ```powershell
  powershell -ExecutionPolicy Bypass -File ".\scripts\manage_autostart.ps1" -Action Install
  powershell -ExecutionPolicy Bypass -File ".\scripts\manage_autostart.ps1" -Action Restart
  ```

> **进阶（可选固定域名）**：如果用户拥有自备域名与 Cloudflare Named Tunnel，可参考 `scripts/tunnel.config.example.json`，在 `scripts/` 下新建 `tunnel.config.json` 填入自己的隧道名与域名；不创建该文件时默认走免费的 `gemini-bridge tunnel`。

**Phase 4 验收标准**：
- 输出有效的 `https://<随机子域>.trycloudflare.com/mcp`（或自定义固定域名 `/mcp`）地址，且 `%LOCALAPPDATA%\GeminiBridge\runtime.json` 已生成。

---

## 7. Phase 5：Gemini 网页端配对与全链路验收

### 步骤 5.1 `【人类操作】` 在 Gemini 网页端添加自定义 MCP 连接

引导用户：
1. 打开 `https://gemini.google.com/apps`。
2. 点击添加自定义连接 / MCP Server：
   - **名称**：`Gemini Bridge`
   - **服务器地址**：粘贴上一步拿到的 `https://.../mcp` 地址。
3. 页面弹出 **One-time request code（一次性配对码）** 时，将该配对码发回给 AI（或由用户在本机终端执行下面命令）。

### 步骤 5.2 本机批准配对

```powershell
& "$env:LOCALAPPDATA\GeminiBridge\install\bin\gemini-bridge.exe" approve <配对码>
```

批准后，引导用户回到浏览器点击 **Continue** 完成连接。

### 步骤 5.3 一键只读自检验收

```powershell
powershell -ExecutionPolicy Bypass -File ".\scripts\diagnose.ps1"
```

**最终验收标准**：
1. 第 1 节显示 `gemini-bridge` 进程运行中，且有有效 `/mcp` 地址。
2. 第 2 节显示 `127.0.0.1:<端口> 监听正常`。
3. 第 3 节 `[Connections]` 至少列出 1 个已配对连接，且已授权项目数 ≥ 1。
4. 回到 `https://gemini.google.com` 新开对话，确认输入框自动挂载 `@Gemini Bridge`，发送测试消息「调用 `file_access_scope` 看看当前项目」能正常返回本机项目信息。

### 步骤 5.4（强烈推荐）导入配套技能与项目规范

- 将 `templates/SKILL_GEMINI_BRIDGE_ASSISTANT.md` 中的技能说明复制到 Gemini 网页端「技能 / Gems」中创建 `gemini-bridge-assistant`，让 AI 主动、规范地使用本机工具。
- 在每个工作目录根目录放置一份按 `templates/AGENTS_EXAMPLE.md` 修改的 `AGENTS.md`，AI 会在新对话自动读取并遵守其中的约定。

---

## 8. 常见报错自愈决策表

| 报错 / 异常现象 | 根因判断 | 自愈与处理方案 |
| --- | --- | --- |
| `无法加载文件 ... 因为在此系统上禁止运行脚本` | PowerShell `ExecutionPolicy` 限制 | 所有脚本调用务必附带 `-ExecutionPolicy Bypass`（如 `powershell -ExecutionPolicy Bypass -File ".\sync_to_appdata.ps1"`） |
| `Invoke-WebRequest` 下载 GitHub `v0.1.2.zip` 超时或连接重置 | 网络直连 GitHub 不畅 | 先让用户在当前终端配置代理环境变量（`$env:HTTPS_PROXY = "http://127.0.0.1:<端口>"`）后重试，或由用户浏览器下载 `v0.1.2.zip` 到 `%TEMP%` 后跳过下载步骤直接解压 |
| `sync_to_appdata.ps1` 报错：检测到上游版本不是 `0.1.2`（如 `0.2.x`） | 误装了上游 `main` 分支新版 | 不要强行跳过校验！先停止 `gemini-bridge` 进程，备份后移走 `%LOCALAPPDATA%\GeminiBridge\install`，再严格按 Phase 1 方式 1 重装 `v0.1.2` |
| 扩展侧栏显示「本机服务未连」或 `Native host has exited` | 90% 为新电脑未用新扩展 ID 重新注册 Native Host | 复制 `chrome://extensions` 中 32 位 ID，重新执行 `gemini-bridge.exe install-host --chrome-id <ID>`，然后刷新扩展并 `F5` 刷新 Gemini |
| `run_command` 报 `WinError 5`（拒绝访问） | Windows Store 版 `pwsh.exe` AppExecLink 权限异常 | 本定制包 `windows_shell.py` 已内置自动回退到系统 `powershell.exe`；确认已运行 `sync_to_appdata.ps1` 并重启了 `gemini-bridge` 进程 |
| 启动服务报端口占用（`Address already in use` / `10048`） | 已有旧 `gemini-bridge` 进程或其他程序占用端口 | 执行 `scripts\manage_autostart.ps1 -Action Restart` 清理旧进程；若固定隧道端口 `8765` 被其他软件占用，在 `scripts/tunnel.config.json` 中改 `port`（或在临时隧道用 `gemini-bridge tunnel --port <新端口>`） |
| 免费临时隧道报 `429 Too Many Requests` 或反复断连 | Cloudflare Quick Tunnel 匿名限流 | 等待 1~3 分钟后重试；高频长期使用建议参考 `scripts/tunnel.config.example.json` 配置免费 Cloudflare Named Tunnel |
| 网页提示 `Connection lacks permission for this project action` | 新配对连接尚未授予该项目权限 | 本定制包已支持首次调用自动继承已有连接权限；若为首个连接，打开扩展侧栏「权限」页勾选对应项目的读/写权限并保存 |
| 工具列表中出现 `antigravity` 相关工具但调用报 `FileNotFoundError` | 本机未安装 Antigravity（可选功能） | 正常降级表现，不影响其他任何文件、Git 与命令功能，忽略即可 |
