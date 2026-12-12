# web-ai-relay Roadmap

`web-ai-relay` 在 v1 阶段聚焦 **macOS + Web Gemini** 的高可靠、安全受控闭环，同时在目录结构、配置参数与 CLI 门禁上预留了跨平台与多 Provider 扩展接口。

---

## Phase 1（v1 · 已完成）：macOS + Web Gemini

- [x] `bin/web-ai-relay` POSIX 安全门禁、端口属主强校验、危险参数拦截与可配置 `WEB_AI_RELAY_*` 变量
- [x] `providers/gemini/gemini-media.mjs` 官方图片/文档/视频两步取件、60s 闲置预热、超时三态核验、裸 `/app` 侧边栏自动找回、脏状态隔离与恢复
- [x] `diagnostics/gemini-dom-probe.mjs` 只读 DOM 健康探针
- [x] `patches/ai-browser-bridge-0.10.0/` + `scripts/apply-patches.mjs` 幂等补丁管理
- [x] `skills/gemini-web-relay/SKILL.md.tmpl` + `scripts/install.mjs` 模板化多 Agent Skill 安装器
- [x] 100% 离线测试套件（wrapper gate / mock-CDP / sidebar recovery / installer）与 `lint:pii`

---

## Phase 2（规划中）：Windows 原生适配

目标：在不依赖 WSL 的前提下，让 Windows 用户获得与 macOS 一致的安全门禁与媒体下载体验。

- **平台抽象层（`platform/macos.mjs` & `platform/windows.mjs`）**
  - **进程与端口属主校验**：用 PowerShell / `Get-NetTCPConnection` + `Get-CimInstance Win32_Process` 校验 `127.0.0.1:<port>` 对应的 `chrome.exe` 命令行是否精确匹配隔离 `--user-data-dir`，替代 macOS `lsof` + `ps`。
  - **隔离浏览器启动器**：提供 `bin/web-ai-relay.ps1` / `bin/web-ai-relay.cmd`（或统一 Node CLI 入口），后台静默拉起隔离 Chrome/Edge。
  - **图片缩放与文件校验替代**：
    - 替代 macOS `/usr/bin/sips`：优先内置轻量跨平台解码/压缩方案（或检测系统工具）生成 `≤4 MB` 展示副本并校验真实分辨率。
    - 替代 macOS `/usr/bin/unzip` 与 PDFKit `osascript`：改用纯 Node ZIP/OOXML 校验与轻量 PDF 结构/流校验。
  - **文件权限与锁**：适配 Windows ACL 与命名管道/锁文件语义。
- **安装器扩展**
  - `scripts/install.mjs` 支持 Windows `%LOCALAPPDATA%\web-ai-relay`、用户 PATH 注入与跨平台 Skill 链接/复制回退策略。

---

## Phase 3（规划中）：多 Web Provider 扩展（ChatGPT / Claude）

目标：复用统一门禁、统一三态超时核验与官方媒体取件框架，按需开启更多已登录网页 AI。

- **Provider 插件接口（`providers/<id>/`）**
  - 在 `bin/web-ai-relay` 的 `ENABLED_PROVIDERS` 中按验收进度逐步开放 `chatgpt`、`claude`。
  - 抽象通用 `BrowserDownloadWindow`、`FrameTracker`、`StagingArchive` 与 `TimeoutCheckStateMachine` 至 `core/`，各 Provider 仅维护站点选择器、模型/思考档位映射与官方下载控件策略。
- **ChatGPT 网页 Provider（`providers/chatgpt/`）**
  - 支持官方生成图片与 Code Interpreter 文件安全下载、模型与推理档位核验、只读 DOM 探针与对应 `skills/chatgpt-web-relay/SKILL.md.tmpl`。
- **Claude 网页 Provider（`providers/claude/`）**
  - 支持 Artifact / 文件导出下载、Extended Thinking / Effort 档位确认、只读 DOM 探针与对应 `skills/claude-web-relay/SKILL.md.tmpl`。
- **持续上游对齐**
  - 定期跟踪 `YosefHayim/ai-browser-bridge` 新版本，将通用修复上游化，保持本地补丁集最小化。
