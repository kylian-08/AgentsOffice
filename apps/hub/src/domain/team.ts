import type { AgentCard, AgentKind, BriefInput, DriveMode } from "@agent-office/protocol";
import { shortId, truncate, uuid } from "../util.js";
import type { OfficeService } from "./office.js";
import type { VerifySpec } from "./verify.js";
import { applyChanges, collectChanges, createWorktree, removeWorktree, type WorktreeInfo } from "./worktree.js";

/** 成员当前在用的独立工作区（已收回的不算） */
export function worktreeOf(agent: AgentCard): WorktreeInfo | null {
  const wt = (agent.meta as { worktree?: WorktreeInfo & { removed?: boolean } }).worktree;
  return wt && !wt.removed ? wt : null;
}

function normalizeVerify(v: VerifySpec | undefined): VerifySpec | null {
  const command = v?.command?.trim();
  if (!command) return null;
  return {
    command,
    retries: Math.min(Math.max(v?.retries ?? 2, 0), 5),
    timeoutSec: Math.min(Math.max(v?.timeoutSec ?? 300, 10), 1800),
  };
}

/** 指挥层级最多几层（顶层成员为第 0 层） */
export const MAX_TEAM_DEPTH = 3;
/** 每位指挥官最多直属下级数 */
export const MAX_CHILDREN = 8;

/** spawn_agent 可选的运行时 → 托管工位类型 + meta */
export const SPAWN_RUNTIMES = {
  codex: { kind: "codex-managed", meta: {} },
  claude: { kind: "claude-managed", meta: {} },
  "deepseek-code": { kind: "claude-managed", meta: { provider: "deepseek" } },
  deepseek: { kind: "deepseek-managed", meta: {} },
  dsh: { kind: "dsh-managed", meta: {} },
  kimi: { kind: "kimi-managed", meta: {} },
  qoder: { kind: "qoder-managed", meta: {} },
  kilo: { kind: "kilo-managed", meta: {} },
  cursor: { kind: "cursor-managed", meta: {} },
} as const satisfies Record<string, { kind: AgentKind; meta: Record<string, unknown> }>;

export type SpawnRuntime = keyof typeof SPAWN_RUNTIMES;

type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };

/**
 * 控制层（层级树）：谁能指挥谁、编队生命周期、自动汇报。
 * 通信层（平级 @ 消息、收件箱、知识库、简报）仍在 OfficeService，所有成员共享。
 */
export class TeamService {
  constructor(private readonly office: OfficeService) {}

  private get store() {
    return this.office.store;
  }

  /** 老板可控制所有人；Agent 只能控制自己上级链之下的成员 */
  canControl(caller: AgentCard, target: AgentCard): boolean {
    if (caller.kind === "user") return true;
    if (caller.id === target.id) return false;
    return this.store.ancestors(target.id).some((a) => a.id === caller.id);
  }

  /** 层级深度：顶层 0 */
  depth(agentId: string): number {
    return this.store.ancestors(agentId).length;
  }

  /**
   * 调整上级（拖动编队 / 移出编队）。只有老板能把已有成员挂到别人下面，
   * Agent 自己只能通过 spawn_agent 生出下级。拒绝成环与超深。
   */
  setParent(agentId: string, parentId: string | null): Result<{ agent: AgentCard }> {
    const agent = this.store.getAgentById(agentId);
    if (!agent) return { ok: false, error: "成员不存在" };
    if (agent.kind === "user" || agent.kind === "supervisor") {
      return { ok: false, error: "老板与主管席位不能编入队伍" };
    }
    if (parentId) {
      const parent = this.store.getAgentById(parentId);
      if (!parent) return { ok: false, error: "上级不存在" };
      if (parent.kind === "user" || parent.kind === "supervisor") {
        // 挂到老板名下 = 回到顶层
        parentId = null;
      } else {
        if (parent.id === agent.id) return { ok: false, error: "不能把成员挂到自己下面" };
        if (parent.status === "archived") return { ok: false, error: "上级已归档" };
        if (this.store.ancestors(parent.id).some((a) => a.id === agent.id)) {
          return { ok: false, error: "不能挂到自己的下级下面（会成环）" };
        }
        if (this.depth(parent.id) + 1 + this.subtreeHeight(agent.id) > MAX_TEAM_DEPTH) {
          return { ok: false, error: `编队最多 ${MAX_TEAM_DEPTH + 1} 层` };
        }
        if (this.store.listChildren(parent.id).length >= MAX_CHILDREN) {
          return { ok: false, error: `「${parent.name}」直属下级已满 ${MAX_CHILDREN} 位` };
        }
      }
    }
    this.store.setAgentParent(agent.id, parentId);
    const parentName = parentId ? this.store.getAgentById(parentId)?.name : null;
    this.office.event({
      type: "team",
      agentId: agent.id,
      text: parentName ? `「${agent.name}」编入「${parentName}」的队伍` : `「${agent.name}」回到顶层（平级）`,
    });
    this.office.bus.publish({ type: "agent", payload: { agentId: agent.id } });
    return { ok: true, agent: this.store.getAgentById(agent.id)! };
  }

  /** 子树高度（自己算 0） */
  private subtreeHeight(agentId: string, guard = 0): number {
    if (guard > MAX_TEAM_DEPTH + 2) return guard;
    const children = this.store.listChildren(agentId);
    if (children.length === 0) return 0;
    return 1 + Math.max(...children.map((c) => this.subtreeHeight(c.id, guard + 1)));
  }

  /** 切换驱动模式；恢复 auto 时把积压未读补派出去 */
  setDriveMode(callerName: string, targetName: string, mode: DriveMode): Result<{ agent: AgentCard }> {
    const resolved = this.resolvePair(callerName, targetName);
    if (!resolved.ok) return resolved;
    const { target } = resolved;
    this.store.setDriveMode(target.id, mode);
    this.office.event({
      type: "team",
      agentId: target.id,
      text: `「${target.name}」切换为${mode === "auto" ? "自动驱动" : mode === "human" ? "人工接管" : "暂停"}（by ${resolved.caller.name}）`,
    });
    if (mode === "auto") this.flushBacklog(target.id);
    this.office.bus.publish({ type: "agent", payload: { agentId: target.id } });
    return { ok: true, agent: this.store.getAgentById(target.id)! };
  }

  /** 人工/暂停期间积压的未读，恢复自动后合并成一轮派发 */
  private flushBacklog(agentId: string): void {
    const agent = this.store.getAgentById(agentId);
    if (!agent || (agent.drive !== "managed" && agent.drive !== "pty")) return;
    const pending = this.store.pendingMessagesFor(agentId);
    if (pending.length === 0) return;
    this.store.markDeliveriesRead(agentId);
    const backlog = pending.map((m) => `- ${m.fromName}：${m.text}`).join("\n");
    this.office.sendMessage({
      fromName: this.office.bossName(),
      text: `@${agent.name} 恢复自动驱动。暂停期间你收到以下消息，请逐条处理并汇报：\n${backlog}`,
      channel: pending[pending.length - 1].channel,
    });
  }

  /** 解析调用者与目标并校验控制权 */
  private resolvePair(
    callerName: string,
    targetName: string,
  ): Result<{ caller: AgentCard; target: AgentCard }> {
    const caller = this.store.getAgentByName(callerName);
    if (!caller) return { ok: false, error: `工号 ${callerName} 未登记，请先 register_agent` };
    const target = this.store.getAgentByName(targetName);
    if (!target) return { ok: false, error: `成员 ${targetName} 不存在` };
    if (!this.canControl(caller, target)) {
      return {
        ok: false,
        error: `「${caller.name}」不是「${target.name}」的上级，无权控制（平级成员请用 send_message 沟通）`,
      };
    }
    return { ok: true, caller, target };
  }

  /** 生出一个托管下级：职位、职责、工作目录、运行时由上级决定 */
  spawn(input: {
    parentName: string;
    runtime: SpawnRuntime;
    name?: string;
    role?: string;
    instructions: string;
    workspace?: string;
    writable?: boolean;
    verify?: VerifySpec;
  }): Result<{ agent: AgentCard }> {
    const parent = this.store.getAgentByName(input.parentName);
    if (!parent) return { ok: false, error: `工号 ${input.parentName} 未登记，请先 register_agent` };
    const spec = SPAWN_RUNTIMES[input.runtime];
    if (!spec) return { ok: false, error: `不支持的运行时：${input.runtime}` };
    const isBoss = parent.kind === "user";
    if (!isBoss) {
      if (this.depth(parent.id) + 1 > MAX_TEAM_DEPTH) {
        return { ok: false, error: `编队最多 ${MAX_TEAM_DEPTH + 1} 层，「${parent.name}」不能再往下派生` };
      }
      if (this.store.listChildren(parent.id).length >= MAX_CHILDREN) {
        return { ok: false, error: `直属下级已满 ${MAX_CHILDREN} 位，请先 stop_agent(action=dismiss) 遣散空闲下级` };
      }
    }
    const wanted = input.name?.trim() || `${isBoss ? "" : `${parent.name}-`}${input.runtime}-${shortId(uuid())}`;
    if (this.store.getAgentByName(wanted)) return { ok: false, error: `工号 ${wanted} 已被占用` };
    // 只读上级不能派生可写下级（权限只能往下收）
    const writable = Boolean(input.writable) && !this.isReadOnly(parent);
    const verify = normalizeVerify(input.verify);
    if (verify && this.isReadOnly(parent)) {
      return { ok: false, error: "只读上级不能设置验收命令（验收命令由中枢在下级工作区执行）" };
    }
    const agent = this.store.registerAgent({
      name: wanted,
      kind: spec.kind,
      workspace: input.workspace?.trim() || parent.workspace,
      status: "online",
      meta: {
        ...spec.meta,
        instructions: input.instructions.trim(),
        sandbox: writable ? "workspace-write" : "read-only",
        ...(verify ? { verify } : {}),
      },
    });
    if (!isBoss) this.store.setAgentParent(agent.id, parent.id);
    if (input.role?.trim()) {
      const role =
        this.store.listRoles().find((r) => r.name === input.role!.trim()) ??
        this.office.createRole(input.role.trim()).role ??
        null;
      if (role) this.office.assignRole(agent.id, role.id);
    }
    this.office.event({
      type: "join",
      agentId: agent.id,
      text: isBoss
        ? `老板创建托管下属「${agent.name}」（${input.runtime}）`
        : `「${parent.name}」派生下级「${agent.name}」（${input.runtime}${writable ? "，可写" : "，只读"}）`,
    });
    this.office.bus.publish({ type: "agent", payload: { agentId: agent.id } });
    return { ok: true, agent: this.store.getAgentById(agent.id)! };
  }

  /** 上级派活：建任务 + 以控制指令 @下级（会唤醒自动驱动的下级） */
  assign(input: {
    fromName: string;
    targetName: string;
    task: string;
    acceptance?: string;
    verify?: VerifySpec;
  }): Result<{ taskId: string; routed: string }> {
    const resolved = this.resolvePair(input.fromName, input.targetName);
    if (!resolved.ok) return resolved;
    const { caller, target } = resolved;
    const verify = normalizeVerify(input.verify);
    if (verify) {
      if (this.isReadOnly(caller)) return { ok: false, error: "只读上级不能设置验收命令" };
      this.store.updateAgentMeta(target.id, { verify, verifyAttempts: 0 });
    }
    const task = this.office.createTask({
      title: truncate(input.task.replaceAll(/\s+/g, " "), 80),
      description: input.task,
      createdBy: caller.name,
      assigneeName: target.name,
      acceptanceCriteria: input.acceptance ?? null,
    });
    const taskId = task.id;
    const lines = [`@${target.name} 【上级派活 #${taskId}】`, input.task];
    if (input.acceptance?.trim()) lines.push(`验收标准：${input.acceptance.trim()}`);
    if (verify) lines.push(`验收命令：\`${verify.command}\`（你这轮结束后系统会在你的工作区自动运行，不通过会打回）`);
    lines.push("完成后在最终回复里总结结果，系统会自动把总结汇报给上级。");
    const result = this.office.sendMessage({
      fromName: caller.name,
      text: lines.join("\n"),
      taskId,
    });
    const mode = result.routed.find((r) => r.name === target.name)?.mode ?? "inbox";
    return { ok: true, taskId, routed: mode };
  }

  /** 生命周期：interrupt 打断当前回合；dismiss 遣散（归档，历史保留） */
  stop(input: { fromName: string; targetName: string; action: "interrupt" | "dismiss" }): Result<{
    stopped: boolean;
  }> {
    const resolved = this.resolvePair(input.fromName, input.targetName);
    if (!resolved.ok) return resolved;
    const { caller, target } = resolved;
    const stopped = this.office.stopRun(target.id) || Boolean(this.office.pty?.interrupt(target.id));
    if (input.action === "dismiss") {
      if (!target.kind.endsWith("-managed")) {
        return { ok: false, error: "手工会话不能被遣散，只能移出编队（由老板在网页拖出）或切人工模式" };
      }
      // 下级的下级挂回调用者，避免孤儿
      for (const child of this.store.listChildren(target.id)) {
        this.store.setAgentParent(child.id, caller.kind === "user" ? null : caller.id);
      }
      this.store.setAgentStatusQuiet(target.id, "archived");
      this.office.event({
        type: "leave",
        agentId: target.id,
        text: `「${caller.name}」遣散了下级「${target.name}」（历史保留）`,
      });
      this.office.bus.publish({ type: "agent", payload: { agentId: target.id } });
    }
    return { ok: true, stopped };
  }

  /** 只读托管工位（手工会话与老板不受限） */
  private isReadOnly(agent: AgentCard): boolean {
    return agent.kind.endsWith("-managed") && (agent.meta as { sandbox?: string }).sandbox !== "workspace-write";
  }

  /**
   * 可写下级迁入独立 worktree（专属分支 office/<工号>），避免并行改同一目录互相覆盖。
   * 不在 git 仓库 / 仓库无提交 / 没配置存放目录时保持共用目录，返回原因。
   */
  async isolate(agentId: string): Promise<{ isolated: boolean; note: string }> {
    const agent = this.store.getAgentById(agentId);
    const root = this.office.worktreeRoot;
    if (!agent?.workspace || !root) return { isolated: false, note: "未指定工作目录" };
    if ((agent.meta as { sandbox?: string }).sandbox !== "workspace-write") {
      return { isolated: false, note: "只读下级无需隔离" };
    }
    const r = await createWorktree(agent.workspace, root, agent.name, shortId(uuid()));
    if ("skipped" in r) return { isolated: false, note: `${r.skipped}，与你共用工作目录` };
    this.store.updateAgentWorkspace(agent.id, r.workspace);
    this.store.updateAgentMeta(agent.id, { worktree: r.info });
    this.office.event({
      type: "team",
      agentId: agent.id,
      text: `「${agent.name}」在独立工作区干活（分支 ${r.info.branch}，基于 ${r.info.base.slice(0, 8)}）`,
    });
    this.office.bus.publish({ type: "agent", payload: { agentId: agent.id } });
    return {
      isolated: true,
      note: `独立 worktree，分支 ${r.info.branch}，基于你的 HEAD ${r.info.base.slice(0, 8)}（你未提交的改动它看不到）。完成后用 review_changes 审 diff、merge_changes 合到你的工作区`,
    };
  }

  /** 下级相对分叉点的改动（diff 统计 + 补丁，补丁按 maxChars 截断） */
  async changes(
    callerName: string,
    targetName: string,
    maxChars = 20_000,
  ): Promise<Result<{ branch: string; base: string; merged: boolean; files: string[]; stat: string; patch: string; truncated: boolean }>> {
    const resolved = this.resolvePair(callerName, targetName);
    if (!resolved.ok) return resolved;
    const info = worktreeOf(resolved.target);
    if (!info) return { ok: false, error: `「${targetName}」没有独立工作区，改动直接在共用目录里` };
    const c = await collectChanges(info);
    return {
      ok: true,
      branch: info.branch,
      base: info.base,
      merged: Boolean(info.mergedAt),
      files: c.files,
      stat: c.stat,
      patch: c.patch.slice(0, maxChars),
      truncated: c.patch.length > maxChars,
    };
  }

  /** 把下级改动应用到它派生时上级所在的工作区（只改工作树，不提交） */
  async merge(
    callerName: string,
    targetName: string,
    mode: "apply" | "threeway" = "apply",
  ): Promise<Result<{ files: string[]; target: string; output: string }>> {
    const resolved = this.resolvePair(callerName, targetName);
    if (!resolved.ok) return resolved;
    const { target } = resolved;
    if (!this.office.isIdle(target.id)) return { ok: false, error: `「${target.name}」还在执行，等它空闲再合并` };
    const info = worktreeOf(target);
    if (!info) return { ok: false, error: `「${target.name}」没有独立工作区，无需合并` };
    const r = await applyChanges(info, mode);
    if (!r.ok) {
      return {
        ok: false,
        error:
          mode === "apply"
            ? `补丁与当前工作区冲突，未做任何改动：${truncate(r.output, 800)}。可改用 mode=threeway（冲突处留标记由你解决），或让下级基于新代码返工`
            : `三方合并有冲突，冲突标记已写入文件，请解决：${truncate(r.output, 800)}`,
      };
    }
    this.store.updateAgentMeta(target.id, { worktree: { ...info, mergedAt: Date.now() } });
    this.office.event({
      type: "team",
      agentId: target.id,
      text: `「${resolved.caller.name}」合并了「${target.name}」的改动（${r.files.length} 个文件）`,
    });
    return { ok: true, files: r.files, target: info.repo, output: r.output };
  }

  /** 遣散后收回 worktree；未合并的改动快照到专属分支保留 */
  async releaseWorkspace(agentId: string): Promise<string | null> {
    const agent = this.store.getAgentById(agentId);
    const info = agent && worktreeOf(agent);
    if (!info) return null;
    const { keptBranch } = await removeWorktree(info);
    this.store.updateAgentMeta(agentId, { worktree: { ...info, removed: true } });
    return keptBranch
      ? `未合并的改动已快照保留在分支 ${keptBranch}（git diff ${info.base.slice(0, 8)} ${keptBranch} 可查看）`
      : "独立工作区已清理";
  }

  /** 编队状态（递归，默认两层）：给指挥官看全局 */
  status(callerName: string, levels = 2): Result<{ team: TeamNode[] }> {
    const caller = this.store.getAgentByName(callerName);
    if (!caller) return { ok: false, error: `工号 ${callerName} 未登记，请先 register_agent` };
    const roots =
      caller.kind === "user"
        ? this.store.listAgents().filter(
            (a) => !a.parentId && a.status !== "archived" && a.kind !== "user" && a.kind !== "supervisor",
          )
        : this.store.listChildren(caller.id);
    return { ok: true, team: roots.map((a) => this.node(a, levels - 1)) };
  }

  private node(agent: AgentCard, levels: number): TeamNode {
    const latest = this.store.listBriefsByAgent(agent.id, 1)[0];
    const meta = agent.meta as {
      lastActivity?: string;
      title?: string;
      model?: string;
      lastVerify?: { ok: boolean; command: string; at: number };
    };
    const wt = worktreeOf(agent);
    return {
      branch: wt ? { name: wt.branch, merged: Boolean(wt.mergedAt) } : null,
      lastVerify: meta.lastVerify ? { ok: meta.lastVerify.ok, command: meta.lastVerify.command } : null,
      name: agent.name,
      kind: agent.kind,
      status: agent.status,
      idle: this.office.isIdle(agent.id),
      drive: agent.drive ?? "inbox",
      driveMode: agent.driveMode ?? "auto",
      title: meta.title ?? null,
      model: meta.model ?? null,
      activity: meta.lastActivity ?? null,
      pending: this.store.pendingCount(agent.id),
      lastReport: latest
        ? { title: latest.title, result: truncate(latest.result, 300), at: latest.createdAt }
        : null,
      children: levels > 0 ? this.store.listChildren(agent.id).map((c) => this.node(c, levels - 1)) : undefined,
    };
  }

  /** 读取某成员的输入输出（通信层：任何成员可读）；默认截断成摘要 */
  readIo(targetName: string, limit = 20, full = false): Result<{
    agent: string;
    entries: Array<{ at: string; kind: string; text: string }>;
  }> {
    const target = this.store.getAgentByName(targetName);
    if (!target) return { ok: false, error: `成员 ${targetName} 不存在` };
    const entries = this.store.listHistory(target.id, { limit: Math.min(Math.max(limit, 1), 200) }).map((h) => ({
      at: new Date(h.at).toISOString(),
      kind: h.kind,
      text: full ? h.text : truncate(h.text, 400),
    }));
    return { ok: true, agent: target.name, entries };
  }

  /** 等待成员空闲（全部 / 任一），带超时；返回各自状态与最新汇报 */
  async wait(input: {
    names: string[];
    until: "all" | "any";
    timeoutSec: number;
    pollMs?: number;
  }): Promise<Result<{ done: boolean; waitedSec: number; agents: TeamNode[] }>> {
    const targets = input.names.map((n) => this.store.getAgentByName(n));
    const missing = input.names.filter((_, i) => !targets[i]);
    if (missing.length > 0) return { ok: false, error: `成员不存在：${missing.join("、")}` };
    const ids = targets.map((t) => t!.id);
    const started = Date.now();
    const deadline = started + Math.min(Math.max(input.timeoutSec, 1), 600) * 1000;
    const poll = input.pollMs ?? 1500;
    // 刚派的活可能还没进 busy：先等一个轮询周期再判
    await sleep(Math.min(poll, 500));
    let done = false;
    while (true) {
      const idle = ids.map((id) => this.office.isIdle(id));
      done = input.until === "all" ? idle.every(Boolean) : idle.some(Boolean);
      if (done || Date.now() >= deadline) break;
      await sleep(poll);
    }
    ids.filter((id) => this.office.isIdle(id)).forEach((id) => this.office.consumeReport(id));
    return {
      ok: true,
      done,
      waitedSec: Math.round((Date.now() - started) / 1000),
      agents: ids.map((id) => this.node(this.store.getAgentById(id)!, 0)),
    };
  }

  /**
   * 自动汇报：编队成员每发布一份简报，就以消息形式 @上级。
   * 上级若是自动驱动的托管/终端成员会被唤醒（受防循环闸门约束），手工上级则进收件箱。
   */
  reportToParent(agent: AgentCard, brief: BriefInput, kind: "manual" | "auto" = "auto"): void {
    const fresh = this.store.getAgentById(agent.id);
    if (!fresh?.parentId) return;
    // 设了验收关卡的下级：回合中途自己发的简报不上报，以回合结束、过了验收的那份为准
    if (kind === "manual" && (fresh.meta as { verify?: VerifySpec }).verify) return;
    const parent = this.store.getAgentById(fresh.parentId);
    if (!parent || parent.status === "archived") return;
    const lines = [
      `@${parent.name} 【下级汇报】${brief.title}`,
      truncate(brief.result, 1500),
    ];
    if (brief.blockers) lines.push(`阻塞：${truncate(String(brief.blockers), 300)}`);
    if (brief.next_steps) lines.push(`下一步：${truncate(String(brief.next_steps), 300)}`);
    this.office.sendReport(parent, fresh, {
      fromName: fresh.name,
      text: lines.join("\n"),
      taskId: brief.task_id ?? null,
    });
  }
}

export interface TeamNode {
  /** 独立工作区分支（未隔离为 null） */
  branch: { name: string; merged: boolean } | null;
  /** 最近一次验收结果 */
  lastVerify: { ok: boolean; command: string } | null;
  name: string;
  kind: string;
  status: string;
  idle: boolean;
  drive: string;
  driveMode: string;
  title: string | null;
  model: string | null;
  activity: string | null;
  pending: number;
  lastReport: { title: string; result: string; at: number } | null;
  children?: TeamNode[];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
