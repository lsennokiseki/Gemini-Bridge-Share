# Gemini 网页改版标准适配流程（固定 SOP）

当 Google Gemini 网页端改版导致 `@` 挂载、输入区定位、模型锁定或网页确认卡识别异常时，后续会话严格按以下四步推进，**无需用户手动开 F12 找 HTML**：

## 1. 第一步：引导用户一键采集结构快照
让用户在 Chrome 右侧打开 **Gemini Bridge 侧栏**（点击浏览器右上角扩展图标即可展开，不依赖网页内嵌栏是否正常）：
- 在侧栏 **「改版排查」** 一行点击 **「采集界面结构（3秒后）」**；
- 若异常涉及浮动菜单（如 `@` 菜单、`+` 上传菜单、模型切换下拉），提示用户在 **3 秒倒计时内** 在左侧 Gemini 网页点开那个菜单。

侧栏会通知当前 Gemini 标签页采集脱敏页面骨架（`schemaVersion: 1`，不含聊天正文；即使页内控制台未成功挂载也能直接采集），通过 `native_host.py`（`dom.snapshot`）写入：
- `%LOCALAPPDATA%\GeminiBridge\logs\dom_snapshot.json`（若本机服务未连则自动回退到剪贴板）。

## 2. 第二步：读取快照定位受影响模块
直接读取 `%LOCALAPPDATA%\GeminiBridge\logs\dom_snapshot.json`，按问题现象对照下方模块职责定位修复点：

| 现象 | 核心排查快照字段 | 对应源码模块 |
| --- | --- | --- |
| `@` 菜单抓错项、未打出 `@`、无法激活连接 | `overlayContainer`、`menus`、`menuItems`、`composer.editors` | `extension-chromium\overlay\connector.js`、`bridge_overlay.js` |
| 控制栏遮挡输入区、找不到输入框、发送按钮没接管 | `composer`、`bottomControls` | `extension-chromium\overlay\dom_helpers.js`、`layout_shuttle.js` |
| 自动锁定模型 / 思考深度失效 | `bottomControls`、`menus`、`menuItems` | `extension-chromium\overlay\model_lock.js` |
| 网页自带 MCP 确认卡未识别或未自动放行 | `consentCards`、`meta.consentDiag`、`webTraceTail` | `extension-chromium\consent_detector.js`、`overlay\web_consent.js`、`overlay\ui_panels.js` |
| 用量百分比读取失败 | 后台 `/usage` 文本匹配 | `extension-chromium\background.js`、`overlay\usage_quota.js` |

## 3. 第三步：修改源码并递增版本号
1. 仅修改本项目源码目录（`extension-chromium\`），不要直接手改 `AppData\Local\GeminiBridge` 下的运行副本。
2. 修改 `extension-chromium\manifest.json` 中的 `version`（如 `0.1.2.44`）与 `version_name`（如 `0.1.2-mod44`）。
3. 若改动涉及 `native_host.py` 等后端文件，同步检查并保持 `MAX_REQUEST` / `fields` 白名单一致。

## 4. 第四步：校验、同步与生效提示
1. 在项目根目录执行 Node 单元测试（如有逻辑改动）并运行同步脚本：
   ```powershell
   powershell -ExecutionPolicy Bypass -File "<项目目录>\sync_to_appdata.ps1"
   ```
2. 向用户确认：
   - 修改了扩展前端：提醒用户在 `chrome://extensions` 点击 **刷新**，并在 `gemini.google.com` 按 **`F5`**；
   - 若修改了 `native_host.py`：Chrome 下次发起原生消息（或刷新扩展后）会自动拉起新进程，无需重启隧道服务（若改了 `service.py` 等后台文件则需重启 `gemini-bridge tunnel`）。
