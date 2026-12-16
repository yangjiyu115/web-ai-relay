# macOS 快速上手与排障指南

本指南帮助你在 macOS 上安装和使用 `web-ai-relay` v0.1.4（Web Gemini）。

---

## 1. 环境准备

- **操作系统**：macOS（内置 `/usr/bin/sips`、`/usr/bin/unzip`、`/usr/bin/osascript`、`/usr/sbin/lsof`、`/bin/ps`）
- **浏览器**：已安装 Google Chrome（`/Applications/Google Chrome.app`）
- **Node.js**：`>= 24.0.0`（与上游 `ai-browser-bridge@0.10.0` 一致）

检查 Node 版本：

```sh
node -v
```

---

## 2. 安装 `web-ai-relay` 与 Agent Skill

### 2.1 预览安装（Dry Run）

```sh
node scripts/install.mjs --dry-run --skills agents,claude,antigravity,codex
```

### 2.2 执行安装

```sh
node scripts/install.mjs \
  --home "$HOME/.local/web-ai-relay" \
  --bin-dir "$HOME/.local/bin" \
  --port 9333 \
  --output-dir "$HOME/WebAIRelayOutputs" \
  --skills agents,claude,antigravity,codex
```

安装器会依次完成：
1. 创建私有运行时目录（`0700`）并拷贝 CLI、Gemini 媒体与恢复模块、只读诊断探针。
2. 在 `--home` 目录内安装 `ai-browser-bridge@0.10.0` 与 `playwright-core`，并幂等应用 `patches/ai-browser-bridge-0.10.0/` 下的本地补丁。
3. 在 `--bin-dir/web-ai-relay` 写入可执行入口（支持通过 `WEB_AI_RELAY_*` 环境变量覆盖默认值）。
4. 将 `skills/gemini-web-relay/SKILL.md.tmpl` 渲染为最终 `SKILL.md` 并链接到所选 Agent 的 skills 目录：
   - `agents` → `~/.agents/skills/gemini-web-relay`（Orca 等兼容目录）
   - `claude` → `~/.claude/skills/gemini-web-relay`（Claude Code）
   - `antigravity` → `~/.gemini/config/skills/gemini-web-relay`（Antigravity）
   - `codebuddy` → `~/.codebuddy/skills/gemini-web-relay`（CodeBuddy）
   - `codex` → `~/.codex/skills/gemini-web-relay`（Codex）
5. **绝不删除或修改已有的 `chrome-profile`**，重复运行安装器即可安全升级代码与 Skill。

> 如需在离线环境测试安装器，可附加 `--no-npm` 跳过 npm 下载与补丁步骤。

升级到 v0.1.4 时，先等正在运行的请求和取件结束，再执行安装。安装后需要重启桥接 `hold` 进程以加载新版 Gemini 恢复逻辑。停止该运行时的 `hold` 后，下次 `ask` 会启动新版。保留原隔离 Chrome 窗口、登录态和状态目录。

---

## 3. 手动启动隔离 Chrome 并登录 Gemini

```sh
~/.local/bin/web-ai-relay pilot-open
```

1. 首次运行会启动一个独立的 Chrome 窗口，仅监听 `127.0.0.1:9333`（或你自定义的 `--port`）并使用独立的 `chrome-profile`。
2. 请在该窗口内**亲自完成 Google / Gemini 登录与任何安全校验**，确认能正常打开 `https://gemini.google.com/app` 并看到输入框。
3. 建议保持该隔离窗口内仅打开 **1 个** `gemini.google.com/app` 标签页（最小化或留在后台均可，无需置顶）。

---

## 4. 验证与常用命令

```sh
# 1) 检查连接与运行态
~/.local/bin/web-ai-relay status
~/.local/bin/web-ai-relay doctor

# 2) 只读 DOM 健康探针（零点击、零跳转）
~/.local/bin/web-ai-relay probe

# 3) 60 秒闲置保活预热
~/.local/bin/web-ai-relay media check --reload-if-idle 60 --json

# 4) 新开对话提问（指定模型与思维度）
~/.local/bin/web-ai-relay ask --provider gemini --new --model neon --reasoning high --timeout 60000 --json --prompt '你好，请用一句话自我介绍'

# 5) 在当前对话续聊
~/.local/bin/web-ai-relay ask --provider gemini --timeout 45000 --json --prompt '再给一个简短示例'

# 6) 官方下载上一条回复生成的图片 / 文档 / 视频
~/.local/bin/web-ai-relay media fetch --kind image --json
~/.local/bin/web-ai-relay media fetch --kind file --json
~/.local/bin/web-ai-relay media fetch --kind video --json

# 7) 停止隔离 Chrome 进程
~/.local/bin/web-ai-relay chrome stop
```

`media fetch --kind image` 优先使用图片卡片上的下载按钮。新版卡片使用 `More options → Download` 取原图。

---

## 5. 环境变量说明

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `WEB_AI_RELAY_HOME` | `$HOME/.local/web-ai-relay` | 隔离运行时、Profile 与状态锁根目录 |
| `WEB_AI_RELAY_PORT` | `9333` | 仅回环 CDP 调试端口（`127.0.0.1:<port>`） |
| `WEB_AI_RELAY_OUT_DIR` | `$HOME/WebAIRelayOutputs` | 下载产物归档根目录（按 `YYYY-MM` 分月） |
| `WEB_AI_RELAY_NODE` | 自动探测 | 显式指定 Node 24+ 可执行文件路径 |

---

## 6. 常见问题排查

### Q1：`CDP_UNAVAILABLE` 或提示运行 `pilot-open`
- 说明隔离 Chrome 未启动。执行 `web-ai-relay pilot-open`，等待页面加载完成并确认已登录。

### Q2：`CDP_OWNER_INVALID` 或 `port 9333 belongs to another process`
- 端口 `9333` 已被其他非本工具隔离 Profile 的进程占用。请关闭冲突进程，或在安装/运行时改用其他端口（如 `--port 9334` / `WEB_AI_RELAY_PORT=9334`）。

### Q3：`TAB_COUNT_INVALID`
- 隔离 Chrome 中同时打开了 0 个或多个 `gemini.google.com/app` 标签页。保留恰好 **1 个** Gemini 标签页即可。

### Q4：`DIRTY_STATE_REQUIRES_RESET`
- 上一次媒体下载在恢复浏览器默认下载行为前异常中断（如被强杀）。确认无其他下载任务在运行后执行一次恢复命令：
  ```sh
  ~/.local/bin/web-ai-relay media reset --json
  ```
- 同一命令也会清理当前端点已占用补发名额且确定未触发发送的记录。可能已发送、已确认发送或已有会话证据的记录继续用于核验。

### Q5：网页改版导致找不到输入框/下载按钮
- 运行只读探针查看实际 DOM 命中情况：
  ```sh
  ~/.local/bin/web-ai-relay probe
  ```
- 根据探针 JSON 中的 `selectors`、`modelButtons`、`lastModelVisibleControls` 字段即可快速定位需要更新的选择器。

### Q6：提问超时或疑似一直转圈

先执行 `web-ai-relay media check --json`。`REPLIED` 可取本轮回复，`STILL_GENERATING` 可只读复查。收到 `RELAY_SUBMISSION_UNVERIFIED` 时保留现场，只读核验。收到 `RELAY_UPLOAD_INCOMPLETE` 或 `RELAY_DRAFT_PRESENT` 时保留输入框内的文字与附件。

每份附件最多等待 30 秒就绪。补发在发送前失败时，若确认会话未变且输入框没有残留，补发名额可以恢复。

`RELOAD_REQUIRED` 且无草稿时才加 `--reload` 复查。只有 `safeToResend: true` 才用原命令补发一次。只有明确建议 `submit_existing_draft` 才用同一个名额提交完整草稿。

桥接在 `state/gemini-attempts.json` 保存核验所需的完整问句和会话基线，文件权限为 `0600`。同一隔离端点内，同一标准化问句在 30 分钟内按同一次尝试保护。重复发送被拦截时，`ask` 以退出码 `4` 返回 `RELAY_*` 诊断。并发核验时，用 `--expected-prompt` 指定完整问句。
