# 融合设计与竞品对照（2026-10）

## 一、开源格局

| 项目 | 定位 | 规模 / 状态 |
|---|---|---|
| Gas Town | 多 Agent 编排（Mayor 指挥 + 工人），queue 投递、escalate、合并队列 Refinery | 18.4k⭐，活跃 |
| Agent Orchestrator (AO) | 看板式编排，"Needs you" 列，状态读时推导 | 13.3k⭐ |
| Emdash | 多 CLI 并行工作台，声明式 agent manifest | 6k⭐ |
| claude-squad | tmux 管多个 CLI 会话，pause 时删 worktree 留分支 | 活跃 |
| agentapi | 用伪终端把交互式 CLI 包成 HTTP API | 已归档 |
| vibe-kanban | 看板 + Agent 执行 | 已关停 |
| Omnigent / Polly | 强制跨厂商互审 | 小众 |
| ReevesAgents / Ruflo / Raven / Synara | 各类编排框架 | 小众 |

## 二、我们好在哪（要继续进化）

1. **人类会话是一等节点**：手动开的 Cursor/Codex/Claude/Kimi… 会话自动入驻，能被编进编队、被派活、被驱动（方案一）——竞品基本只管自己拉起的进程。
2. **层级 + 平级混合**：控制层是树（谁能指挥谁），通信层是网（谁都能 @、读知识库）。Gas Town/AO 只有层级，claude-squad 只有并列。
3. **十种客户端适配，含国内生态**：ZCode、WorkBuddy、Trae、Kimi、Qoder——竞品没人做。
4. **验收 → 简报 → 知识库闭环**：职位档案让继任者继承记忆。
5. **便宜模型成本网关 + 官方 DSH 一等支持**：DeepSeek 委派 + 网关按工位记账，DSH headless 工位可直接被编队派生，能把"指挥官用贵模型、执行者用便宜模型"做成默认姿势。

## 三、差在哪

1. 没有 git worktree 隔离：多个可写工位共用工作区时会互相踩（claude-squad / Emdash 都有）。
2. 没有合并队列（Gas Town Refinery）。
3. 没有强制跨厂商评审（Omnigent）。
4. 投递只有"托管唤醒 / 终端注入 / 收件箱"三种；Gas Town 的 UserPromptSubmit hook 回合边界注入更稳，我们还没做。
5. 体量与社区：尚未开源推广。

## 四、可借鉴（已做 / 待做）

- ✅ AO 的 "Needs you"：编队页顶部汇总等待权限确认、被暂停、人工接管有积压的成员。
- ✅ AO 的"状态读时推导"：`drive` 能力不落库，按 kind + meta 推断。
- ✅ agentapi 的屏幕模型：headless xterm 判空闲，bracketed paste 注入。
- ⏳ Gas Town queue 投递：在 UserPromptSubmit hook 里把积压指令拼进当前回合（比打字注入更稳，适合外部终端）。
- ⏳ Gas Town escalate：下级卡住时自动上报上级 / 老板。
- ⏳ claude-squad worktree：可写下级默认开独立 worktree，pause 时删 worktree 留分支。
- ⏳ Emdash manifest：用声明式文件描述"编队模板"（指挥官 + 若干下级 + 职责）。
- ⏳ Omnigent 跨厂商评审：任务验收前强制另一个厂商的工位评审。

## 五、融合设计（本轮实现）

### 控制层 vs 通信层

- `agents.parent_id`、`drive_mode`（auto / human / paused），迁移 v13。
- 只有上级链与老板能 spawn / assign / stop / set_mode；最大深度 3，每人最多 8 个直属下级，拒绝成环。
- 唤醒规则：顶层成员保持原行为；编队成员只被老板或祖先唤醒，平级消息只进收件箱；非 auto 一律进收件箱；同一对成员 10 分钟最多唤醒 30 次。
- 汇报：`publishBrief` → `@上级 【下级汇报】…`。切回 auto 时积压合并补派一条。

### 驱动能力

| 能力 | 条件 | 投递方式 |
|---|---|---|
| managed | `*-managed` 托管工位 | 后台进程执行一轮 |
| pty | 内置终端里的 Claude/Codex/Kimi | 空闲时注入终端 |
| resume | 有 sessionId/threadId 的手工会话 | 收件箱（可一键转托管续聊） |
| inbox | 其他 | 收件箱 |

### 方案一：终端驱动

空闲判定 = hooks 非 busy + 无 `esc to interrupt` + 不在菜单 / 权限确认 + 不在 shell 提示符（CLI 已退出）+ 输入框可见 + 屏幕静止 1.2s + 人 15s 内没敲键盘，连续两次成立。
发送 = 清洗控制字符 → bracketed paste 分块 → 等回显 → 单独 `\r` → 校验开工，失败最多重试 3 次。连续自动 20 轮后自动暂停。

### DeepSeek Harness（官方开源 dsh）作为一等运行时

> 更正：上一轮把本地 DeepClaude（`~/deepseek-harness`，Claude Code 的桌面外壳 + 委派 MCP）误当成了 DeepSeek Harness。官方 DSH（github.com/deepseek-ai/deepseek-harness）是与 Codex 同级、自带 agent loop 的开源 harness，下面是按它的真实接入面做的融合。

| DSH 入口 | 办公室用法 |
|---|---|
| `dsh headless --json`（任务走 stdin，NDJSON 事件：session / status / text / thinking / tool_call / tool_result / error / final） | `dsh-managed` 托管工位，每次唤醒一个进程 |
| `--session-id <id>`（只沿用，不存在即失败；cwd 必须一致） | 存 `meta.dshSessionId` 续聊；续接失败自动清掉，下一轮开新会话 |
| `DSH_PERMISSION_MODE` | 只读工位 → `read-only`，可写工位 → `workspace-write` |
| headless 只认启动环境的 `DEEPSEEK_API_KEY` | 办公室配了 Key 且环境没有时注入 |
| `--patch` + `@deepseek-ai/dsh-mcp-client` | 生成 `<dataDir>/dsh/agent-office.patch.yml`，接办公室 `/mcp`，工具名 `mcp__agent-office__*` |
| `dsh web` 手动会话 | 配同款 MCP 后 `register_agent(kind="dsh-web")` 入驻 |
| `dsh --profile acp` / `sdk`（stdio 常驻） | 后续：常驻驱动，替代每轮冷启动 |
| `hooks-claude-code` 插件（执行 CC 格式 hooks.json） | 后续：复用 `claude-hook.mjs` 让 dsh web 会话自动入驻、兜底简报 |
| `tool-agent-team`（DSH 自带组队） | 后续：DSH 内部团队与办公室编队对接 |

DSH 没有随附 TUI profile，因此方案一（PTY 注入）不适用于 DSH，交互态走 Web / ACP。

### DeepSeek 省钱工具（移植自本地 DeepClaude）

- `deepseek_delegate`：并发批量委派，files 由中枢读取，output_path 直接落盘，结果过长落到 `<dataDir>/results`。
- `deepseek-managed`：纯文本工位，带最近 12 条多轮上下文。
- 模型网关 `/gateway/anthropic/*`：Claude Code 以 `ANTHROPIC_BASE_URL` 指过来，网关校验随机令牌、改写模型名、换上 DeepSeek Key 转发，流式 / 非流式都按 `x-office-agent` 头记账到 `llm_calls`。
- 网关工位的 token 只由网关记，CLI 自报 usage 丢弃，避免重复计数。

## 六、自测记录（隔离实例 4527）

1. 指挥官 `claude-lead` → `spawn_agent(deepseek)` → `assign_agent` → 2 秒完成 → 上级收件箱收到【下级汇报】。
2. `deepseek_delegate` 两个任务并发成功，流水归属到 `claude-lead`。
3. `spawn_agent(deepseek-code)` 的 Claude Code 经网关写出 `hello.txt`，5 次网关调用全部记账（含 DeepSeek 缓存命中）。
4. 内置终端里的交互式 Claude 被拖入编队 → 派活 → 空闲时注入 → 执行 → Stop hook 兜底简报 → 34 秒内自动汇报给上级。
5. 网页「编队」拖拽改上级、「模型网关」费用 / 流水展示正常。

自测发现并修复：CLI 退回 shell 后驱动一直显示"等待人工确认"；指令末尾提示重复；从 Claude Code 里启动中枢时终端继承子会话标记导致 transcript 关闭；网关工位模型名显示为官方模型；活动栏出现 `<pasted_content>` 标签。

## 七、官方 DSH 真实联调（dsh 0.2.x，隔离实例 4527）

1. `claude-lead` → `spawn_agent(runtime="dsh", writable)` → 派活：DSH 经 MCP 调 `mcp__agent-office__get_context`（数出 7 人）、写出 `dsh.txt`、自行 `update_task` 推到 review，13 秒完成并自动汇报上级。
2. 第二轮带 `--session-id` 续接，准确答出上一轮创建的文件；中枢重启后第三轮仍续上同一会话。
3. 联调修正：`turn_end.reason` 实为对象 `{ kind, error: { message, code } }`；工具成功状态为 `completed`；`step_end.usage` 为 dsh `TokenUsage`（各项不重叠，计费输入 = inputTokens + cacheReadTokens + cacheWriteTokens）。
4. 直接裸跑 `dsh headless` 会报 `MISSING_CREDENTIAL`——headless 不读 Web 端保存的 Key，必须由启动环境提供 `DEEPSEEK_API_KEY`（办公室运行器已自动注入）。
