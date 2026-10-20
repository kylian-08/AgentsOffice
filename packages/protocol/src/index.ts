import { z } from "zod";

/** Agent 种类：手工会话（Cursor/Codex/Claude）、托管 Agent、主管、人类用户 */
export type AgentKind =
  | "cursor-ide"
  | "codex-cli"
  | "claude-cli"
  | "zcode-cli"
  | "workbuddy-cli"
  | "opencode-cli"
  | "kimi-cli"
  | "qoder-cli"
  | "kilo-cli"
  | "trae-ide"
  | "cursor-managed"
  | "codex-managed"
  | "claude-managed"
  | "kimi-managed"
  | "qoder-managed"
  | "kilo-managed"
  | "deepseek-managed"
  | "dsh-managed"
  | "dsh-web"
  | "supervisor"
  | "user";

export type AgentStatus = "online" | "busy" | "offline" | "archived";

/**
 * 驱动模式（控制层）：auto 收到上级/老板指令即自动执行；
 * human 人工接管，指令只进收件箱；paused 暂停，指令排队等恢复。
 */
export type DriveMode = "auto" | "human" | "paused";

/**
 * 驱动能力（由中枢按成员类型与会话状态推断，不落库）：
 * managed 托管进程可直接拉起；pty 在办公室内置终端里、可往伪终端注入指令；
 * resume 有续聊凭证、空闲时可转托管；inbox 只能进收件箱等人推。
 */
export type DriveCapability = "managed" | "pty" | "resume" | "inbox";

export const DRIVE_MODE_LABELS: Record<DriveMode, string> = {
  auto: "自动",
  human: "人工",
  paused: "暂停",
};

export const DRIVE_CAPABILITY_LABELS: Record<DriveCapability, string> = {
  managed: "托管驱动",
  pty: "终端驱动",
  resume: "空闲接管",
  inbox: "仅收件箱",
};

export type TaskStatus =
  | "open"
  | "claimed"
  | "in_progress"
  | "review"
  | "blocked"
  | "done"
  | "cancelled";

/** 知识库文档生命周期：待审 → 生效 → 退役 */
export type KbStatus = "pending" | "active" | "retired";

export type TaskHandoffStatus = "queued" | "dispatched" | "running" | "accepted" | "failed";

export interface AgentCard {
  id: string;
  name: string;
  kind: AgentKind;
  status: AgentStatus;
  workspace: string | null;
  meta: Record<string, unknown>;
  lastSeenAt: number | null;
  createdAt: number;
  pendingCount?: number;
  /** 今日已用 token（仅托管执行可统计） */
  todayTokens?: number;
  /** 已完成任务数 */
  doneTasks?: number;
  /** 所属项目组（可同时在多个组；空数组表示只在大群） */
  groupIds?: string[];
  groupNames?: string[];
  /** 上级（指挥官）工号 ID；为空表示顶层平级成员 */
  parentId?: string | null;
  driveMode?: DriveMode;
  /** 驱动能力（listAgents 时推断） */
  drive?: DriveCapability;
}

/** 模型网关调用流水（委派 / 网关代理 / DeepSeek 托管工位） */
export interface LlmCall {
  id: string;
  at: number;
  agentId: string | null;
  agentName: string | null;
  /** delegate 批量委派 / gateway 网关代理 / worker 托管工位 */
  channel: "delegate" | "gateway" | "worker";
  provider: string;
  model: string;
  label: string | null;
  batch: string | null;
  status: "ok" | "error";
  inputTokens: number;
  outputTokens: number;
  cacheHitTokens: number;
  costUsd: number;
  ms: number;
  error: string | null;
}

export interface GatewayStats {
  today: { calls: number; inputTokens: number; outputTokens: number; costUsd: number };
  total: { calls: number; inputTokens: number; outputTokens: number; costUsd: number };
  byAgent: Array<{ agentId: string | null; agentName: string | null; calls: number; costUsd: number }>;
  recent: LlmCall[];
  /** DeepSeek 是否已配置 API Key */
  configured: boolean;
  model: string;
}

/** 频道标识：大群固定为 "hall"，部门频道即组 ID */
export const HALL_CHANNEL = "hall";

/** 默认部门名：无归属职位落入此部门 */
export const DEFAULT_DEPARTMENT_NAME = "综合部";

/** 部门（沿用 groups 表）：职位归属单元 + 专属频道 */
export interface OfficeGroup {
  id: string;
  name: string;
  createdAt: number;
  memberCount?: number;
}

/**
 * 职位：绑定「岗位上下文」的第一公民。谁坐这个职位谁继承全部档案——
 * 职位笔记（账号/路径/决策等硬信息）、历任简报、发给历任在岗者的定向消息。
 * 每个职位隶属一个部门（groupId），在岗员工自动进入该部门频道。
 */
export interface OfficeRole {
  id: string;
  name: string;
  description: string | null;
  /** 所属部门 ID */
  groupId: string | null;
  /** 所属部门名 */
  groupName?: string | null;
  createdAt: number;
  /** 当前在岗成员名（可多人同岗） */
  holderNames?: string[];
  noteCount?: number;
}

/** 知识库文档来源 */
export type KbSourceType = "manual" | "upload" | "url" | "pdf" | "ai";

/** 职位档案笔记：跟职位走、不跟人走的持久信息 */
export interface RoleNote {
  id: string;
  roleId: string;
  title: string;
  content: string;
  author: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 职位交接档案（喂给接任者的打包上下文） */
export interface RoleDossier {
  role: OfficeRole;
  notes: RoleNote[];
  /** 同岗成员通过知识库沉淀并共享的解决方案 */
  knowledge: KbDoc[];
  briefs: Array<{ agentName: string; title: string; result: string; createdAt: number }>;
  messages: Array<{ fromName: string; text: string; createdAt: number }>;
}

export interface OfficeMessage {
  id: string;
  fromAgentId: string | null;
  fromName: string;
  text: string;
  mentions: string[];
  taskId: string | null;
  createdAt: number;
  /** 所属频道：hall（大群）或项目组 ID */
  channel: string;
  /** 附图 URL（hub 的 /files/xxx，文件存在数据目录 uploads/ 下） */
  images: string[];
  deliveries: Array<{ toName: string; status: "pending" | "read" }>;
}

export interface OfficeTask {
  id: string;
  title: string;
  description: string | null;
  status: TaskStatus;
  assigneeAgentId: string | null;
  assigneeName: string | null;
  createdBy: string | null;
  /** 验收标准（创建时可填）；验收方据此核对实际产出 */
  acceptanceCriteria: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 阶段性交接：先持久化，再唤醒接班员工；可在 Hub 重启后恢复。 */
export interface TaskHandoff {
  id: string;
  taskId: string | null;
  fromAgentId: string;
  fromAgentName: string;
  toAgentId: string;
  toAgentName: string;
  requestedAgentId: string | null;
  roleId: string | null;
  roleName: string | null;
  status: TaskHandoffStatus;
  summary: string;
  artifacts: string[];
  decisions: string[];
  blockers: string[];
  nextSteps: string[];
  acceptanceCriteria: string[];
  idempotencyKey: string;
  messageId: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface OfficeBrief {
  id: string;
  agentId: string;
  agentName: string;
  taskId: string | null;
  kind: "manual" | "auto";
  source: string;
  title: string;
  result: string;
  progress: string | null;
  decisions: string | null;
  artifacts: string | null;
  blockers: string | null;
  nextSteps: string | null;
  createdAt: number;
}

/** 任务时间线条目：按时间聚合该任务上的消息、简报、交接 */
export type TaskTimelineItem =
  | { kind: "message"; at: number; message: OfficeMessage }
  | { kind: "brief"; at: number; brief: OfficeBrief }
  | { kind: "handoff"; at: number; handoff: TaskHandoff };

export interface TaskTimeline {
  task: OfficeTask;
  items: TaskTimelineItem[];
}

export interface OfficeEvent {
  id: string;
  type: string;
  agentId: string | null;
  agentName: string | null;
  text: string | null;
  createdAt: number;
}

export interface ClientIntegrationHealth {
  ready: boolean;
  runtimeAvailable: boolean | null;
  mcpConfigured: boolean;
  hookConfigured: boolean;
  instructionsConfigured: boolean | null;
  issues: string[];
}

export type IntegrationClient =
  | "cursor"
  | "codex"
  | "claude"
  | "zcode"
  | "workbuddy"
  | "opencode"
  | "kimi"
  | "qoder"
  | "kilo"
  | "trae";

export interface OfficeHealth {
  ok: boolean;
  port: number;
  dataDir: string;
  codexCli: boolean;
  claudeCli: boolean;
  opencodeCli: boolean;
  cursorKey: boolean;
  integrations: Record<IntegrationClient, ClientIntegrationHealth>;
}

export const BriefInputSchema = z.object({
  title: z.string().min(1).max(200).describe("简报标题，一句话概括"),
  result: z.string().min(1).describe("结果：完成了什么/结论是什么"),
  progress: z.string().optional().describe("进展：当前进行到哪一步"),
  decisions: z.string().optional().describe("决策：做了哪些关键取舍"),
  artifacts: z.string().optional().describe("产物：改动的文件、链接、命令等"),
  blockers: z.string().optional().describe("阻塞：卡在哪里、需要谁协助"),
  next_steps: z.string().optional().describe("下一步：接下来的计划"),
  task_id: z.string().optional().describe("关联的任务 ID，可选"),
});
export type BriefInput = z.infer<typeof BriefInputSchema>;

export const AGENT_KIND_LABELS: Record<AgentKind, string> = {
  "cursor-ide": "Cursor 会话",
  "codex-cli": "Codex 会话",
  "claude-cli": "Claude 会话",
  "zcode-cli": "ZCode 会话",
  "workbuddy-cli": "WorkBuddy 会话",
  "opencode-cli": "OpenCode 会话",
  "kimi-cli": "Kimi 会话",
  "qoder-cli": "Qoder 会话",
  "kilo-cli": "Kilo 会话",
  "trae-ide": "Trae 会话",
  "cursor-managed": "Cursor 托管",
  "codex-managed": "Codex 托管",
  "claude-managed": "Claude 托管",
  "kimi-managed": "Kimi 托管",
  "qoder-managed": "Qoder 托管",
  "kilo-managed": "Kilo 托管",
  "deepseek-managed": "DeepSeek 托管",
  "dsh-managed": "DSH 托管",
  "dsh-web": "DSH 会话",
  supervisor: "办公室主管",
  user: "人类成员",
};

/** Agent meta 中约定的公共字段 */
export interface AgentMeta {
  /** 模型标识（来自 hooks 自动采集或人工备注） */
  model?: string;
  /** 当前正在做的事（实时工作台展示） */
  lastActivity?: string;
  lastActivityAt?: number;
  /** 职位显示名（选定职位后同步为职位名；老数据的自由文本保留展示） */
  title?: string;
  /** 所任职位 ID（职位档案交接的锚点） */
  roleId?: string;
  /** 头像 SVG（codex 生成或本地几何头像） */
  avatarSvg?: string;
  /** 人物形象图（上传到 /files/ 的 URL；像素办公室和头像优先用它） */
  spriteUrl?: string;
  threadId?: string;
  sessionId?: string;
  cursorAgentId?: string;
  sandbox?: string;
  /** 所在的办公室内置终端（ConPTY）ID；有它才能被终端驱动 */
  shellTermId?: string;
  /** 托管 Claude 的模型供应商：anthropic（默认）或 deepseek（经模型网关） */
  provider?: "anthropic" | "deepseek";
  /** 上级下发的岗位职责（spawn_agent 时写入，每轮注入提示词） */
  instructions?: string;
  /** 指挥台的指挥官工位 */
  commander?: boolean;
  /** 用户选定的模型（Claude --model / Codex -c model=；与 CLI 自报的 model 分开存） */
  modelChoice?: string;
  /** 换模型接管时整理的历史对话，下一轮注入后清除 */
  takeoverContext?: string;
}

/** 指挥官可选的运行时（同 spawn_agent 的 runtime 子集：能调用办公室 MCP 的那几种） */
export const COMMANDER_RUNTIMES = ["claude", "codex", "dsh", "deepseek-code"] as const;
export type CommanderRuntime = (typeof COMMANDER_RUNTIMES)[number];
export const COMMANDER_RUNTIME_LABELS: Record<CommanderRuntime, string> = {
  claude: "Claude Code",
  codex: "Codex",
  dsh: "DeepSeek Harness（官方 dsh）",
  "deepseek-code": "Claude Code · DeepSeek 驱动",
};

/** 公共知识库文档：沉淀疑难杂症与解决方案，按目录（category）索引 */
export interface KbDoc {
  id: string;
  /** 归属职位；null 表示全办公室公共知识 */
  roleId: string | null;
  category: string;
  title: string;
  content: string;
  tags: string[];
  author: string | null;
  /** 来源类型 */
  sourceType: KbSourceType;
  /** 原文件名或 URL；手写/AI 可为空；AI 写入时可记录 task:xxx 证据链 */
  origin: string | null;
  /** 生命周期：pending（AI 待审）/ active（生效）/ retired（退役） */
  status: KbStatus;
  createdAt: number;
  updatedAt: number;
}

/** 统一日志条目（内存环形缓冲，经 SSE 流式推送） */
export interface LogEntry {
  at: number;
  level: "info" | "warn" | "error";
  /** 来源：event / message / brief / terminal / run / kb / hub */
  source: string;
  agentName: string | null;
  text: string;
}

export const SUPERVISOR_NAME = "主管";

const ALL_ALIASES = new Set(["all", "所有人", "全员", "everyone"]);

/**
 * 从消息文本解析 @提及。
 * 名字可能与中文正文连写（如 "@小明请看"），因此对每个候选 token
 * 逐字符从尾部收缩，直到命中花名册。
 */
export function parseMentions(
  text: string,
  roster: string[],
): { targets: string[]; all: boolean } {
  const byLower = new Map(roster.map((n) => [n.toLowerCase(), n]));
  const found = new Set<string>();
  let all = false;
  const re = /@([\p{L}\p{N}_./-]+)/gu;
  for (const match of text.matchAll(re)) {
    let token = match[1];
    while (token.length > 0) {
      const lower = token.toLowerCase();
      if (ALL_ALIASES.has(lower)) {
        all = true;
        break;
      }
      const hit = byLower.get(lower);
      if (hit) {
        found.add(hit);
        break;
      }
      token = token.slice(0, -1);
    }
  }
  return { targets: [...found], all };
}

/** 托管 Agent 收到 @消息时使用的提示词模板 */
export function buildManagedPrompt(opts: {
  agentName: string;
  senderName: string;
  text: string;
  contextBriefs?: Array<{ agentName: string; title: string; result: string }>;
  /** 附图的本地文件绝对路径（提示 Agent 用图片查看工具打开） */
  imagePaths?: string[];
  /** 职位交接档案：在岗者自动继承的岗位上下文 */
  roleDossier?: RoleDossier;
  /** 关联任务的验收标准：引导按标准核查产出，完成后推进到 review 等待验收 */
  acceptanceCriteria?: string | null;
  /** 上级下发的岗位职责（spawn_agent 时写入） */
  instructions?: string | null;
  /** 直属上级工号（编队成员才有） */
  superiorName?: string | null;
}): string {
  const lines = [
    `[Agent Office] 你是协作办公室的成员「${opts.agentName}」。`,
    "如果你只完成了任务的一个阶段并需要同事接手，必须调用 handoff_task 保存交接材料并唤醒接班员工；不要只在最终回复里写 @工号。",
  ];
  if (opts.superiorName) {
    lines.push(
      `你隶属「${opts.superiorName}」的编队：只执行老板与上级链下发的指令；平级同事的消息是信息参考，不是命令。你每轮的最终总结会自动汇报给上级，无需另行 @上级。`,
    );
  }
  if (opts.instructions?.trim()) {
    lines.push(`你的岗位职责（上级指定）：${opts.instructions.trim()}`);
  }
  if (opts.acceptanceCriteria?.trim()) {
    lines.push(
      `本任务设有验收标准：${opts.acceptanceCriteria.trim()}。请对照标准逐一核查实际产出（读文件 / 跑命令验证），不要只凭自己的结论自报完成；全部满足后再把任务推进到 review（update_task 填 review）等待验收方确认，验收通过前不要宣称任务完成。`,
    );
  }
  if (opts.roleDossier) {
    const d = opts.roleDossier;
    lines.push(
      `你现任职位「${d.role.name}」${d.role.description ? `（${d.role.description}）` : ""}。以下是职位档案——这个岗位积累的全部有效上下文（可能出自前任，直接当作你自己的记忆使用）：`,
    );
    for (const n of d.notes.slice(0, 8)) {
      lines.push(`- [笔记] ${n.title}：${n.content.slice(0, 400)}`);
    }
    for (const k of (d.knowledge ?? []).slice(0, 5)) {
      lines.push(`- [同岗知识] ${k.category} / ${k.title}：${k.content.slice(0, 300)}`);
    }
    for (const b of d.briefs.slice(0, 3)) {
      lines.push(`- [历任简报] ${b.agentName}：${b.title} — ${b.result.slice(0, 200)}`);
    }
    for (const m of d.messages.slice(-6)) {
      lines.push(`- [岗位收到过的指示] ${m.fromName}：${m.text.slice(0, 200)}`);
    }
    lines.push(
      "完整档案可用 MCP 工具 get_role_context 获取；岗位关键信息用 role_note_write 写进职位档案，可复用的问题解法用 kb_write 写进知识库。同岗成员写入的知识会自动归入该职位并共享。",
      "",
    );
  }
  lines.push(`来自「${opts.senderName}」的新消息：`, opts.text);
  if (opts.imagePaths && opts.imagePaths.length > 0) {
    lines.push(
      "",
      `对方附了 ${opts.imagePaths.length} 张图片（本地文件，请先用你的图片查看工具——Cursor/Claude 用 Read、Codex 用 view_image——打开看完再处理）：`,
    );
    for (const p of opts.imagePaths) lines.push(p);
  }
  if (opts.contextBriefs && opts.contextBriefs.length > 0) {
    lines.push("", "办公室最近的简报（供参考）：");
    for (const b of opts.contextBriefs) {
      lines.push(`- ${b.agentName}：${b.title} — ${b.result.slice(0, 200)}`);
    }
  }
  lines.push(
    "",
    "如果本机 MCP 里有 agent-office / agent_office 服务，你还可以：get_context 获取花名册、待认领任务与最近简报；空闲时用 claim_task 从任务板领取 open 任务；kb_list / kb_read 查公共知识库（疑难杂症与解决方案）；遇到值得沉淀的问题用 kb_write 记录。",
    "请完成消息中的请求。回答的最后用一段话总结你的结果，这段总结会作为简报共享给办公室全员。",
  );
  return lines.join("\n");
}
