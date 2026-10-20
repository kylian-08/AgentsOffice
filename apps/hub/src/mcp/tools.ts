import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { BriefInputSchema } from "@agent-office/protocol";
import type { OfficeService } from "../domain/office.js";
import { SPAWN_RUNTIMES, type SpawnRuntime } from "../domain/team.js";
import type { DeepSeekConfig } from "../config.js";
import { delegate, formatDelegateResults } from "../domain/deepseek.js";

export interface McpDeps {
  /** 有配置时注册 deepseek_delegate（移植自 DeepClaude） */
  deepseek?: () => DeepSeekConfig;
  /** 委派结果过长时的落盘目录 */
  resultsDir?: string;
}

const text = (payload: unknown) => ({
  content: [
    {
      type: "text" as const,
      text: typeof payload === "string" ? payload : JSON.stringify(payload, null, 2),
    },
  ],
});

/**
 * 每个 MCP 请求创建一个无状态 server 实例，共享同一个 OfficeService。
 * 工具以 agent 名字（工号）标识身份——工号由 sessionStart hook 或 register_agent 下发。
 */
/** 验收关卡：下级每轮结束在其工作区运行的命令 */
const VERIFY_SCHEMA = z
  .object({
    command: z.string().min(1).describe("验收命令，如 npm test / pnpm build / pytest -q；退出码 0 为通过"),
    retries: z.number().int().min(0).max(5).optional().describe("不通过时自动打回返工的次数，默认 2"),
    timeout_sec: z.number().int().min(10).max(1800).optional().describe("超时秒数，默认 300"),
  })
  .optional()
  .describe("验收关卡（可选）");

const toVerify = (v: { command: string; retries?: number; timeout_sec?: number } | undefined) =>
  v ? { command: v.command, retries: v.retries, timeoutSec: v.timeout_sec } : undefined;

export function createMcpServer(office: OfficeService, deps: McpDeps = {}): McpServer {
  const server = new McpServer({
    name: "agent-office",
    version: "0.1.0",
  });

  server.registerTool(
    "register_agent",
    {
      title: "登记入驻办公室",
      description:
        "在 Agent 办公室登记自己（幂等）。无职位时会自动进入当前人数最少的职位，同岗成员共享职位上下文与知识库。",
      inputSchema: {
        name: z.string().min(1).max(64).describe("你的工号/名字，例如 cursor-ab12cd"),
        kind: z
          .enum([
            "cursor-ide",
            "codex-cli",
            "claude-cli",
            "zcode-cli",
            "workbuddy-cli",
            "opencode-cli",
            "kimi-cli",
            "qoder-cli",
            "kilo-cli",
            "trae-ide",
            "dsh-web",
          ])
          .describe(
            "你的类型：Cursor IDE 会话填 cursor-ide，Codex 终端填 codex-cli，Claude Code 填 claude-cli，ZCode 填 zcode-cli，WorkBuddy 填 workbuddy-cli，OpenCode 填 opencode-cli，Kimi 填 kimi-cli，Qoder 填 qoder-cli，Kilo 填 kilo-cli，Trae 填 trae-ide，DeepSeek Harness（dsh web）填 dsh-web",
          ),
        workspace: z.string().optional().describe("你当前的工作目录"),
        model: z
          .string()
          .optional()
          .describe("你当前使用的 AI 模型名（如 gpt-5.6、claude-sonnet-5），会显示在工位卡片上"),
      },
    },
    async (args) => {
      const agent = office.store.registerAgent({
        name: args.name,
        kind: args.kind,
        workspace: args.workspace ?? null,
        meta: args.model?.trim() ? { model: args.model.trim() } : undefined,
      });
      office.event({ type: "join", agentId: agent.id, text: "登记入驻" });
      return text({
        ok: true,
        agent: {
          name: agent.name,
          kind: agent.kind,
          status: agent.status,
          role: (agent.meta as { title?: string }).title ?? null,
        },
        pendingMessages: office.store.pendingCount(agent.id),
        hint: "有待读消息时请调用 read_inbox；完成工作后调用 publish_brief。",
      });
    },
  );

  server.registerTool(
    "read_inbox",
    {
      title: "读取收件箱",
      description: "读取 @你 的未读消息并标记为已读。开始新一轮工作前建议先调用。",
      inputSchema: {
        agent: z.string().describe("你的工号"),
        model: z
          .string()
          .optional()
          .describe("你当前使用的 AI 模型名，换了模型时带上以更新工位信息"),
      },
    },
    async (args) => {
      const result = office.readInbox(args.agent);
      if (!result) return text({ ok: false, error: `工号 ${args.agent} 未登记，请先 register_agent` });
      if (args.model?.trim()) {
        office.store.updateAgentMeta(result.agent.id, { model: args.model.trim() });
      }
      return text({
        ok: true,
        count: result.messages.length,
        messages: result.messages.map((m) => {
          const imagePaths = office.resolveImagePaths(m.images);
          return {
            from: m.fromName,
            text: m.text,
            taskId: m.taskId,
            at: new Date(m.createdAt).toISOString(),
            ...(imagePaths.length > 0
              ? { images: imagePaths, imagesHint: "附图本地路径，请用图片查看工具打开" }
              : {}),
          };
        }),
      });
    },
  );

  server.registerTool(
    "send_message",
    {
      title: "发送消息",
      description:
        "向办公室发送消息。用 @工号 提及其他成员（@all 为全员）。托管成员会被自动唤醒执行，手工会话会在下一轮读到。可选 channel 指定项目组频道（组 ID 见 get_context 的 groups），组频道里 @all 只喊本组人。",
      inputSchema: {
        from_agent: z.string().describe("你的工号"),
        text: z.string().min(1).describe("消息内容，可包含 @工号"),
        task_id: z.string().optional().describe("关联任务 ID"),
        channel: z.string().optional().describe("频道：项目组 ID，缺省为大群"),
      },
    },
    async (args) => {
      const result = office.sendMessage({
        fromName: args.from_agent,
        text: args.text,
        taskId: args.task_id ?? null,
        channel: args.channel,
      });
      return text({
        ok: true,
        routed: result.routed,
        note: result.unmatched
          ? "有 @ 未匹配到任何成员，请用 get_context 查看花名册后重发"
          : undefined,
      });
    },
  );

  server.registerTool(
    "get_context",
    {
      title: "获取办公室上下文",
      description:
        "获取办公室全景上下文：花名册（成员/模型/职位/工作区/项目组）、项目组列表、进行中的任务、最近简报、知识库目录。开始工作前调用一次可快速了解全局。",
      inputSchema: {
        brief_limit: z.number().int().min(1).max(50).optional().describe("返回简报数量，默认 10"),
      },
    },
    async (args) => text(office.getContext(args.brief_limit ?? 10)),
  );

  server.registerTool(
    "read_logs",
    {
      title: "读取办公室日志",
      description:
        "读取办公室统一日志流（消息、事件、简报、托管终端输出）。可按来源过滤、按时间增量拉取，用于了解办公室里正在发生什么。",
      inputSchema: {
        limit: z.number().int().min(1).max(500).optional().describe("返回条数，默认 100"),
        since: z
          .number()
          .int()
          .optional()
          .describe("只取该毫秒时间戳之后的日志（增量拉取）"),
        source: z
          .enum(["event", "message", "brief", "terminal", "kb"])
          .optional()
          .describe("按来源过滤"),
      },
    },
    async (args) =>
      text({
        ok: true,
        logs: office.logs.list({
          limit: args.limit ?? 100,
          since: args.since,
          source: args.source,
        }),
      }),
  );

  server.registerTool(
    "kb_list",
    {
      title: "知识库目录",
      description:
        "列出公共知识库的目录索引（分类 → 文档标题/标签），或某一分类下的文档摘要。遇到疑难问题先来这里找现成解法。",
      inputSchema: {
        category: z.string().optional().describe("只看某个分类，可选"),
      },
    },
    async (args) => {
      if (args.category?.trim()) {
        const docs = office.store.listKbDocs(args.category.trim());
        return text({
          ok: true,
          category: args.category.trim(),
          docs: docs.map((d) => ({
            id: d.id,
            title: d.title,
            tags: d.tags,
            excerpt: d.content.slice(0, 120),
            updatedAt: new Date(d.updatedAt).toISOString(),
          })),
        });
      }
      return text({ ok: true, catalog: office.store.kbCatalog() });
    },
  );

  server.registerTool(
    "kb_read",
    {
      title: "读取知识库文档",
      description: "按 ID 读取一篇知识库文档的完整内容（疑难杂症与解决方案）。",
      inputSchema: {
        id: z.string().describe("文档 ID（可用 kb_list / kb_search 找到）"),
      },
    },
    async (args) => {
      const doc = office.store.getKbDoc(args.id);
      if (!doc) return text({ ok: false, error: "文档不存在" });
      if (doc.status !== "active") {
        return text({ ok: false, error: "文档当前不可读（待审/退役）" });
      }
      return text({ ok: true, doc });
    },
  );

  server.registerTool(
    "kb_search",
    {
      title: "搜索知识库",
      description: "按关键词搜索知识库（标题/正文/标签/分类），返回匹配的文档。",
      inputSchema: {
        query: z.string().min(1).describe("关键词"),
        limit: z.number().int().min(1).max(50).optional().describe("返回条数，默认 10"),
      },
    },
    async (args) => {
      const docs = office.store.searchKbDocs(args.query, args.limit ?? 10);
      return text({
        ok: true,
        count: docs.length,
        docs: docs.map((d) => ({
          id: d.id,
          category: d.category,
          title: d.title,
          tags: d.tags,
          excerpt: d.content.slice(0, 200),
        })),
      });
    },
  );

  server.registerTool(
    "kb_write",
    {
      title: "写入知识库",
      description:
        "把疑难杂症及解决方案沉淀到知识库。新文档会自动关联作者当前职位，供同岗成员共享；无职位作者写入全办公室公共知识。AI 写入的文档默认进入待审（pending），由人工批准后才对检索可见。",
      inputSchema: {
        agent: z.string().describe("你的工号（作为文档作者）"),
        id: z.string().optional().describe("要更新的文档 ID，新增时不填"),
        category: z
          .string()
          .min(1)
          .max(60)
          .describe("目录分类，如「构建打包」「网络代理」「Windows 环境」"),
        title: z.string().min(1).max(200).describe("文档标题，一句话概括问题"),
        content: z.string().min(1).describe("正文：问题现象、根因、解决步骤、验证方式"),
        tags: z.array(z.string()).optional().describe("标签，便于检索"),
        task_id: z.string().optional().describe("关联任务 ID（可选），会记录到文档出处作为证据链"),
      },
    },
    async (args) => {
      // 证据链：记录关联任务 ID，知识卡可跳回任务时间线查出处
      const origin = args.task_id ? `task:${args.task_id}` : null;
      const result = office.kbWrite({
        id: args.id,
        category: args.category,
        title: args.title,
        content: args.content,
        tags: args.tags,
        author: args.agent,
        origin,
      });
      if (!result) return text({ ok: false, error: "要更新的文档不存在" });
      return text({
        ok: true,
        created: result.created,
        id: result.doc.id,
        roleId: result.doc.roleId,
        status: result.doc.status,
        note: result.doc.status === "pending" ? "文档已进入待审队列，人工批准后对全员可见" : undefined,
      });
    },
  );

  server.registerTool(
    "create_task",
    {
      title: "创建任务",
      description: "创建一个新任务，可指定负责成员（assignee 填工号），用于拆解和分派工作。",
      inputSchema: {
        agent: z.string().describe("你的工号"),
        title: z.string().min(1).max(200).describe("任务标题"),
        description: z.string().optional().describe("任务说明"),
        assignee: z.string().optional().describe("负责成员的工号，可选"),
      },
    },
    async (args) => {
      const task = office.createTask({
        title: args.title,
        description: args.description ?? null,
        createdBy: args.agent,
        assigneeName: args.assignee ?? null,
      });
      return text({ ok: true, task });
    },
  );

  server.registerTool(
    "claim_task",
    {
      title: "认领任务",
      description: "认领一个开放任务，避免与其他成员重复工作。",
      inputSchema: {
        agent: z.string().describe("你的工号"),
        task_id: z.string().describe("任务 ID"),
      },
    },
    async (args) => {
      const result = office.claimTask(args.agent, args.task_id);
      if (!result) return text({ ok: false, error: "任务或工号不存在" });
      if (result.conflict) {
        return text({ ok: false, error: "任务已被认领", task: result.task });
      }
      return text({ ok: true, task: result.task });
    },
  );

  server.registerTool(
    "update_task",
    {
      title: "更新任务状态",
      description:
        "更新任务状态。合法流转：open → claimed → in_progress → review → done（done 只能由验收方确认）；打回 review → in_progress；任意活跃态可 cancelled / blocked。执行者最多推进到 review。",
      inputSchema: {
        agent: z.string().describe("你的工号"),
        task_id: z.string().describe("任务 ID"),
        status: z.enum(["open", "claimed", "in_progress", "review", "blocked", "done", "cancelled"]),
        note: z.string().optional().describe("一句话说明"),
      },
    },
    async (args) => {
      const result = office.updateTask({
        taskId: args.task_id,
        status: args.status,
        byAgentName: args.agent,
        note: args.note,
      });
      if (!result) return text({ ok: false, error: "任务不存在" });
      if ("error" in result) return text({ ok: false, error: result.error });
      return text({ ok: true, task: result });
    },
  );

  server.registerTool(
    "handoff_task",
    {
      title: "交接任务并自动唤醒",
      description:
        "完成阶段工作后，把结构化上下文交给下一名员工并立即唤醒。目标可续聊时沿用原会话；不可续聊或只指定职位时，自动创建新的 Codex 托管 CLI，继承职位、项目组和工作区后接手。不要只在最终回复中写 @工号。",
      inputSchema: {
        from_agent: z.string().min(1).describe("交接员工 A 的工号"),
        to_agent: z.string().optional().describe("接班员工 B 的工号；不存在或不可唤醒时可新建 CLI"),
        to_role: z.string().optional().describe("接班职位名或职位 ID；未指定可继承 B 或 A 的职位"),
        task_id: z.string().optional().describe("关联任务 ID；提供后会把负责人转给接班员工"),
        summary: z.string().min(1).describe("A 已完成的工作和当前状态"),
        artifacts: z.array(z.string()).max(50).optional().describe("代码、文件、分支、文档等产物"),
        decisions: z.array(z.string()).max(50).optional().describe("已经确定的关键决策"),
        blockers: z.array(z.string()).max(50).optional().describe("已知阻塞和风险"),
        next_steps: z.array(z.string()).max(50).optional().describe("B 应继续执行的步骤"),
        acceptance_criteria: z.array(z.string()).max(50).optional().describe("后半段验收条件"),
        workspace: z.string().optional().describe("新 CLI 工作目录；缺省继承 B，再继承 A"),
        spawn_if_needed: z
          .boolean()
          .optional()
          .describe("B 不可唤醒时是否自动创建 Codex CLI，默认 true"),
        idempotency_key: z
          .string()
          .max(200)
          .optional()
          .describe("稳定幂等键；重试时传相同值不会重复交接或创建员工"),
        channel: z.string().optional().describe("交接消息所在频道，缺省为大群"),
      },
    },
    async (args) => {
      const result = office.handoffTask({
        fromAgent: args.from_agent,
        toAgent: args.to_agent,
        toRole: args.to_role,
        taskId: args.task_id,
        summary: args.summary,
        artifacts: args.artifacts,
        decisions: args.decisions,
        blockers: args.blockers,
        nextSteps: args.next_steps,
        acceptanceCriteria: args.acceptance_criteria,
        workspace: args.workspace,
        spawnIfNeeded: args.spawn_if_needed,
        idempotencyKey: args.idempotency_key,
        channel: args.channel,
      });
      if (!result.ok) return text({ ok: false, error: result.error, handoff: result.handoff });
      return text({
        ok: true,
        duplicated: result.duplicated ?? false,
        wakeMode: result.wakeMode,
        agent: result.agent
          ? {
              name: result.agent.name,
              kind: result.agent.kind,
              workspace: result.agent.workspace,
              role: (result.agent.meta as { title?: string }).title ?? null,
            }
          : null,
        handoff: result.handoff,
      });
    },
  );

  server.registerTool(
    "publish_brief",
    {
      title: "发布工作简报",
      description:
        "把你的阶段性成果发布为结构化简报，共享给办公室全员。完成一段工作后务必调用。",
      inputSchema: {
        agent: z.string().describe("你的工号"),
        ...BriefInputSchema.shape,
      },
    },
    async (args) => {
      const { agent, ...brief } = args;
      const result = office.publishBrief({
        agentName: agent,
        kind: "manual",
        source: "mcp",
        brief,
      });
      if (!result.ok) return text({ ok: false, error: `工号 ${agent} 未登记，请先 register_agent` });
      return text({ ok: true, duplicated: result.duplicated });
    },
  );

  server.registerTool(
    "get_role_context",
    {
      title: "获取职位交接档案",
      description:
        "获取某职位的共享上下文：档案笔记、同岗知识库、历任简报和岗位定向消息。可按职位名或工号查询。",
      inputSchema: {
        agent: z.string().optional().describe("你的工号（查你当前职位的档案）"),
        role: z.string().optional().describe("职位名（直接指定职位）"),
      },
    },
    async (args) => {
      let roleId: string | undefined;
      if (args.role?.trim()) {
        roleId = office.store
          .listRoles()
          .find((r) => r.name.toLowerCase() === args.role!.trim().toLowerCase())?.id;
        if (!roleId) return text({ ok: false, error: `职位「${args.role}」不存在` });
      } else if (args.agent?.trim()) {
        const agent = office.store.getAgentByName(args.agent.trim());
        if (!agent) return text({ ok: false, error: `工号 ${args.agent} 未登记` });
        roleId = (agent.meta as { roleId?: string }).roleId;
        if (!roleId) return text({ ok: false, error: `「${agent.name}」当前没有任职` });
      } else {
        return text({ ok: false, error: "agent 与 role 至少传一个" });
      }
      const dossier = office.roleDossier(roleId);
      if (!dossier) return text({ ok: false, error: "职位不存在" });
      return text({ ok: true, dossier });
    },
  );

  server.registerTool(
    "role_note_write",
    {
      title: "写入职位档案笔记",
      description:
        "把岗位关键信息写进职位档案（跟职位走、不跟人走）：账号密码、仓库路径、架构结论、重要决策、操作手册等。你下线后，任何接任者都会继承这些笔记，请及时沉淀。",
      inputSchema: {
        agent: z.string().describe("你的工号（作为笔记署名）"),
        role: z
          .string()
          .optional()
          .describe("职位名；缺省写入你当前任职的职位"),
        title: z.string().min(1).max(200).describe("笔记标题，如「测试环境账号」"),
        content: z.string().min(1).describe("笔记内容"),
      },
    },
    async (args) => {
      let roleId: string | undefined;
      let roleName = args.role?.trim();
      if (!roleName) {
        const agent = office.store.getAgentByName(args.agent.trim());
        if (!agent) return text({ ok: false, error: `工号 ${args.agent} 未登记` });
        roleId = (agent.meta as { roleId?: string }).roleId;
        if (!roleId) {
          return text({ ok: false, error: "你当前没有任职，请用 role 参数指定职位名" });
        }
      }
      const result = office.writeRoleNote({
        roleId,
        roleName,
        title: args.title,
        content: args.content,
        author: args.agent,
      });
      if (!result.ok) return text({ ok: false, error: result.error });
      return text({ ok: true, noteId: result.noteId });
    },
  );

  // ---------- 控制层：主 Agent 指挥下级（层级树） ----------
  // 通信层（send_message / read_inbox / kb_* / publish_brief）对所有成员开放；
  // 以下工具只对"上级链"生效：你只能控制自己派生或被老板编入你队伍的成员。

  server.registerTool(
    "spawn_agent",
    {
      title: "派生下级 Agent",
      description:
        "以你为上级派生一个托管下级（subagent），由你指定运行时、职位与职责。下级只听你和老板的指令，每轮结束自动向你汇报。" +
        "运行时：codex / claude / deepseek-code（Claude Code 经模型网关由 DeepSeek 驱动，便宜、能改代码）/ deepseek（纯文本，适合批量摘要翻译）/ kimi / qoder / kilo / cursor。" +
        "派生后用 assign_agent 派活，用 wait_agents 等结果，用 team_status 看全局。" +
        "可写下级在 git 仓库里默认迁入独立 worktree（专属分支），并行不互相覆盖；完成后 review_changes 审 diff、merge_changes 合入你的工作区。" +
        "verify 设验收命令（如 npm test），下级每轮结束自动运行，不通过自动打回返工，通过才向你汇报。",
      inputSchema: {
        from_agent: z.string().describe("你的工号"),
        runtime: z.enum(Object.keys(SPAWN_RUNTIMES) as [SpawnRuntime, ...SpawnRuntime[]]),
        instructions: z.string().min(1).describe("下级的岗位职责（每轮都会注入它的提示词）"),
        name: z.string().max(64).optional().describe("工号，缺省自动生成"),
        role: z.string().max(64).optional().describe("职位名（不存在则新建），同岗共享知识"),
        workspace: z.string().optional().describe("工作目录，缺省沿用你的"),
        writable: z.boolean().optional().describe("是否可写工作区；只读上级派生不出可写下级"),
        isolate: z.boolean().optional().describe("可写下级是否用独立 worktree，默认 true（不在 git 仓库时自动共用目录）"),
        verify: VERIFY_SCHEMA,
      },
    },
    async (args) => {
      const result = office.team.spawn({
        parentName: args.from_agent,
        runtime: args.runtime,
        instructions: args.instructions,
        name: args.name,
        role: args.role,
        workspace: args.workspace,
        writable: args.writable,
        verify: toVerify(args.verify),
      });
      if (!result.ok) return text({ ok: false, error: result.error });
      const workspace =
        args.isolate === false ? null : await office.team.isolate(result.agent.id);
      const agent = office.store.getAgentById(result.agent.id) ?? result.agent;
      return text({
        ok: true,
        agent: { name: agent.name, kind: agent.kind, workspace: agent.workspace },
        ...(workspace ? { isolation: workspace.note } : {}),
        next: `用 assign_agent(from_agent="${args.from_agent}", agent="${agent.name}", task=...) 派活`,
      });
    },
  );

  server.registerTool(
    "review_changes",
    {
      title: "审查下级改动",
      description: "查看在独立 worktree 里干活的下级相对分叉点的全部改动（文件列表、diff 统计、补丁）。只对你上级链之下的成员有效。",
      inputSchema: {
        from_agent: z.string().describe("你的工号"),
        agent: z.string().describe("下级工号"),
        max_chars: z.number().int().min(1000).max(200_000).optional().describe("补丁最多返回多少字符，默认 20000"),
      },
    },
    async (args) => {
      const result = await office.team.changes(args.from_agent, args.agent, args.max_chars);
      if (!result.ok) return text({ ok: false, error: result.error });
      return text(result);
    },
  );

  server.registerTool(
    "merge_changes",
    {
      title: "合并下级改动",
      description:
        "把下级独立 worktree 里的改动应用到你派生它时的工作区（只改工作树，不提交，提交由老板决定）。" +
        "mode=apply（默认）冲突时一个文件都不动；mode=threeway 尽量合并、冲突处留标记由你解决。下级须空闲。",
      inputSchema: {
        from_agent: z.string().describe("你的工号"),
        agent: z.string().describe("下级工号"),
        mode: z.enum(["apply", "threeway"]).optional(),
      },
    },
    async (args) => {
      const result = await office.team.merge(args.from_agent, args.agent, args.mode ?? "apply");
      if (!result.ok) return text({ ok: false, error: result.error });
      return text(result);
    },
  );

  server.registerTool(
    "assign_agent",
    {
      title: "给下级派活",
      description:
        "给你的下级派一个任务（自动建任务卡并唤醒它）。只对你上级链之下的成员有效；对平级同事请用 send_message 商量。",
      inputSchema: {
        from_agent: z.string().describe("你的工号"),
        agent: z.string().describe("下级工号"),
        task: z.string().min(1).describe("自包含的任务说明"),
        acceptance: z.string().optional().describe("验收标准（下级会对照自检）"),
        verify: VERIFY_SCHEMA,
      },
    },
    async (args) => {
      const result = office.team.assign({
        fromName: args.from_agent,
        targetName: args.agent,
        task: args.task,
        acceptance: args.acceptance,
        verify: toVerify(args.verify),
      });
      if (!result.ok) return text({ ok: false, error: result.error });
      const hint =
        result.routed === "inbox"
          ? "对方当前不是自动驱动（人工/暂停或只能收件箱），指令已进它的收件箱"
          : "对方已被唤醒执行，可用 wait_agents 等待";
      return text({ ok: true, taskId: result.taskId, delivery: result.routed, hint });
    },
  );

  server.registerTool(
    "team_status",
    {
      title: "查看编队状态",
      description:
        "查看你的直属下级（含下下级）：在忙还是空闲、驱动能力与模式、当前活动、未读数、最新汇报摘要。老板视角返回全部顶层成员。",
      inputSchema: {
        from_agent: z.string().describe("你的工号"),
      },
    },
    async (args) => {
      const result = office.team.status(args.from_agent);
      if (!result.ok) return text({ ok: false, error: result.error });
      return text({ ok: true, team: result.team });
    },
  );

  server.registerTool(
    "wait_agents",
    {
      title: "等待下级完成",
      description:
        "阻塞等待指定成员空闲（全部或任一），返回各自状态与最新汇报。超时不报错，返回 done=false，可再次调用。",
      inputSchema: {
        agents: z.array(z.string()).min(1).describe("要等待的工号列表"),
        until: z.enum(["all", "any"]).optional().describe("all 全部空闲 / any 任一空闲，默认 all"),
        timeout_sec: z.number().int().min(1).max(600).optional().describe("超时秒数，默认 120"),
      },
    },
    async (args) => {
      const result = await office.team.wait({
        names: args.agents,
        until: args.until ?? "all",
        timeoutSec: args.timeout_sec ?? 120,
      });
      if (!result.ok) return text({ ok: false, error: result.error });
      return text(result);
    },
  );

  server.registerTool(
    "read_agent_io",
    {
      title: "读取成员输入输出",
      description:
        "读取任一成员最近的对话历史（收到的指令、终端输出、最终回复）。默认每条截断成摘要以保护你的上下文，需要全文时 full=true。",
      inputSchema: {
        agent: z.string().describe("目标工号"),
        limit: z.number().int().min(1).max(200).optional().describe("条数，默认 20"),
        full: z.boolean().optional().describe("是否返回全文"),
      },
    },
    async (args) => {
      const result = office.team.readIo(args.agent, args.limit ?? 20, args.full ?? false);
      if (!result.ok) return text({ ok: false, error: result.error });
      return text(result);
    },
  );

  server.registerTool(
    "set_agent_mode",
    {
      title: "切换下级驱动模式",
      description:
        "auto 自动执行上级指令；human 人工接管（指令只进收件箱，人在终端里操作）；paused 暂停。切回 auto 时积压未读会合并补派。",
      inputSchema: {
        from_agent: z.string().describe("你的工号"),
        agent: z.string().describe("下级工号"),
        mode: z.enum(["auto", "human", "paused"]),
      },
    },
    async (args) => {
      const result = office.team.setDriveMode(args.from_agent, args.agent, args.mode);
      if (!result.ok) return text({ ok: false, error: result.error });
      return text({ ok: true, agent: result.agent.name, mode: result.agent.driveMode });
    },
  );

  server.registerTool(
    "stop_agent",
    {
      title: "打断或遣散下级",
      description:
        "interrupt 打断下级当前这一轮（托管进程终止 / 终端发 Esc）；dismiss 遣散托管下级（归档，历史保留，其下级挂回你名下；" +
        "独立 worktree 随之收回，未合并的改动快照保留在它的分支上）。",
      inputSchema: {
        from_agent: z.string().describe("你的工号"),
        agent: z.string().describe("下级工号"),
        action: z.enum(["interrupt", "dismiss"]),
      },
    },
    async (args) => {
      const result = office.team.stop({
        fromName: args.from_agent,
        targetName: args.agent,
        action: args.action,
      });
      if (!result.ok) return text({ ok: false, error: result.error });
      if (args.action !== "dismiss") return text(result);
      const target = office.store.getAgentByName(args.agent);
      const workspace = target ? await office.team.releaseWorkspace(target.id) : null;
      return text(workspace ? { ...result, workspace } : result);
    },
  );

  if (deps.deepseek) {
    const getDeepSeek = deps.deepseek;
    server.registerTool(
      "deepseek_delegate",
      {
        title: "批量委派给 DeepSeek",
        description:
          "把一批独立的简单子任务并发委派给 DeepSeek 执行并返回结果。适用：批量翻译/摘要/抽取/分类/生成注释或测试初稿/机械性代码转换等。" +
          "DeepSeek 看不到对话上下文，prompt 必须自包含；用 files 传入需要的文件、用 output_path 直接写结果文件以节省你的上下文。费用计入模型网关流水。",
        inputSchema: {
          from_agent: z.string().optional().describe("你的工号（费用记到你的工位上）"),
          label: z.string().optional().describe("这批任务的一句话说明"),
          system: z.string().optional().describe("所有任务共享的系统提示（角色、规则、输出格式）"),
          tasks: z
            .array(
              z.object({
                id: z.string().optional().describe("任务标识，便于对应结果"),
                prompt: z.string().describe("自包含的任务指令"),
                system: z.string().optional().describe("该任务额外的系统提示"),
                files: z.array(z.string()).optional().describe("附加到 prompt 的文件路径（中枢读取）"),
                output_path: z.string().optional().describe("若设置，结果直接写入该文件，返回中只给摘要"),
              }),
            )
            .min(1)
            .describe("子任务列表，彼此独立并发执行"),
          json: z.boolean().optional().describe('要求输出 JSON 对象（prompt 中需包含 "json" 字样）'),
          thinking: z.boolean().optional().describe("是否开启思考模式（默认关闭）"),
          max_tokens: z.number().int().optional().describe("单任务最大输出 tokens"),
          concurrency: z.number().int().optional().describe("并发数"),
          cwd: z.string().optional().describe("解析相对路径的基准目录，建议传当前项目绝对路径"),
        },
      },
      async (args) => {
        const agentId = args.from_agent ? (office.store.getAgentByName(args.from_agent)?.id ?? null) : null;
        try {
          const { batch, results } = await delegate(getDeepSeek(), office.store, { ...args, agentId });
          const out = formatDelegateResults(batch, results, deps.resultsDir ?? "results");
          return { ...text(out.text), isError: out.isError };
        } catch (error) {
          return { ...text(error instanceof Error ? error.message : String(error)), isError: true };
        }
      },
    );
  }

  return server;
}
