import type { AgentCard } from "@agent-office/protocol";
import { truncate } from "../util.js";
import type { OfficeService, PtyDispatcher } from "./office.js";

/**
 * 终端驱动依赖的伪终端能力（ShellTerminalManager 实现；测试可注入替身）。
 * inject 是中枢代为输入，不算"人在场"。
 */
export interface PtyHost {
  inject(id: string, data: string): boolean;
  screenLines(id: string): string[];
  flushScreen(id: string): Promise<void>;
  activity(id: string): { alive: boolean; lastOutputAt: number; lastHumanInputAt: number } | null;
  watchExit(id: string, onExit: (code: number) => void): boolean;
}

export interface PtyDriverOptions {
  /** 轮询间隔 */
  tickMs: number;
  /** 屏幕静止多久才算可能空闲 */
  quietMs: number;
  /** 人敲过键盘后多久内不注入（人优先） */
  humanGraceMs: number;
  /** 连续自动注入多少轮没有人介入就暂停，等人确认 */
  maxAutoTurns: number;
  /** 粘贴后等回显的上限 */
  echoTimeoutMs: number;
  /** 回车后等"开始干活"迹象的上限（每次尝试） */
  submitTimeoutMs: number;
  /** 回车最多发几次（agentapi：重发间隔不少于 3 秒，避免把多余回车当输入） */
  submitAttempts: number;
  /** 判定空闲需要连续几次就绪（Gas Town：2 次） */
  readyStreak: number;
}

const DEFAULTS: PtyDriverOptions = {
  tickMs: 700,
  quietMs: 1200,
  humanGraceMs: 15_000,
  maxAutoTurns: 20,
  echoTimeoutMs: 2000,
  submitTimeoutMs: 4000,
  submitAttempts: 3,
  readyStreak: 2,
};

interface QueueItem {
  messageId?: string;
  fromName: string;
  text: string;
  taskId?: string | null;
  channel?: string;
  images?: string[];
}

const BUSY_RE = /esc to interrupt/i;
/** 选择菜单 / 权限确认：这时粘贴会被当成"取消"（ESC 开头），必须等人处理 */
const MENU_RE = /(enter to (select|confirm)|esc to cancel|do you want to (proceed|make this edit|create)|allow once|\(y\/n\))/i;
/** 输入框提示符：Claude 的 `>`/`❯`（可能在 │ 边框里），Codex 的 `›` */
const PROMPT_RE = /^\s*[│|]?\s*[>❯›](\s|$)/;
/** CLI 已退回 shell（PowerShell `PS C:\x>` / cmd `C:\x>`）：屏幕上残留的菜单文字不再有效 */
const SHELL_PROMPT_RE = /^(PS )?[A-Za-z]:\\[^>]*>$/;
const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
const CHUNK = 512;

/**
 * 终端驱动（方案一）：在办公室内置终端里开的交互式 Claude/Codex/Kimi，
 * 被编进自动队列后，中枢在它空闲时把上级/老板的指令"打字"进去。
 *
 * 空闲判定 = hooks 状态不是 busy + 屏幕无 "esc to interrupt" + 不在菜单里
 *           + 能看到输入框 + 屏幕静止 + 人最近没敲键盘，且连续两次成立。
 * 发送 = 清洗文本 → bracketed paste 分块写入 → 等回显 → 单独回车 → 校验开工，不成则退避重发。
 */
export class PtyDriver implements PtyDispatcher {
  private readonly opts: PtyDriverOptions;
  private queues = new Map<string, QueueItem[]>();
  private injecting = new Set<string>();
  private streak = new Map<string, number>();
  private autoTurns = new Map<string, number>();
  private lastInjectAt = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;

  constructor(
    private readonly office: OfficeService,
    private readonly host: PtyHost,
    opts: Partial<PtyDriverOptions> = {},
  ) {
    this.opts = { ...DEFAULTS, ...opts };
    // 中枢重启后终端都没了：清掉失效的终端绑定，免得误判能力
    for (const agent of office.store.listAgents()) {
      const termId = (agent.meta as { shellTermId?: string }).shellTermId;
      if (termId && !host.activity(termId)?.alive) {
        office.store.updateAgentMeta(agent.id, { shellTermId: undefined });
      }
    }
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), this.opts.tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 终端开出 Agent CLI 时绑定：记 shellTermId，终端退出自动解绑 */
  attach(agentId: string, termId: string): void {
    this.office.store.updateAgentMeta(agentId, { shellTermId: termId });
    this.host.watchExit(termId, () => this.detach(agentId, termId));
  }

  private detach(agentId: string, termId: string): void {
    const agent = this.office.store.getAgentById(agentId);
    if ((agent?.meta as { shellTermId?: string } | undefined)?.shellTermId === termId) {
      this.office.store.updateAgentMeta(agentId, { shellTermId: undefined });
    }
    const dropped = this.queues.get(agentId)?.length ?? 0;
    this.queues.delete(agentId);
    this.streak.delete(agentId);
    this.autoTurns.delete(agentId);
    if (dropped > 0) {
      this.office.event({
        type: "run-error",
        agentId,
        text: `终端已关闭，${dropped} 条待注入指令退回收件箱`,
      });
    }
  }

  dispatch(
    agent: AgentCard,
    message: {
      fromName: string;
      text: string;
      taskId?: string | null;
      channel?: string;
      images?: string[];
      messageId?: string;
    },
  ): void {
    const queue = this.queues.get(agent.id) ?? [];
    queue.push({ ...message });
    this.queues.set(agent.id, queue);
    this.office.event({
      type: "run",
      agentId: agent.id,
      text: `终端驱动：${message.fromName} 的指令已排队（前面还有 ${queue.length - 1} 条），等它空闲时注入`,
    });
  }

  pending(agentId: string): number {
    return (this.queues.get(agentId)?.length ?? 0) + (this.injecting.has(agentId) ? 1 : 0);
  }

  interrupt(agentId: string): boolean {
    const termId = this.termOf(agentId);
    if (!termId) return false;
    return this.host.inject(termId, "\x1b");
  }

  private termOf(agentId: string): string | null {
    const agent = this.office.store.getAgentById(agentId);
    const termId = (agent?.meta as { shellTermId?: string } | undefined)?.shellTermId;
    return termId && this.host.activity(termId)?.alive ? termId : null;
  }

  /** 一次轮询：每个有排队指令、且不在注入中的成员，判空闲后注入队首 */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const [agentId, queue] of [...this.queues]) {
        if (queue.length === 0 || this.injecting.has(agentId)) continue;
        const agent = this.office.store.getAgentById(agentId);
        const termId = this.termOf(agentId);
        if (!agent || !termId) {
          this.detach(agentId, termId ?? "");
          continue;
        }
        if (!(await this.isReady(agent, termId))) continue;
        const item = queue.shift()!;
        void this.inject(agent, termId, item);
      }
    } finally {
      this.ticking = false;
    }
  }

  private async isReady(agent: AgentCard, termId: string): Promise<boolean> {
    const ready = await this.readyOnce(agent, termId);
    const n = ready ? (this.streak.get(agent.id) ?? 0) + 1 : 0;
    this.streak.set(agent.id, n);
    return n >= this.opts.readyStreak;
  }

  private async readyOnce(agent: AgentCard, termId: string): Promise<boolean> {
    if ((agent.driveMode ?? "auto") !== "auto") return false;
    if (agent.status === "busy") return false;
    const act = this.host.activity(termId);
    if (!act?.alive) return false;
    const now = Date.now();
    // 人介入过：自动轮数清零；人刚敲过键盘：让路
    if (act.lastHumanInputAt > (this.lastInjectAt.get(agent.id) ?? 0)) this.autoTurns.set(agent.id, 0);
    if (now - act.lastHumanInputAt < this.opts.humanGraceMs) return false;
    if (now - act.lastOutputAt < this.opts.quietMs) return false;
    await this.host.flushScreen(termId);
    const lines = this.host.screenLines(termId);
    const screen = lines.join("\n");
    if (BUSY_RE.test(screen)) return false;
    const last = lines.filter((l) => l.trim()).at(-1)?.trim() ?? "";
    if (SHELL_PROMPT_RE.test(last)) {
      this.office.setActivity(agent.id, "终端里的 CLI 已退出，重新启动后才能注入指令");
      return false;
    }
    if (MENU_RE.test(lines.slice(-15).join("\n"))) {
      this.office.setActivity(agent.id, "等待人工确认（菜单/权限提示），终端驱动暂缓注入");
      return false;
    }
    return lines.slice(-12).some((l) => PROMPT_RE.test(l));
  }

  private compose(agent: AgentCard, item: QueueItem): string {
    const lines = [
      `【办公室指令】来自「${item.fromName}」${item.taskId ? `（任务 #${item.taskId}）` : ""}：`,
      item.text,
    ];
    const images = this.office.resolveImagePaths(item.images);
    if (images.length > 0) {
      lines.push(`附图（本地文件，请用图片查看工具打开）：${images.join("  ")}`);
    }
    // assign_agent 派的活已自带汇报说明，不重复
    if (!item.text.includes("完成后在最终回复里总结")) {
      lines.push(
        agent.parentId
          ? "完成后在最终回复里总结结果，总结会自动汇报给上级。"
          : "完成后在最终回复里总结结果。",
      );
    }
    return lines.join("\n");
  }

  private async inject(agent: AgentCard, termId: string, item: QueueItem): Promise<void> {
    this.injecting.add(agent.id);
    this.streak.set(agent.id, 0);
    try {
      const text = sanitize(this.compose(agent, item));
      const needle = text.replace(/\s+/g, "").slice(0, 16);
      const before = await this.snapshot(termId);

      // 1) bracketed paste 分块写入（多行不会被提前提交）
      this.host.inject(termId, PASTE_START);
      for (let i = 0; i < text.length; i += CHUNK) {
        this.host.inject(termId, text.slice(i, i + CHUNK));
        await sleep(10);
      }
      this.host.inject(termId, PASTE_END);

      // 2) 等回显（很多 TUI 只缓冲不渲染，等不到也继续）
      const echoed = await this.waitFor(termId, (s) => s !== before, this.opts.echoTimeoutMs);
      await sleep(echoed ? 300 : 100);
      const afterPaste = await this.snapshot(termId);

      // 3) 单独回车 + 校验开工；不成则退避重发
      let started = false;
      for (let attempt = 0; attempt < this.opts.submitAttempts && !started; attempt++) {
        this.host.inject(termId, "\r");
        started = await this.waitFor(
          termId,
          (s) => {
            if (this.office.store.getAgentById(agent.id)?.status === "busy") return true; // hooks 已报开工
            if (BUSY_RE.test(s)) return true;
            const tail = s.split("\n").slice(-6).join("").replace(/\s+/g, "");
            return s !== afterPaste && !tail.includes(needle);
          },
          this.opts.submitTimeoutMs,
        );
      }

      if (!started) {
        this.office.event({
          type: "run-error",
          agentId: agent.id,
          text: `终端驱动：${item.fromName} 的指令粘贴后未能提交，已留在收件箱，请到终端里手动回车或检查`,
        });
        return;
      }

      if (item.messageId) this.office.store.markDeliveriesRead(agent.id, [item.messageId]);
      this.office.store.setAgentStatus(agent.id, "busy");
      this.office.setActivity(
        agent.id,
        `执行 ${item.fromName} 的指令（终端驱动）：${truncate(item.text.replaceAll(/\s+/g, " "), 80)}`,
      );
      // Claude 的 UserPromptSubmit hook 会自己记历史；其他 CLI 由这里补记
      if (agent.kind !== "claude-cli") this.office.recordHistory(agent.id, "prompt", text);
      this.office.event({
        type: "run",
        agentId: agent.id,
        text: `终端驱动：已把 ${item.fromName} 的指令注入终端并开始执行`,
      });
      this.lastInjectAt.set(agent.id, Date.now());
      const turns = (this.autoTurns.get(agent.id) ?? 0) + 1;
      this.autoTurns.set(agent.id, turns);
      if (turns >= this.opts.maxAutoTurns) {
        this.office.store.setDriveMode(agent.id, "paused");
        this.autoTurns.set(agent.id, 0);
        this.office.event({
          type: "team",
          agentId: agent.id,
          text: `终端驱动：已连续自动执行 ${turns} 轮无人介入，自动暂停，请老板确认后切回自动`,
        });
      }
    } finally {
      this.injecting.delete(agent.id);
    }
  }

  private async snapshot(termId: string): Promise<string> {
    await this.host.flushScreen(termId);
    return this.host.screenLines(termId).join("\n");
  }

  private async waitFor(
    termId: string,
    predicate: (screen: string) => boolean,
    timeoutMs: number,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      if (predicate(await this.snapshot(termId))) return true;
      if (Date.now() >= deadline) return false;
      await sleep(50);
    }
  }
}

/** 去掉控制字符（ESC 会被 TUI 当取消、CR 会提前提交），TAB 换空格，统一换行 */
export function sanitize(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, "  ")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
    .trim();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
