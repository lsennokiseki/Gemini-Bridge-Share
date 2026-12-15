# 新增 Google 账号接入 MCP 标准流程

当切换或新增 Google 账号需要复用本机 `Gemini Bridge` 时，按以下步骤操作：

1. **获取当前有效 `/mcp` 地址**：
   - 查看 `%LOCALAPPDATA%\GeminiBridge\runtime.json` 中的 `origin` 与 `mcpPath`，拼出 `https://<origin>/mcp`。
2. **在新账号网页端添加连接并配对**：
   - 在新账号下打开 `https://gemini.google.com/apps`，添加自定义连接，名称填 `Gemini Bridge`，服务器地址填上述 `/mcp` 地址；
   - 网页弹出 `One-time request code` 后，在本机执行：
     ```powershell
     & "$env:LOCALAPPDATA\GeminiBridge\install\bin\gemini-bridge.exe" approve <配对码>
     ```
   - 回到浏览器点击 **Continue** 完成连接。
3. **验证项目权限同步到新连接**：
   - 本定制版 `permission_engine.py` 已支持**首次工具调用时自动继承已有主连接的项目权限**，无需手工修改 `%LOCALAPPDATA%\GeminiBridge\control.sqlite3`；
   - 若新账号首次调用仍提示 `Connection lacks permission for this project action.`，可打开浏览器右侧 **Gemini Bridge 侧栏 → 权限**（点开 `> 更多设置` 切换到新连接），勾选对应项目的读/写权限并保存，无需重启服务即可生效。
4. **在新账号网页端添加通用技能 `gemini-bridge-assistant`**：
   - 名称：`gemini-bridge-assistant`
   - 说明：作为连接用户本机电脑的个人工作助手，通过 Gemini Bridge 工具管理本机项目、代码与文档。只要当前对话挂载了 Gemini Bridge 工具，在新对话开始、用户切换话题，或用户提出学习目标、备考计划、记笔记、整理文档、分析资料、编写或修改代码、查看或操作本地文件等需求时触发。
   - 回到 `gemini.google.com` 按 `F5` 刷新即可使用。
