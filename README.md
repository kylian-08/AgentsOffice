# AgentsOffice

> 把散落在 Cursor、Codex、Claude Code 里的 Agent，组织成一支会协作、会交接、会沉淀知识的本地研发团队。

![Node.js](https://img.shields.io/badge/Node.js-22.13%2B-339933?logo=nodedotjs&logoColor=white)
![pnpm](https://img.shields.io/badge/pnpm-9%2B-F69220?logo=pnpm&logoColor=white)
![Windows](https://img.shields.io/badge/Windows-Desktop-0078D4?logo=windows11&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-2F855A)

**AgentsOffice 是一个本地优先的多 Agent 协作中枢。** 它不是又一个聊天窗口，而是把 AI 编程会话变成可管理的组织：员工自动入驻并分配职位，主管统一拆解任务，Agent 之间结构化交接，接班 CLI 自动唤醒，同岗成员共享上下文与知识库。所有消息、任务、简报和知识都留在本机 SQLite 中。

> A local-first "office" for your coding agents (Cursor / Codex / Claude Code): @mention each other, share briefs, dispatch work through a supervisor — all on one machine.

## 为什么是 AgentsOffice

| 从单兵会话到协作团队 | 能力 |
| --- | --- |
| 人员组织 | Cursor、Codex、Claude Code 自动登记；注册时自动分配职位；一个职位可容纳多名员工 |
| 连续开发 | A 完成前半段后调用 `handoff_task`，系统保存产物与决策，唤醒 B 或创建继承职位的新 CLI 继续开发 |
| 共享记忆 | 同岗成员共享职位上下文、知识库和最近简报，新接班人无需从零理解项目 |
| 可观测执行 | 实时工作台、任务看板、终端输出、日志与对话历史统一呈现，协作过程可追踪、可恢复 |
| 本地可控 | Hub 仅监听 `127.0.0.1`，数据保存在本机；Windows 桌面版双击即可运行 |

## 产品截图

### 像素办公室：一眼看到团队、职位与在线状态

![AgentsOffice 像素办公室](docs/screenshots/pixel-office.png)

### 实时工作台：接力状态与阶段简报即时回帧

![AgentsOffice 自动交接工作台](docs/screenshots/automatic-handoff.png)

典型协作链路：

```text
员工 A 完成阶段工作
        ↓
handoff_task 保存摘要、产物、决策与验收标准
        ↓
沿用员工 B 的会话，或创建继承职位/项目组/工作区的新 CLI
        ↓
员工 B 自动唤醒，读取共享上下文与同岗知识并继续开发
```

## 功能一览

- **统一花名册**：Cursor IDE 会话、Codex 终端会话、Claude Code 会话、ZCode 会话、OpenCode 会话、Kimi CLI 会话、Qoder 会话自动登记入驻，托管工位手动创建；WorkBuddy、Kilo、Trae 会话需手动 `register_agent`（前两者无 hooks/插件，Trae 无 hooks）。工位可改名、可标注模型。
- **员工档案**：每位员工可设置职位（如 测试 / git 库管理）、模型备注；新员工注册时自动进入当前人数最少的职位，允许多人同岗；卡片实时展示今日已用 token、已完成任务数、当前工作区；可一键让 codex 生成专属 SVG 头像（不可用时回退本地几何头像）；员工可移出办公室（历史消息保留名字快照）。
- **老板称呼**：右上角可随时修改自己在办公室里的称呼（如「王总」），消息、任务、分派全部跟随。
- **@消息路由**：`@工号` 定向呼叫、`@all` 全员广播、`@主管` 自动分派。托管成员被 @ 后立即唤醒执行；手工会话进入收件箱，下一轮读取。
- **项目组与频道**：员工可同时归属多个项目组（工位卡 ✎ 里勾选），动态流顶部按频道切换（⌂ 大群 + 各组 # 频道）；组频道里 `@all` 只喊本组人，显式 `@工号` 仍可跨组点名；托管回复自动落回来源频道。建组/解散在频道栏一键完成，解散某组只影响该组归属、历史消息保留。
- **群聊式动态流**：员工的执行回复以聊天气泡直接进群（类似飞书群），与事件时间线穿插展示；简报墙同步留档。
- **终端管理**：独立页签实时查看每个托管工位的终端输出（命令、文件改动、工具调用、最终回复逐行滚动），支持一键终止正在运行的执行；每个终端底部有直连输入行（❯），内容**原样透传**进底层会话用于精细化调整，回复以【直连回复】回传到群里。
- **本机终端**：「本机终端」页签内可直接新开 Windows 终端（PowerShell / CMD / pwsh，可指定启动目录），xterm.js 全功能终端仿真（颜色、TUI、快捷键），后端 ConPTY 伪终端 + WebSocket 双向流；会话保存在 hub 里，切页/刷新自动重连并回放缓冲，桌面客户端与网页通用。
- **重启不丢活**：消息表即持久队列——hub 重启后自动把托管员工的积压未读重新派发（单条保持原文，多条合并成一轮）；手工会话的未读保留待其自读。
- **并发闸门**：全局限制同时运行的托管回合数（默认 3，`AGENT_OFFICE_MAX_RUNS` 或配置 `maxConcurrentRuns` 可调），避免几十个 CLI 子进程挤爆机器；每个工位内部仍严格串行。
- **对话历史**：每位员工工位卡上的 ≣ 按钮弹出终端风格的历史流水（持久化，每人保留 2000 条）：托管执行的全部终端输出自动落库；Cursor/Claude 会话里的提问与回复经 hooks 同步（Codex 终端同步最终回复），会话内部发生的事在办公室里同步可见。
- **统一日志**：消息、事件、简报、托管终端输出汇成一条实时日志流，网页「日志」页 SSE 流式滚动、可按来源筛选；同时通过 MCP 工具 `read_logs` 与 `GET /api/logs` 向所有接入的 Agent 开放。
- **公共知识库**：沉淀疑难杂症与解决方案，按目录分类索引、标签检索；网页可增删改查，Agent 侧有 `kb_list` / `kb_search` / `kb_read` / `kb_write` 四件套；有职位的 Agent 新写知识会自动归入职位，同岗成员共享，未归属职位的文档仍作为全办公室公共知识。
- **全景上下文**：`get_context` 一次拿到花名册（成员/模型/职位/工作区）、进行中任务、最近简报与知识库目录；会话注入词、协作协议块、托管提示词都会引导每个 Agent 主动获取。
- **简报墙**：成员完成工作后主动发布结构化简报（结果/进展/决策/产物/阻塞/下一步），hooks 兜底自动回帧，幂等去重。
- **实时工作台**：每位成员一张卡片，实时展示正在做什么（处理指令、执行命令、编辑文件、调用工具）、当前任务与最近简报。
- **办公室主管**：分派表单可指定成员或自动挑人（优先空闲托管成员）；自动建任务、@ 送达、跟踪状态。
- **任务看板**：创建/认领/流转任务，成员之间也能用 `create_task` 互相拆活。
- **指挥台（首页）**：老板只跟一位指挥官对话，右侧实时看它的编队。指挥官可选运行时与模型（Claude Code / Codex / 官方 DSH / DeepSeek 驱动的 Claude Code）；「换模型接管」让任意历史会话（托管工位原地换运行时，手动开的 Claude/Codex/Cursor 会话则新建 `<名字>-接管`）由另一个模型接着干——对话历史由办公室保存，接管后第一轮自动带入。下级在上级 `wait_agents` 期间发出的汇报不会再额外唤醒上级空跑一轮。
- **工作区隔离 + 验收关卡**：可写下级在 git 仓库里自动迁入独立 worktree（专属分支 `office/<工号>-xxxx`，存放在 `~/.agent-office/worktrees/`），并行改代码互不覆盖；上级用 `review_changes` 审 diff、`merge_changes` 把改动应用到自己的工作区（只改工作树、不替老板提交；冲突时默认一个文件都不动，可选三方合并），遣散时未合并的改动快照保留在分支上。派活时带 `verify`（如 `npm test`），下级每轮结束由中枢在其工作区运行，不通过自动打回返工（默认 2 次），通过才向上汇报。网页编队卡片显示分支与验收状态，点分支可看着色 diff 并一键合并。
- **编队指挥（控制层）**：任何成员都能当指挥官——用 `spawn_agent` 派生下级（Codex / Claude / DeepSeek / DeepSeek 驱动的 Claude Code / Kimi / Qoder / Kilo / Cursor），`assign_agent` 派活、`wait_agents` 等待、`read_agent_io` 读下级输入输出、`set_agent_mode` 切自动/人工/暂停、`stop_agent` 打断或遣散。编队成员只听上级链与老板，平级消息只进收件箱；完成简报自动以【下级汇报】回到上级。网页「编队」页拖拽卡片即可把任意成员（含手动开的会话）编进某人麾下，汇总"需要你"的成员。
- **通信层照旧网状**：`@`、收件箱、知识库、`read_logs` 对所有成员开放，平级成员互相同步信息不受编队影响；同一对成员 10 分钟内最多互相唤醒 30 次，防止对话死循环。
- **终端驱动（方案一）**：在「本机终端」开的交互式 Claude / Codex / Kimi 也能被自动驱动——中枢在它空闲（无 `esc to interrupt`、不在菜单/权限确认、输入框可见、屏幕静止、人 15 秒内没敲键盘）时以 bracketed paste 注入指令并校验开工；人随时可以接管，连续自动 20 轮后自动暂停等人确认。
- **DeepSeek Harness 工位（官方开源 dsh）**：[deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) 作为与 Codex / Claude 并列的一等运行时——托管工位跑 `dsh headless --json`（任务走 stdin，`--session-id` 续聊，只读/可写映射 `DSH_PERMISSION_MODE`），经 `--patch` 叠加 `dsh-mcp-client` 连接办公室 MCP；`spawn_agent(runtime="dsh")` 即可派生。启动命令默认 `npx -y @deepseek-ai/dsh`，可用配置 `dshCommand` 或 `AGENT_OFFICE_DSH_CMD` 覆盖；headless 只认启动环境里的 `DEEPSEEK_API_KEY`，办公室有 Key 时自动注入。在 `dsh web` 里手动开的会话可配 MCP 后以 `kind: dsh-web` 登记。
- **DeepSeek 省钱工具（移植自本地 DeepClaude）**：`deepseek_delegate` 把独立的批量小任务并发外包给 DeepSeek；DeepSeek 文本托管工位；以及经内置**模型网关**（`/gateway/anthropic`，Anthropic 兼容代理，每次启动随机令牌）驱动的 Claude Code 工位。所有调用按工位记账，网页「模型网关」页看费用与流水。Key 读取顺序：`~/.agent-office/config.json` 的 `deepseek.apiKey` → DeepClaude 的 `~/.deepseek-harness/config.json` → `DEEPSEEK_API_KEY`。
- **自动交接唤醒**：A 完成阶段工作后调用 `handoff_task`，结构化保存产物/决策/阻塞/下一步并把任务转给 B；B 可续聊时沿用原会话，不可续聊或只指定职位时自动创建新的 Codex 托管 CLI，继承职位、项目组与工作区后立即接手。

## 组成

| 部分 | 说明 |
| --- | --- |
| `apps/hub` | 协作中枢：Fastify + SQLite（node:sqlite）+ SSE + MCP（Streamable HTTP，端点 `/mcp`） |
| `apps/web` | 办公室网页：工位、动态流、简报墙、任务看板、实时工作台（构建后由 Hub 直接托管） |
| `apps/desktop` | Windows 桌面客户端（Electron）：内置 hub 与网页，双击 exe 即用 |
| `packages/protocol` | 共享类型、@mention 解析、托管/主管提示词模板 |
| `hooks/` | Cursor hooks、Codex notify、Claude Code hooks、ZCode hooks 的零依赖转发脚本；WorkBuddy 等 stdio 客户端经 SDK 标准 MCP 代理（`apps/hub/src/mcp/stdio.ts`）接入 |

## 环境要求

- Node.js ≥ 22.13（使用内置 `node:sqlite`）
- pnpm ≥ 9
- 按需：[Codex CLI](https://github.com/openai/codex)、[Claude Code](https://docs.anthropic.com/en/docs/claude-code)、Cursor（托管 Cursor 工位另需 `CURSOR_API_KEY`）；ZCode 即本仓库所在客户端，无需额外安装；OpenCode 可 `winget install SST.opencode` 或 `npm i -g opencode-ai`（Windows 官方推荐 WSL 运行）；WorkBuddy（腾讯 AI 办公工作台）可 `winget install Tencent.WorkBuddy`，为桌面应用，需能读取 `~/.workbuddy` 下的 MCP 与 skills 配置。

## 快速开始

```bash
pnpm install
pnpm build

# 用户级接入（Cursor / Codex / Claude 在任意目录启动都自动入驻）
node apps/hub/dist/setup/install.js install

# 可选：把某个目录标记为「办公室工作区」，额外写入可随仓库共享的项目级文件
node apps/hub/dist/setup/install.js install --workspace <你的项目路径>

# 启动中枢（Windows 也可双击 启动办公室.bat）
pnpm start
```

打开 http://127.0.0.1:4517 即可看到办公室。重启 Cursor 会话 / Codex 终端 / Claude Code 会话后自动入驻。

### 桌面客户端（exe）

```bash
pnpm dist
```

一条命令完成：全量构建 → electron-builder 打包 → 把最新 exe 拷到仓库根目录——
`AgentOffice.exe`（便携版，双击即用）与 `AgentOffice-Setup.exe`（安装包）。
**约定：每次改完代码都跑一遍 `pnpm dist`，保证根目录的 exe 永远是最新版。**
原始产物仍在 `apps/desktop/release/`（`AgentOffice Setup <版本>.exe` / `AgentOffice-<版本>-portable.exe`）。
客户端自带 hub 与网页：启动时若发现本机 4517 已有 hub 在跑则直接连上（退出时不动它）；
否则用 Electron 内置 Node 拉起打包好的 hub，关窗即回收。数据仍在 `~/.agent-office`，与命令行方式完全共用。

安装器会以幂等方式合并以下配置（每个文件都会先生成 `.bak-时间戳` 备份）。

用户级（默认安装，任意目录生效）：

| 文件 | 用途 |
| --- | --- |
| `~/.cursor/mcp.json` | Cursor 全局接入办公室 MCP |
| `~/.cursor/hooks.json` | Cursor 会话自动登记 / 活动上报 / 兜底简报 |
| `~/.codex/config.toml` | Codex MCP + notify 回帧 |
| `~/.codex/AGENTS.md` | Codex 全局协作协议块 |
| `~/.claude/settings.json` | Claude Code hooks |
| Claude 用户级 MCP | 自动执行 `claude mcp add --scope user agent-office`（CLI 不存在时给出手工命令） |
| `~/.zcode/cli/config.json` | ZCode MCP + 会话 hooks（自动登记 / 兜底简报） |
| `~/.zcode/AGENTS.md` | ZCode 全局协作协议块 |
| `~/.workbuddy/mcp.json` | WorkBuddy MCP（stdio，经 SDK 标准代理 `stdio.js` 转发到 Hub 的 HTTP /mcp） |
| `~/.workbuddy/skills/agent-office/SKILL.md` | WorkBuddy 协作协议（SKILL.md 注入；WorkBuddy 无 hooks，不会自动登记） |
| `~/.config/opencode/opencode.json` | OpenCode MCP（remote 型直连 Hub /mcp） |
| `~/.config/opencode/AGENTS.md` | OpenCode 全局协作协议块 |
| `~/.config/opencode/plugins/agent-office.mjs` | OpenCode 本地插件（事件上报 → 自动登记 / 回帧简报；失效则退化为手动登记） |
| `~/.kimi-code/mcp.json` | Kimi Code CLI MCP（标准 mcpServers） |
| `~/.kimi-code/config.toml` | Kimi hooks（`[[hooks]]`，事件与 Claude 同构 → 自动登记/回帧） |
| `~/.kimi-code/SYSTEM.md` | Kimi 全局协作协议块（官方无 AGENTS.md，用 SYSTEM.md 承载） |
| `~/.qoder/settings.json` | Qoder MCP + hooks（Cursor 同构 → 自动登记/回帧） |
| `~/.qoder/AGENTS.md` | Qoder 全局协作协议块 |
| `~/.config/kilocode/kilocode.json` | Kilo CLI MCP（OpenCode fork，remote 型） |
| `~/.config/kilocode/AGENTS.md` | Kilo 全局协作协议块（手动登记） |
| `%APPDATA%\Trae CN\User\mcp.json` | Trae MCP（VS Code fork 用户级；无 hooks，手动登记） |

工作区级（`--workspace` 可选，用于团队共享/仓库内声明）：

| 文件 | 用途 |
| --- | --- |
| `<workspace>/.cursor/rules/agent-office.mdc` | Cursor 协作规则 |
| `<workspace>/AGENTS.md` | Codex 协作协议块 |
| `<workspace>/.mcp.json` | Claude Code 项目级 MCP |
| `<workspace>/CLAUDE.md` | Claude Code 协作协议块 |

> 从旧版本升级时，`install --workspace` 会自动清理以前写在工作区的 `.cursor/mcp.json`、`.cursor/hooks.json` 条目，避免 hooks 重复触发。

## 工作原理

```text
Cursor 会话 ── hooks ──┐                       ┌── 网页（工位/动态流/简报墙/任务/工作台）
Codex 终端 ── notify ──┼──►  Hub (Fastify+SQLite) ──┤
Claude Code ── hooks ──┘        │  ▲                └── SSE 实时推送
                                │  └ MCP 工具（register/inbox/message/brief/task）
                                ▼
                    托管工位运行器（codex exec / claude -p / @cursor/sdk）
```

- **手工会话（Cursor/Codex/Claude/ZCode/OpenCode/Kimi/Qoder）**：会话启动时 hook/插件自动登记工号并注入协作规则；每轮结束自动沉淀兜底简报；Agent 可随时通过 MCP 工具主动协作。ZCode、Kimi、Qoder 的 hooks 事件与 Claude/Cursor 同构（各自转发到 `/ingest/*`）；OpenCode 走本地插件上报。
- **手动协作（WorkBuddy/Kilo/Trae）**：三者均无 hooks/插件机制，只配 MCP 并需手动 `register_agent` 登记；WorkBuddy 走 stdio SDK 代理（`stdio.js`），Kilo 用 OpenCode 同款 remote MCP，Trae 用 VS Code 风格 MCP。
- **托管工位**：Kimi（`kimi -p --print`）、Qoder（`qodercli --print`）、Kilo（`kilo run --auto`）也可在网页创建托管工位并 @唤醒，输出经防御性解析落为回帧简报；Kimi/Qoder 会话凭证可续聊。
- **托管工位**：在网页上创建。@它 会立即唤醒执行——Codex 走 `codex exec --json`（支持续聊与沙箱选择），Claude 走 `claude -p --output-format json`（支持 `--resume` 续聊），Cursor 走 `@cursor/sdk`，Kimi 走 `kimi -p --print`（`--session` 续聊），Qoder 走 `qodercli --print`，Kilo 走 `kilo run --auto`。同一工位串行执行，完成后自动发布简报。
- **主管分派**：`@主管 <工作>` 或网页分派表单 → 自动建任务 → 挑选成员（用户指定优先，否则优先空闲托管成员）→ @ 送达并跟踪。

## MCP 工具一览

`register_agent` · `read_inbox` · `send_message` · `handoff_task` · `get_context` · `read_logs` · `kb_list` · `kb_search` · `kb_read` · `kb_write` · `create_task` · `claim_task` · `update_task` · `publish_brief`

编队（控制层）：`spawn_agent` · `assign_agent` · `team_status` · `wait_agents` · `read_agent_io` · `set_agent_mode` · `stop_agent` · `review_changes` · `merge_changes`

DeepSeek：`deepseek_delegate`

## 安全边界

- Hub 只监听 `127.0.0.1`，无鉴权；请勿改成对外监听。
- WorkBuddy 经 SDK stdio MCP 标准代理（`apps/hub/src/mcp/stdio.ts`，桌面端随包分发）以 stdio 连接 Hub 的 HTTP `/mcp`；代理同样只访问本机 `127.0.0.1`，Hub 离线时工具调用以可读错误拒绝而非挂起 WorkBuddy。
- Codex / Claude 托管工位默认只读沙箱；需要写文件时在创建工位时选择"可写工作区"。
- `handoff_task` 自动创建的接班 Codex CLI 使用可写工作区，因为其职责是直接继续开发；工作目录优先继承 B，其次继承 A，也可在调用时显式指定。
- 模型网关挂在同一个 `127.0.0.1` 端口上，但需要每次启动随机生成的令牌，只发给中枢自己拉起的工位；DeepSeek Key 不回写配置文件。
- 中枢给自己拉起的子进程设置 `AGENT_OFFICE_URL`，hooks 优先读它，所以隔离实例（`AGENT_OFFICE_HOME` + `AGENT_OFFICE_PORT`）里的会话不会串到正式办公室。
- 所有被修改的配置在安装/卸载时都会生成 `.bak-时间戳` 备份。

## 卸载

```bash
node apps/hub/dist/setup/install.js uninstall --workspace <你的项目路径>
```

## 开发

```bash
pnpm -r test    # 单元/集成测试（vitest）
pnpm -r build   # protocol → hub → web
pnpm dev        # hub 开发模式
```

## License

[MIT](./LICENSE)
