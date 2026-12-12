# web-ai-relay

> **让本地 AI 助手（Orca / Claude Code / Codex / Antigravity / CodeBuddy 等）通过标准化 Skill，安全调用本机已登录的网页版 AI（v1：macOS + 网页 Gemini）**  
> *A security-hardened Web AI relay toolkit and templated Agent Skill suite built on top of [YosefHayim/ai-browser-bridge](https://github.com/YosefHayim/ai-browser-bridge) (MIT). v1 ships macOS + Web Gemini with official media downloads (image/docx/video), 60s idle warmup, 3-state timeout & sidebar auto-recovery, a read-only DOM health probe, and one-command Agent Skill installation — structured to expand to Windows and additional providers (ChatGPT, Claude, etc.).*

`web-ai-relay` 将你本机已手动登录的独立隔离 Chrome 网页 AI 会话，封装为安全受控的本地 CLI 与标准化 Agent Skill，供 **Orca / Claude Code / Codex / Antigravity / CodeBuddy** 等本地 Agent 按用户明确指令转问，并忠实传回网页回复与官方生成附件（图片 / Word 文档 / 视频）。

---

## English Overview

- **Built on [`YosefHayim/ai-browser-bridge`](https://github.com/YosefHayim/ai-browser-bridge) (MIT)**: Depends on upstream `ai-browser-bridge@0.10.0` without vendoring its bundled `dist/`, layering 4 small auditable patches (`patches/ai-browser-bridge-0.10.0/`) plus standalone media/reliability tooling and Agent Skill templates.
- **v1 Scope (macOS + Web Gemini)**:
  - Isolated loopback Chrome (`127.0.0.1:9333`) with strict port-owner verification (`lsof` + `ps`) and manual sign-in only;
  - Two-step official download pipeline for images (original + `≤4 MB` display copy), documents (Word `.docx` Export menu + PDF/Office/text formats), and videos (`.mp4`/`.mov`/`.webm` with OOPIF frame-lineage gating);
  - 60s idle silent warmup, 3-state timeout check (`REPLIED` / `STILL_GENERATING` / `PROMPT_MISSING`), read-only re-checking to avoid rate limits, and automatic left-sidebar recovery when `--new` reloads back to bare `/app`;
  - Zero-click read-only DOM health probe (`web-ai-relay probe`) and templated `SKILL.md` installer for major coding/chat agents.
- **Upstream Friendly**: Any of our patches, selectors, or reliability ideas are MIT-licensed and warmly welcomed if useful upstream!

---

## 核心特性（v1 · macOS + Web Gemini）

- **严格安全门禁（`bin/web-ai-relay`）**
  - 独立 Chrome Profile（`$WEB_AI_RELAY_HOME/home/.ai-browser-bridge/chrome-profile`）与仅回环 CDP（`127.0.0.1:<port>`，默认 `9333`）。
  - 每次连接前强校验端口属主（`lsof` + `ps` 验证 `Google Chrome` 与 `--user-data-dir` 一致），拒绝误连外部浏览器进程。
  - 硬拦截危险/未验收参数：`--image`、`--cdp-url`、`--debug-port`、`--allow-secret-file`、`--detach`、`--webhook`、`--on-done` 及 `--kind audio`。
  - v1 默认启用 `--provider gemini`，源码内置可扩展的 `ENABLED_PROVIDERS` 列表，方便后续平滑扩展 ChatGPT / Claude。
- **高可靠 Gemini 媒体与状态引擎（`providers/gemini/gemini-media.mjs`）**
  - **官方两步下载管线**：支持 `image`（原图 + `sips` `≤4 MB` 展示副本）、`file`（Word `.docx` 卡片 `Export → Download` 与瞬时弹窗门控，以及 PDF/XLSX/PPTX/ZIP/CSV/TXT/MD/JSON）、`video`（`.mp4`/`.mov`/`.webm` 与 OOPIF `parentFrameId` 谱系追踪），落盘 `0600` 权限与 SHA-256 校验。
  - **60 秒闲置保活预热（`--reload-if-idle 60`）**：超时自动静默刷新，检测到草稿或正在生成时自动跳过。
  - **超时三态判别 + 侧边栏自动找回**：超时后只读/单次刷新判别 `REPLIED` / `STILL_GENERATING` / `PROMPT_MISSING`；`--new` 刷新若落回空白 `/app`，自动展开折叠侧边栏并按 `expectedPrompt` 找回真实新会话，防丢单、防重复发问、防高频硬刷风控。
  - **故障隔离与恢复**：外源下载自动隔离留证，异常退出留存 `media-dirty.json` 并在下次取件前强制 `media reset` 恢复默认下载行为。
- **只读 DOM 健康探针（`diagnostics/gemini-dom-probe.mjs`）**
  - 零点击、零跳转、零抢焦点，一键巡检输入框、模型按钮、侧边栏与下载控件选择器健康度。
- **轻量上游补丁管理（`patches/ai-browser-bridge-0.10.0/` + `scripts/apply-patches.mjs`）**
  - 通过 `package.json` 依赖官方 `ai-browser-bridge@0.10.0`，不打包上游完整 `dist/`，以可审计、幂等的本地补丁叠加中英文选择器、模型/思维度确认与静默会话读取。
- **模板化 Agent Skill 与一键安装器（`skills/gemini-web-relay/SKILL.md.tmpl` + `scripts/install.mjs`）**
  - 自动渲染 `{{BRIDGE_BIN}}`、`{{OUTPUT_DIR}}`、`{{CDP_PORT}}`，支持一键链接到 `agents`（Orca）、`claude`（Claude Code）、`antigravity`、`codebuddy`、`codex` 目录，绝不触碰已有 Chrome 登录态。

---

## 目录架构

```text
web-ai-relay/
├── bin/
│   └── web-ai-relay                      # macOS POSIX 安全门禁与统一 CLI 入口
├── providers/
│   └── gemini/
│       └── gemini-media.mjs              # Gemini 官方媒体取件、60s 预热、三态核验、侧边栏找回
├── diagnostics/
│   └── gemini-dom-probe.mjs              # 只读 DOM 健康度探针（零点击、零抢焦点）
├── patches/
│   └── ai-browser-bridge-0.10.0/         # 针对 ai-browser-bridge@0.10.0 的可审计本地补丁
├── skills/
│   └── gemini-web-relay/
│       └── SKILL.md.tmpl                 # 模板化 Agent Skill（铁律完整保留）
├── scripts/
│   ├── apply-patches.mjs                 # 幂等补丁应用脚本（支持 --dry-run）
│   ├── install.mjs                       # macOS 安装与 Skill 渲染脚本
│   └── lint-pii.mjs                      # 零 PII / 零硬编码路径扫描器
├── tests/                                # 100% 离线单元测试（零真实 Chrome 依赖）
└── docs/
    ├── MACOS-QUICKSTART.md               # macOS 详细安装、手动登录与排障指南
    └── ROADMAP.md                        # Phase 2 Windows 适配 & Phase 3 多 Provider 规划
```

---

## 3 分钟快速上手（macOS）

### 前置条件
- macOS + Google Chrome
- Node.js `>= 24.0.0`

### 1. 克隆并安装（自动安装上游依赖、应用补丁并渲染 Skill）

```sh
git clone https://github.com/yangjiyu115/web-ai-relay.git
cd web-ai-relay

# 预览安装计划（不写盘）
node scripts/install.mjs --dry-run --skills agents,claude,antigravity,codex

# 正式安装到 ~/.local/web-ai-relay 与 ~/.local/bin/web-ai-relay
node scripts/install.mjs --skills agents,claude,antigravity,codex
```

> 支持自定义 `--home`、`--bin-dir`、`--port`（默认 `9333`）、`--output-dir`（默认 `~/WebAIRelayOutputs`）以及 `--skills agents,claude,antigravity,codebuddy,codex`。

### 2. 手动启动隔离 Chrome 并亲自登录 Gemini

```sh
~/.local/bin/web-ai-relay pilot-open
```

在弹出的独立 Chrome 窗口中手动登录你的 Google / Gemini 账号。**`web-ai-relay` 绝不自动填密码、绝不绕过 2FA/CAPTCHA、绝不读取你的日常 Chrome Profile。**

### 3. 自检与首轮测试

```sh
~/.local/bin/web-ai-relay status
~/.local/bin/web-ai-relay probe
~/.local/bin/web-ai-relay media check --reload-if-idle 60 --json
~/.local/bin/web-ai-relay ask --provider gemini --new --model neon --reasoning high --timeout 45000 --json --prompt '用三句话总结什么是 CDP 协议'
```

更多详细步骤、环境变量与排障方法请查看 [docs/MACOS-QUICKSTART.md](docs/MACOS-QUICKSTART.md)。

---

## 本地离线测试与隐私合规校验

仓库自带 100% 离线测试套件（无需启动真实 Chrome，不触碰宿主机服务）：

```sh
npm test
npm run lint:pii
```

---

## 安全与合规边界

1. **仅供本人已手动登录的网页会话使用**：无自动登录、无凭证抓取、无反爬/CAPTCHA 绕过。
2. **绝不触碰日常浏览器**：独立 `--user-data-dir` 与回环端口属主强校验，默认不抢窗口焦点。
3. **非涉密文件与防注入**：Skill 强制要求仅在当前消息明确附带/点名非涉密文件时使用 `--file`，并将网页返回严格视为不可信外部文本。
4. **最小权限落盘**：状态目录 `0700`，锁文件与归档产物 `0600`。

---

## 免责声明 / Disclaimer

1. **无官方关联 / No Affiliation**：本项目为独立开源工具，与 Google（Gemini）、OpenAI、Anthropic 等任何 AI 平台均无官方关联、合作或背书。
2. **仅限本人合规使用 / Personal & Compliant Use Only**：本工具仅用于连接**使用者本人合法持有并手动登录**的本地浏览器会话，**绝不提供账号、绝不自动登录、绝不绕过 2FA / CAPTCHA 或任何风控机制**。请使用者自行遵守目标网站的服务条款（Terms of Service）与使用频率限制，切勿用于高频刷接口、批量爬取或任何违规用途。
3. **按现状提供 / Provided "AS IS"**：本项目基于 **MIT 协议**按「现状」免费开源，不附带任何明示或默示担保；因上游网页改版失效、违规使用或触发平台风控所产生的任何风险与后果均由使用者自行承担。

---

## 致谢与开源协议 / Acknowledgments & License

- **衷心致谢原作者**：非常感谢 [**YosefHayim/ai-browser-bridge**](https://github.com/YosefHayim/ai-browser-bridge) 的作者与所有贡献者！没有上游简洁、可靠的浏览器桥接内核，就不会有本衍生增强套件。本项目不打包上游源码，而是以依赖 + 可审计轻补丁的方式在其之上扩展媒体下载、稳定性与 Agent Skill 体系。**如果上游作者觉得本项目的中文选择器、模型/思维度确认、侧边栏自动找回或媒体下载思路有帮助，非常欢迎直接借鉴或合入上游！**
- **开源协议**：本项目基于 **MIT License** 开源，详见 [LICENSE](LICENSE)；完整第三方开源声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## 演进路线

查看 [docs/ROADMAP.md](docs/ROADMAP.md) 了解 Phase 2（Windows 原生适配）与 Phase 3（ChatGPT / Claude 网页 Provider 扩展）计划。
