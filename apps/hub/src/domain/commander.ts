// 指挥台：老板只跟一位指挥官对话，指挥官用编队工具组建团队干活。
// 对话历史由办公室统一保存（不依赖各家 CLI 的会话格式），所以可以换模型接管：
// 托管工位原地换运行时；手工会话则新建一位指挥官继承它的历史。
import { AGENT_KIND_LABELS, COMMANDER_RUNTIME_LABELS, type AgentCard, type CommanderRuntime } from "@agent-office/protocol";
import { shortId, uuid } from "../util.js";
import type { OfficeService } from "./office.js";
import { SPAWN_RUNTIMES } from "./team.js";

type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };

export const COMMANDER_ROLE = "指挥官";

export const COMMANDER_INSTRUCTIONS = [
  "你是老板在指挥台上的指挥官：老板只跟你对话，你负责把目标拆解并带团队完成。",
  "简单的事自己直接做；需要并行或专长时，用办公室 MCP 工具组建编队：",
  "spawn_agent 派生下级（runtime 可选 codex / claude / dsh / deepseek / deepseek-code 等，便宜批量活优先 dsh 或 deepseek）→ assign_agent 派活 → wait_agents 等待 → read_agent_io 抽查 → stop_agent 遣散空闲下级；",
  "team_status 看全队状态，deepseek_delegate 外包独立的小批量文本任务。",
  "改代码的下级设 writable=true：在 git 仓库里它会进独立 worktree，彼此不冲突；派活时用 verify 给验收命令（如 npm test），不通过会自动打回，通过才汇报给你。",
  "下级完成后先 review_changes 审 diff，满意再 merge_changes 合入你的工作区（只改工作树，不提交——提交由老板决定），然后 stop_agent(dismiss) 遣散。",
  "下级完成后会自动向你汇报。不要 @下级 发「收到/验收通过」之类的确认——那会唤醒它白跑一轮；验收完不再需要就 stop_agent，需要返工就直接 assign_agent。",
  "最后给老板一份简洁的结论：做了什么、结果在哪、还有什么风险或待定事项。",
].join("\n");

/** 接管时注入的历史上限（字符） */
const TRANSCRIPT_LIMIT = 12_000;

/** 把办公室历史流水整理成可读对话：指令 / 用户 / 回复；跳过工具与系统噪音 */
export function buildTranscript(lines: Array<{ kind: string; text: string }>, limit = TRANSCRIPT_LIMIT): string {
  const out: string[] = [];
  for (const line of lines) {
    const text = line.text.trim();
    if (!text) continue;
    let entry: string | null = null;
    if (line.kind === "cmd") entry = `【指令】${text.replace(/^→\s*/, "").replace(/^❯\s*/, "")}`;
    else if (line.kind === "prompt") entry = `【用户】${text}`;
    else if (line.kind === "out" || line.kind === "final") entry = `【回复】${text}`;
    if (entry && out.at(-1) !== entry) out.push(entry);
  }
  // 从最新往前取，保证最近的上下文完整
  const picked: string[] = [];
  let size = 0;
  for (let i = out.length - 1; i >= 0; i--) {
    if (size + out[i].length > limit) {
      picked.unshift("……（更早的记录已省略）");
      break;
    }
    picked.unshift(out[i]);
    size += out[i].length + 1;
  }
  return picked.join("\n");
}

export class CommanderService {
  constructor(private readonly office: OfficeService) {}

  private get store() {
    return this.office.store;
  }

  list(): AgentCard[] {
    return this.store
      .listAgents()
      .filter((a) => (a.meta as { commander?: boolean }).commander && a.status !== "archived");
  }

  private uniqueName(base: string): string {
    return this.store.getAgentByName(base) ? `${base}-${shortId(uuid())}` : base;
  }

  create(input: {
    runtime: CommanderRuntime;
    name?: string;
    workspace?: string;
    model?: string;
    writable?: boolean;
    takeoverContext?: string;
  }): Result<{ agent: AgentCard }> {
    if (!SPAWN_RUNTIMES[input.runtime]) return { ok: false, error: `不支持的运行时：${input.runtime}` };
    const result = this.office.team.spawn({
      parentName: this.office.bossName(),
      runtime: input.runtime,
      name: this.uniqueName(input.name?.trim() || `指挥官-${input.runtime}`),
      role: COMMANDER_ROLE,
      instructions: COMMANDER_INSTRUCTIONS,
      workspace: input.workspace,
      writable: input.writable ?? true,
    });
    if (!result.ok) return result;
    this.store.updateAgentMeta(result.agent.id, {
      commander: true,
      ...(input.model?.trim() ? { modelChoice: input.model.trim() } : {}),
      ...(input.takeoverContext ? { takeoverContext: input.takeoverContext } : {}),
    });
    return { ok: true, agent: this.store.getAgentById(result.agent.id)! };
  }

  /**
   * 换模型接管 sourceId 的历史会话。
   * 托管工位：原地换运行时（工号、编队、历史连续），清掉旧运行时的会话凭证；
   * 手工会话（无法换它的 CLI）：新建一位指挥官继承它的历史与工作目录。
   */
  takeover(sourceId: string, input: { runtime: CommanderRuntime; model?: string }): Result<{ agent: AgentCard; inPlace: boolean }> {
    const source = this.store.getAgentById(sourceId);
    if (!source) return { ok: false, error: "成员不存在" };
    if (source.kind === "user" || source.kind === "supervisor") return { ok: false, error: "老板和主管不能被接管" };
    if (source.status === "busy" || !this.office.isIdle(source.id)) {
      return { ok: false, error: `「${source.name}」还在执行中，先停止或等它空闲再接管` };
    }
    const spec = SPAWN_RUNTIMES[input.runtime];
    if (!spec) return { ok: false, error: `不支持的运行时：${input.runtime}` };
    const fromLabel = `${AGENT_KIND_LABELS[source.kind] ?? source.kind}${
      (source.meta as { model?: string }).model ? ` · ${(source.meta as { model?: string }).model}` : ""
    }`;
    const transcript = buildTranscript(this.store.listHistory(source.id, { limit: 400 }));
    const context = [
      `【会话接管】你接管了此前由「${fromLabel}」进行的会话（工号 ${source.name}）。`,
      "下面是之前的对话记录（按时间顺序，可能有截断）。把它当作你自己的上下文继续工作，不要重复已完成的步骤：",
      "-----",
      transcript || "（没有可用的历史记录）",
      "-----",
    ].join("\n");

    if (source.kind.endsWith("-managed")) {
      this.store.updateAgentKind(source.id, spec.kind);
      this.store.updateAgentMeta(source.id, {
        // 旧运行时的会话凭证与自报模型全部作废
        sessionId: undefined,
        threadId: undefined,
        dshSessionId: undefined,
        cursorAgentId: undefined,
        provider: undefined,
        model: undefined,
        ...spec.meta,
        modelChoice: input.model?.trim() || undefined,
        takeoverContext: context,
      });
      this.office.terminals.push(source.id, `—— 由 ${fromLabel} 换为 ${COMMANDER_RUNTIME_LABELS[input.runtime]} 接管，历史已带入下一轮 ——`, "info");
      this.office.event({ type: "run", agentId: source.id, text: `换模型接管：${fromLabel} → ${input.runtime}` });
      this.office.bus.publish({ type: "agent", payload: { agentId: source.id } });
      return { ok: true, agent: this.store.getAgentById(source.id)!, inPlace: true };
    }

    const created = this.create({
      runtime: input.runtime,
      name: `${source.name}-接管`,
      workspace: source.workspace ?? undefined,
      model: input.model,
      takeoverContext: context,
    });
    if (!created.ok) return created;
    this.office.event({
      type: "join",
      agentId: created.agent.id,
      text: `「${created.agent.name}」（${input.runtime}）接管了「${source.name}」的历史会话`,
    });
    return { ok: true, agent: created.agent, inPlace: false };
  }
}
