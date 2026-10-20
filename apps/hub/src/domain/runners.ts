import { buildManagedPrompt, type AgentCard } from "@agent-office/protocol";
import type { OfficeConfig } from "../config.js";
import { runCli, sha1, truncate } from "../util.js";
import { chat, estimateCost, type ChatMessage } from "./deepseek.js";
import { runDshTurn } from "./dsh.js";
import { AGENT_HEADER } from "./gateway.js";
import type { OfficeService } from "./office.js";
import type { TermLineKind } from "./terminal.js";
import { runVerify, type VerifySpec } from "./verify.js";

export interface TurnResult {
  text: string;
  meta?: Record<string, unknown>;
  /** 本轮消耗的 token 总量（输入+输出），拿不到时缺省 */
  usage?: number;
}

/** 托管执行的旁路通道：实时终端行 + 可终止句柄 + 关键 meta 早期持久化 */
export interface TurnIO {
  term: (text: string, kind?: TermLineKind) => void;
  registerKill?: (kill: () => void) => void;
  /** 线程/会话 ID 一出现就立刻落库（防止 notify/hooks 比运行结束先到，登记出重复员工） */
  meta?: (patch: Record<string, unknown>) => void;
}

const NOOP_IO: TurnIO = { term: () => {} };

export type TurnRunner = (
  agent: AgentCard,
  prompt: string,
  io?: TurnIO,
  /** 附图本地路径：Codex 经 -i 作为真视觉输入；Claude/Cursor 靠提示词里的路径用 Read 工具看图 */
  images?: string[],
) => Promise<TurnResult>;

/** 全局并发闸门：限制同时运行的托管回合数，避免几十个 CLI 子进程挤爆机器 */
export class Semaphore {
  private waiters: Array<() => void> = [];
  private active = 0;

  constructor(private readonly limit: number) {}

  async acquire(): Promise<() => void> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.active += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      this.waiters.shift()?.();
    };
  }

  get inUse(): number {
    return this.active;
  }
}

/** 每个 Agent 一条串行链，避免同一托管会话并发跑两轮 */
export class RunQueue {
  private chains = new Map<string, Promise<void>>();

  enqueue(key: string, job: () => Promise<void>): Promise<void> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const next = prev.then(job, job);
    this.chains.set(
      key,
      next.catch(() => {}),
    );
    return next;
  }
}

/**
 * 拼装 codex exec 参数。
 * 注意：`codex exec resume` 子命令不接受 --sandbox / -C（会退出码 2），
 * 沙箱改用 -c sandbox_mode=... 传入；工作目录沿用会话记录。
 */
export function buildCodexExecArgs(
  meta: { threadId?: string; sandbox?: string; modelChoice?: string },
  workspace: string | null,
  images: string[] = [],
): string[] {
  const sandbox = meta.sandbox === "workspace-write" ? "workspace-write" : "read-only";
  const args = ["exec"];
  if (meta.threadId) {
    args.push("resume", meta.threadId);
    args.push("--json", "--skip-git-repo-check");
    args.push("-c", `sandbox_mode=${sandbox}`);
  } else {
    args.push("--json", "--skip-git-repo-check");
    args.push("--sandbox", sandbox);
    if (workspace) args.push("-C", workspace);
  }
  // 用 -c 覆盖模型：exec 与 resume 都接受
  if (meta.modelChoice) args.push("-c", `model=${meta.modelChoice}`);
  // 附图作为真视觉输入（exec 与 resume 都支持 -i）
  for (const img of images) args.push("-i", img);
  args.push("-");
  return args;
}

/** 把 codex --json 事件翻译成终端可读行（item 类型字段兼容 item_type / type 两种拼法） */
function codexEventToTerm(event: any, io: TurnIO): void {
  const item = event?.item;
  const itemType = item?.item_type ?? item?.type;
  if (event?.type === "item.started" && itemType === "command_execution") {
    io.term(`$ ${item.command ?? "(命令)"}`, "cmd");
    return;
  }
  if (event?.type === "item.completed" && item) {
    switch (itemType) {
      case "command_execution": {
        const output = typeof item.aggregated_output === "string" ? item.aggregated_output : "";
        const tail = output.split(/\r?\n/).filter(Boolean).slice(-8).join("\n");
        if (tail) io.term(tail, "out");
        if (item.exit_code !== undefined && item.exit_code !== 0) {
          io.term(`↳ 退出码 ${item.exit_code}`, "error");
        }
        return;
      }
      case "reasoning":
        if (typeof item.text === "string" && item.text.trim()) {
          io.term(`… ${truncate(item.text.replaceAll(/\s+/g, " "), 120)}`, "info");
        }
        return;
      case "file_change": {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const files = changes.map((c: any) => c?.path).filter(Boolean).slice(0, 5).join("、");
        io.term(`✎ 文件改动${files ? `：${files}` : ""}`, "info");
        return;
      }
      case "mcp_tool_call":
        io.term(`⚒ 调用工具 ${item.server ?? ""}.${item.tool ?? ""}`, "info");
        return;
      case "agent_message":
        if (typeof item.text === "string") io.term(item.text, "final");
        return;
      default:
        return;
    }
  }
  if (event?.type === "error" && typeof event.message === "string") {
    io.term(event.message, "error");
  }
}

/** 托管 Codex：codex exec --json，提示词经 stdin，线程 ID 存 meta 以便续聊 */
export async function runCodexTurn(
  agent: AgentCard,
  prompt: string,
  config: OfficeConfig,
  io: TurnIO = NOOP_IO,
  images: string[] = [],
): Promise<TurnResult> {
  const meta = agent.meta as { threadId?: string; sandbox?: string };
  const args = buildCodexExecArgs(meta, agent.workspace, images);

  let threadId: string | undefined;
  let lastAgentMessage = "";
  let usage: number | undefined;
  const result = await runCli("codex", args, {
    timeoutMs: config.codexTurnTimeoutMs,
    stdinData: prompt,
    registerKill: io.registerKill,
    onLine: (line) => {
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event?.type === "thread.started" && typeof event.thread_id === "string") {
        threadId = event.thread_id;
        io.meta?.({ threadId });
      }
      if (event?.type === "turn.completed" && event.usage) {
        const u = event.usage;
        usage = (Number(u.input_tokens) || 0) + (Number(u.output_tokens) || 0);
      }
      const item = event?.item ?? event;
      if (
        (event?.type === "item.completed" || event?.type === "item.updated") &&
        item?.item_type !== undefined
      ) {
        if (item.item_type === "agent_message" && typeof item.text === "string") {
          lastAgentMessage = item.text;
        }
      } else if (item?.type === "agent_message" && typeof item.text === "string") {
        lastAgentMessage = item.text;
      }
      codexEventToTerm(event, io);
    },
  });

  if (result.timedOut) {
    throw new Error(`Codex 运行超时（${Math.round(config.codexTurnTimeoutMs / 60000)} 分钟）`);
  }
  if (result.code !== 0 && !lastAgentMessage) {
    throw new Error(
      `codex exec 退出码 ${result.code}：${truncate(result.stderr || result.stdout, 400)}`,
    );
  }
  return {
    text: lastAgentMessage || truncate(result.stdout, 2000) || "(无输出)",
    meta: threadId ? { threadId } : undefined,
    usage,
  };
}

/**
 * DeepSeek 驱动的 Claude Code：ANTHROPIC_BASE_URL 指向中枢模型网关（网关再转 DeepSeek 并记账）。
 * 清掉官方 API Key，避免 Claude Code 绕过网关走官方计费。
 */
export function deepseekClaudeEnv(
  agent: AgentCard,
  gateway: { baseUrl: string; token: string },
  model: string,
): Record<string, string> {
  return {
    ANTHROPIC_BASE_URL: gateway.baseUrl,
    ANTHROPIC_AUTH_TOKEN: gateway.token,
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_MODEL: model,
    ANTHROPIC_SMALL_FAST_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_CUSTOM_HEADERS: `${AGENT_HEADER}: ${agent.id}`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  };
}

/** 托管 Claude：claude -p --output-format stream-json，流式行喂终端，session_id 存 meta 续聊 */
export async function runClaudeTurn(
  agent: AgentCard,
  prompt: string,
  config: OfficeConfig,
  io: TurnIO = NOOP_IO,
  env?: Record<string, string>,
): Promise<TurnResult> {
  const meta = agent.meta as { sessionId?: string; sandbox?: string; modelChoice?: string };
  const args = ["-p", "--output-format", "stream-json", "--verbose"];
  if (meta.sessionId) args.push("--resume", meta.sessionId);
  if (meta.sandbox === "workspace-write") args.push("--permission-mode", "acceptEdits");
  // 办公室自己的协作工具（派生/派活/汇报）放行，否则 -p 模式下 MCP 调用会被权限拦下
  args.push("--allowedTools", "mcp__agent-office");
  if (meta.modelChoice) args.push("--model", meta.modelChoice);

  let finalText = "";
  let sessionId: string | undefined;
  let model: string | undefined;
  let usage: number | undefined;
  const result = await runCli("claude", args, {
    cwd: agent.workspace ?? undefined,
    timeoutMs: config.codexTurnTimeoutMs,
    stdinData: prompt,
    registerKill: io.registerKill,
    env,
    onLine: (line) => {
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event?.type === "system" && event.subtype === "init") {
        if (typeof event.session_id === "string") {
          sessionId = event.session_id;
          io.meta?.({ sessionId });
        }
        // 经模型网关时 CLI 自报的是官方模型名（用户 settings 可能覆盖 env），实际由网关改写成 DeepSeek
        if (env?.ANTHROPIC_MODEL) model = `${env.ANTHROPIC_MODEL}（经模型网关）`;
        else if (typeof event.model === "string") model = event.model;
        io.term(`会话就绪${model ? `（${model}）` : ""}`, "info");
        return;
      }
      if (event?.type === "assistant" && Array.isArray(event.message?.content)) {
        for (const block of event.message.content) {
          if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
            io.term(block.text, "out");
          } else if (block?.type === "tool_use") {
            io.term(`⚒ 调用工具 ${block.name ?? ""}`, "info");
          }
        }
        return;
      }
      if (event?.type === "result") {
        if (typeof event.result === "string") finalText = event.result;
        if (typeof event.session_id === "string") sessionId = event.session_id;
        if (event.usage) {
          usage =
            (Number(event.usage.input_tokens) || 0) + (Number(event.usage.output_tokens) || 0);
        }
        if (event.is_error) io.term(String(event.result ?? "执行出错"), "error");
      }
    },
  });
  if (result.timedOut) {
    throw new Error(`Claude 运行超时（${Math.round(config.codexTurnTimeoutMs / 60000)} 分钟）`);
  }
  if (result.code !== 0 && !finalText) {
    throw new Error(
      `claude -p 退出码 ${result.code}：${truncate(result.stderr || result.stdout, 400)}`,
    );
  }
  return {
    text: finalText || truncate(result.stdout, 2000) || "(无输出)",
    meta: {
      ...(sessionId ? { sessionId } : {}),
      ...(model ? { model } : {}),
    },
    usage,
  };
}

/** 托管 Cursor：@cursor/sdk 本地运行；SDK 缺失或无 API Key 时报明确错误 */
export async function runCursorTurn(
  agent: AgentCard,
  prompt: string,
  config: OfficeConfig,
  io: TurnIO = NOOP_IO,
): Promise<TurnResult> {
  const apiKey = process.env.CURSOR_API_KEY;
  if (!apiKey) {
    throw new Error("未配置 CURSOR_API_KEY，无法运行托管 Cursor Agent");
  }
  let sdk: any;
  try {
    sdk = await import("@cursor/sdk");
  } catch {
    throw new Error("@cursor/sdk 未安装，无法运行托管 Cursor Agent");
  }
  const { Agent } = sdk;
  const meta = agent.meta as { cursorAgentId?: string };
  const options = {
    apiKey,
    model: { id: config.cursorModel },
    local: { cwd: agent.workspace ?? process.cwd() },
  };
  io.term("启动 Cursor 托管运行…", "info");
  const sdkAgent = meta.cursorAgentId
    ? await Agent.resume(meta.cursorAgentId, { apiKey })
    : await Agent.create(options);
  io.meta?.({ cursorAgentId: sdkAgent.agentId });
  try {
    const run = await sdkAgent.send(prompt);
    const result = await run.wait();
    if (result.status === "error") {
      throw new Error(`Cursor 托管运行失败（run ${result.id ?? "?"}）`);
    }
    const text =
      typeof result.result === "string" && result.result.length > 0
        ? result.result
        : "(无输出)";
    io.term(text, "final");
    return { text, meta: { cursorAgentId: sdkAgent.agentId } };
  } finally {
    try {
      await sdkAgent[Symbol.asyncDispose]?.();
    } catch {
      /* 忽略清理错误 */
    }
  }
}

/**
 * 防御性解析非交互 CLI 的逐行输出：JSON 事件行取 text/result/content 字段，
 * 其余非空行按纯文本收尾。用于 Kimi/Qoder/Kilo（输出格式未完全稳定）。
 */
function collectCliLine(line: string, acc: string[]): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  let event: any;
  try {
    event = JSON.parse(trimmed);
  } catch {
    acc.push(trimmed);
    return;
  }
  if (typeof event !== "object" || event === null) return;
  const candidate =
    typeof event.text === "string"
      ? event.text
      : typeof event.result === "string"
        ? event.result
        : typeof event.content === "string"
          ? event.content
          : event?.message && typeof event.message === "string"
            ? event.message
            : "";
  if (candidate.trim()) acc.push(candidate);
}

/** 通用非交互 CLI 托管：prompt 作为最后一个参数传入，防御性解析输出 */
async function runNonInteractiveCli(opts: {
  command: string;
  label: string;
  args: string[];
  prompt: string;
  config: OfficeConfig;
  io?: TurnIO;
  /** 从 JSON 事件行提取会话凭证（如 session id / thread id），落库供续聊 */
  extractSession?: (event: any) => string | undefined;
}): Promise<TurnResult> {
  const io = opts.io ?? NOOP_IO;
  const textLines: string[] = [];
  let sessionId: string | undefined;
  let usage: number | undefined;
  const result = await runCli(opts.command, [...opts.args, opts.prompt], {
    cwd: undefined,
    timeoutMs: opts.config.codexTurnTimeoutMs,
    registerKill: io.registerKill,
    onLine: (line) => {
      collectCliLine(line, textLines);
      try {
        const event = JSON.parse(line.trim());
        if (typeof event === "object" && event !== null) {
          const sid = opts.extractSession?.(event);
          if (sid) {
            sessionId = sid;
            io.meta?.({ sessionId: sid });
          }
          const u = event?.usage ?? event?.turn?.usage;
          if (u) {
            usage =
              (Number(u.input_tokens) ?? Number(u.inputTokens) ?? 0) +
              (Number(u.output_tokens) ?? Number(u.outputTokens) ?? 0);
          }
          if (typeof event?.type === "string" && event.type !== "text" && typeof event?.text === "string") {
            io.term(event.text, "info");
          }
        }
      } catch {
        /* 非 JSON 行已按文本收集 */
      }
    },
  });
  if (result.timedOut) {
    throw new Error(`${opts.label} 运行超时（${Math.round(opts.config.codexTurnTimeoutMs / 60000)} 分钟）`);
  }
  const finalText = textLines.join("\n").trim();
  if (result.code !== 0 && !finalText) {
    throw new Error(
      `${opts.command} 退出码 ${result.code}：${truncate(result.stderr || result.stdout, 400)}`,
    );
  }
  return {
    text: finalText || truncate(result.stdout, 2000) || "(无输出)",
    meta: sessionId ? { sessionId } : undefined,
    usage,
  };
}

/** 托管 Kimi：kimi -p --print --output-format stream-json（--session 续聊） */
export function runKimiTurn(
  agent: AgentCard,
  prompt: string,
  config: OfficeConfig,
  io: TurnIO = NOOP_IO,
): Promise<TurnResult> {
  const meta = agent.meta as { sessionId?: string };
  const args = ["-p", "--print", "--output-format", "stream-json", "--yolo"];
  if (meta.sessionId) args.push("--session", meta.sessionId);
  return runNonInteractiveCli({
    command: "kimi",
    label: "Kimi",
    args,
    prompt,
    config,
    io,
    extractSession: (event) => {
      const sid = event?.session_id ?? event?.sessionId ?? event?.thread_id ?? event?.id;
      return typeof sid === "string" && sid.length > 0 ? sid : undefined;
    },
  });
}

/** 托管 Qoder：qodercli --print（提示词作最后一个参数） */
export function runQoderTurn(
  agent: AgentCard,
  prompt: string,
  config: OfficeConfig,
  io: TurnIO = NOOP_IO,
): Promise<TurnResult> {
  return runNonInteractiveCli({
    command: "qodercli",
    label: "Qoder",
    args: ["--print"],
    prompt,
    config,
    io,
    extractSession: (event) => {
      const sid = event?.session_id ?? event?.sessionId ?? event?.id;
      return typeof sid === "string" && sid.length > 0 ? sid : undefined;
    },
  });
}

/** 托管 Kilo：kilo run（OpenCode fork 的非交互模式） */
export function runKiloTurn(
  agent: AgentCard,
  prompt: string,
  config: OfficeConfig,
  io: TurnIO = NOOP_IO,
): Promise<TurnResult> {
  return runNonInteractiveCli({
    command: "kilo",
    label: "Kilo",
    args: ["run", "--auto"],
    prompt,
    config,
    io,
    extractSession: (event) => {
      const sid = event?.sessionID ?? event?.session_id ?? event?.sessionId ?? event?.id;
      return typeof sid === "string" && sid.length > 0 ? sid : undefined;
    },
  });
}

/**
 * 托管 DeepSeek（纯文本工位）：chat/completions，没有工具、不碰文件。
 * 适合批量摘要、翻译、抽取、写文案；多轮上下文取自该工位最近的对话历史。
 */
export async function runDeepSeekTurn(
  agent: AgentCard,
  prompt: string,
  config: OfficeConfig,
  office: Pick<OfficeService, "store">,
  io: TurnIO = NOOP_IO,
): Promise<TurnResult> {
  const ds = config.deepseek;
  if (!ds) throw new Error("DeepSeek 未配置");
  const history = office.store
    .listHistory(agent.id, { limit: 40 })
    .filter((h) => h.kind === "prompt" || h.kind === "final")
    .slice(-12);
  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "你是协作办公室里的 DeepSeek 文本工位：没有工具、不能执行命令、看不到文件，只处理消息里给你的文本。输出直接给结果，不要寒暄。",
    },
    ...history.map((h) => ({
      role: (h.kind === "prompt" ? "user" : "assistant") as ChatMessage["role"],
      content: truncate(h.text, 4000),
    })),
    { role: "user", content: prompt },
  ];
  io.term(`调用 ${ds.model}…`, "info");
  const started = Date.now();
  try {
    const r = await chat(ds, messages);
    const cost = estimateCost(r.usage);
    office.store.insertLlmCall({
      agentId: agent.id,
      channel: "worker",
      provider: "deepseek",
      model: ds.model,
      label: null,
      batch: null,
      status: "ok",
      inputTokens: r.usage.in,
      outputTokens: r.usage.out,
      cacheHitTokens: r.usage.hit,
      costUsd: cost,
      ms: Date.now() - started,
      error: null,
    });
    // 回复经终端流（io.term）落历史；提示词这里补记，作为下一轮的多轮上下文。
    // token 已由网关流水累计，不再返回 usage，避免重复计数
    office.store.appendHistory(agent.id, "prompt", truncate(prompt, 4000));
    io.term(r.text, "final");
    return { text: r.text || "(无输出)" };
  } catch (error) {
    office.store.insertLlmCall({
      agentId: agent.id,
      channel: "worker",
      provider: "deepseek",
      model: ds.model,
      label: null,
      batch: null,
      status: "error",
      inputTokens: 0,
      outputTokens: 0,
      cacheHitTokens: 0,
      costUsd: 0,
      ms: Date.now() - started,
      error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
    });
    throw error;
  }
}

/** 托管 runner 按 kind 前缀路由（可注入替身；直连输入也能命中） */
export type ManagedRunnerKey =
  | "codex-managed"
  | "cursor-managed"
  | "claude-managed"
  | "kimi-managed"
  | "qoder-managed"
  | "kilo-managed"
  | "deepseek-managed"
  | "dsh-managed";

export function resolveRunnerForKind(
  kind: string,
  config: OfficeConfig,
  runners?: Partial<Record<ManagedRunnerKey, TurnRunner>>,
  office?: OfficeService,
): TurnRunner {
  if (kind.startsWith("codex")) {
    return runners?.["codex-managed"] ?? ((a, p, io, imgs) => runCodexTurn(a, p, config, io, imgs));
  }
  if (kind.startsWith("claude")) {
    return (
      runners?.["claude-managed"] ??
      ((a, p, io) => {
        const provider = (a.meta as { provider?: string }).provider;
        if (provider !== "deepseek") return runClaudeTurn(a, p, config, io);
        if (!office?.gateway) throw new Error("模型网关未就绪，无法运行 DeepSeek 驱动的 Claude 工位");
        if (!config.deepseek?.apiKey) throw new Error("未配置 DeepSeek API Key，无法运行 DeepSeek 驱动的 Claude 工位");
        const model = config.deepseek.anthropicModel || config.deepseek.model;
        // token 由网关流水按实际转发累计，丢掉 CLI 自报的 usage，避免重复计数
        return runClaudeTurn(a, p, config, io, deepseekClaudeEnv(a, office.gateway, model)).then(
          (r) => ({ ...r, usage: undefined }),
        );
      })
    );
  }
  if (kind.startsWith("deepseek")) {
    return (
      runners?.["deepseek-managed"] ??
      ((a, p, io) => {
        if (!office) throw new Error("DeepSeek 工位需要办公室上下文");
        return runDeepSeekTurn(a, p, config, office, io);
      })
    );
  }
  if (kind.startsWith("dsh")) {
    return (
      runners?.["dsh-managed"] ??
      ((a, p, io) => {
        if (!office) throw new Error("DSH 工位需要办公室上下文");
        return runDshTurn(a, p, config, office.store, io ?? NOOP_IO);
      })
    );
  }
  if (kind.startsWith("kimi")) {
    return runners?.["kimi-managed"] ?? ((a, p, io) => runKimiTurn(a, p, config, io));
  }
  if (kind.startsWith("qoder")) {
    return runners?.["qoder-managed"] ?? ((a, p, io) => runQoderTurn(a, p, config, io));
  }
  if (kind.startsWith("kilo")) {
    return runners?.["kilo-managed"] ?? ((a, p, io) => runKiloTurn(a, p, config, io));
  }
  return runners?.["cursor-managed"] ?? ((a, p, io) => runCursorTurn(a, p, config, io));
}

/**
 * 组装托管调度器：@托管 Agent → 排队执行 → 回复入群 + 自动发布简报。
 * runner 可注入，测试时用假实现。
 */
export function createManagedDispatcher(
  office: OfficeService,
  config: OfficeConfig,
  runners?: Partial<Record<ManagedRunnerKey, TurnRunner>>,
) {
  const queue = new RunQueue();
  const gate = new Semaphore(Math.max(1, config.maxConcurrentRuns ?? 3));
  const lastErrors = new Map<string, string>();
  // 直连输入也会打到 codex-cli / claude-cli（凭 threadId/sessionId 续聊），按前缀路由
  const resolveRunner = (kind: string): TurnRunner =>
    resolveRunnerForKind(kind, config, runners, office);

  const dispatch = (
    agent: AgentCard,
    message: {
      fromName: string;
      text: string;
      taskId?: string | null;
      raw?: boolean;
      channel?: string;
      images?: string[];
      handoffId?: string;
    },
  ) => {
    office.trackInflight(agent.id, 1);
    void queue.enqueue(agent.id, async () => {
      try {
        await runOne(agent, message);
      } finally {
        office.trackInflight(agent.id, -1);
      }
    });
  };
  return dispatch;

  /**
   * 验收关卡：设了 meta.verify 的工位每轮结束在工作区跑验收命令。
   * 通过 → 返回附在汇报末尾的结论；失败且还有返工次数 → 自动打回（返回 null，本轮不汇报）；
   * 次数用完 → 带失败输出照常汇报，交上级定夺。
   */
  async function verifyGate(
    agent: AgentCard,
    message: { taskId?: string | null; channel?: string },
    io: TurnIO,
  ): Promise<string | null> {
    const meta = agent.meta as { verify?: VerifySpec; verifyAttempts?: number };
    const spec = meta.verify;
    if (!spec) return "";
    if (!agent.workspace) {
      io.term("⚖ 未设置工作目录，跳过验收", "info");
      return "";
    }
    office.setActivity(agent.id, `验收中：${truncate(spec.command, 60)}`);
    io.term(`⚖ 验收：${spec.command}`, "info");
    const v = await runVerify(spec, agent.workspace);
    const attempts = meta.verifyAttempts ?? 0;
    office.store.updateAgentMeta(agent.id, {
      lastVerify: { ok: v.ok, command: spec.command, at: Date.now(), code: v.code, tail: v.tail },
    });
    if (v.ok) {
      office.store.updateAgentMeta(agent.id, { verifyAttempts: 0 });
      io.term(`✓ 验收通过（${(v.ms / 1000).toFixed(1)}s）`, "info");
      return `\n\n✓ 验收通过：\`${spec.command}\``;
    }
    const retries = spec.retries ?? 2;
    if (attempts < retries) {
      office.store.updateAgentMeta(agent.id, { verifyAttempts: attempts + 1 });
      io.term(`✗ 验收未通过（退出码 ${v.code ?? "无"}），自动打回返工 ${attempts + 1}/${retries}`, "error");
      office.event({ type: "verify", agentId: agent.id, text: `验收未通过，自动打回返工 ${attempts + 1}/${retries}` });
      dispatch(agent, {
        fromName: "验收关卡",
        text: [
          `验收命令 \`${spec.command}\` 未通过（退出码 ${v.code ?? "无"}）。请定位并修复，修好后再结束本轮。`,
          "输出末尾：",
          v.tail || "（无输出）",
        ].join("\n"),
        taskId: message.taskId,
        channel: message.channel,
      });
      return null;
    }
    office.store.updateAgentMeta(agent.id, { verifyAttempts: 0 });
    io.term(`✗ 验收仍未通过，已自动返工 ${attempts} 次，交上级定夺`, "error");
    office.event({ type: "verify", agentId: agent.id, text: `验收未通过（已返工 ${attempts} 次），已交上级` });
    return `\n\n✗ 验收未通过（已自动返工 ${attempts} 次）：\`${spec.command}\` 退出码 ${v.code ?? "无"}\n${truncate(v.tail, 1500)}`;
  }

  async function runOne(
    agent: AgentCard,
    message: {
      fromName: string;
      text: string;
      taskId?: string | null;
      raw?: boolean;
      channel?: string;
      images?: string[];
      handoffId?: string;
    },
  ): Promise<void> {
    const { store } = office;
    // 先过全局并发闸门，再真正开跑
    const release = await gate.acquire();
    if (message.handoffId) {
      store.updateTaskHandoff(message.handoffId, { status: "running", error: null });
    }
    store.setAgentStatus(agent.id, "busy");
    office.setActivity(
      agent.id,
      `执行 ${message.fromName} 的${message.raw ? "终端直连输入" : "请求"}：${truncate(message.text.replaceAll(/\s+/g, " "), 80)}`,
    );
    office.event({
      type: "run",
      agentId: agent.id,
      text: message.raw ? "收到终端直连输入，开始执行" : "收到 @消息，开始执行",
    });
    const imagePaths = office.resolveImagePaths(message.images);
    office.terminals.push(
      agent.id,
      `${
        message.raw
          ? `❯ ${truncate(message.text.replaceAll(/\s+/g, " "), 500)}`
          : `→ ${message.fromName}：${truncate(message.text.replaceAll(/\s+/g, " "), 200)}`
      }${imagePaths.length > 0 ? `（附图 ${imagePaths.length} 张）` : ""}`,
      "cmd",
    );
    // 直连输入原样透传（精细化调整）；@消息才包装办公室提示词模板
    const prompt = message.raw
      ? imagePaths.length > 0
        ? `${message.text}\n\n[附图，本地文件，请先用图片查看工具（Read / view_image）打开]\n${imagePaths.join("\n")}`
        : message.text
      : buildManagedPrompt({
          agentName: agent.name,
          senderName: message.fromName,
          text: message.text,
          imagePaths,
          // 在岗者自动继承职位档案（笔记/历任简报/岗位定向消息）；取最新卡片防排队期间任免变化
          roleDossier:
            office.agentRoleDossier(store.getAgentById(agent.id) ?? agent) ?? undefined,
          instructions: (agent.meta as { instructions?: string }).instructions ?? null,
          superiorName: agent.parentId
            ? (store.getAgentById(agent.parentId)?.name ?? null)
            : null,
          contextBriefs: store.listBriefs(5).map((b) => ({
            agentName: b.agentName,
            title: b.title,
            result: b.result,
          })),
        });
    const io: TurnIO = {
      term: (text, kind) => office.terminals.push(agent.id, text, kind),
      registerKill: (kill) => office.registerRunKill(agent.id, kill),
      meta: (patch) => store.updateAgentMeta(agent.id, patch),
    };
    // 换模型接管后的第一轮：把整理好的历史对话垫在最前面（取最新卡片，排队期间可能刚接管）
    // 运行时也按最新卡片取：接管会改 kind 与会话凭证
    const current = store.getAgentById(agent.id) ?? agent;
    const takeover = (current.meta as { takeoverContext?: string }).takeoverContext;
    try {
      const runner = resolveRunner(current.kind);
      const result = await runner(current, takeover ? `${takeover}\n\n${prompt}` : prompt, io, imagePaths);
      if (takeover) store.updateAgentMeta(agent.id, { takeoverContext: undefined });
      if (result.meta && Object.keys(result.meta).length > 0) {
        store.updateAgentMeta(agent.id, result.meta);
      }
      if (result.usage) store.addTokens(agent.id, result.usage);
      if (message.raw) {
        // 直连输入：结果回传到群里给老板看，但不发简报（属于精细调整，不算正式产出）
        office.postReply(agent.id, `【直连回复】${result.text}`, null, message.channel);
        store.setAgentStatus(agent.id, "online");
        office.setActivity(agent.id, null);
        lastErrors.delete(agent.id);
        office.terminals.push(
          agent.id,
          `✓ 直连执行完成${result.usage ? `（${result.usage.toLocaleString()} tokens）` : ""}`,
          "info",
        );
        office.event({ type: "run", agentId: agent.id, text: "终端直连输入执行完成，结果已回传" });
        return;
      }
      store.markDeliveriesRead(agent.id);
      const verdict = await verifyGate(store.getAgentById(agent.id) ?? current, message, io);
      if (verdict === null) {
        // 已打回返工：本轮不回复、不汇报，返工回合已排队（在途计数不归零，wait_agents 继续等）
        store.setAgentStatus(agent.id, "online");
        office.setActivity(agent.id, null);
        return;
      }
      const replyText = result.text + verdict;
      // 回复以群消息形式进入动态流（不再触发 @ 路由，落回来源频道），同时留档简报墙
      office.postReply(agent.id, replyText, message.taskId ?? null, message.channel);
      office.publishBrief({
        agentName: agent.name,
        kind: "auto",
        source: agent.kind,
        brief: {
          title: `回复 ${message.fromName}：${truncate(message.text.replaceAll(/\s+/g, " "), 40)}`,
          result: replyText,
          task_id: message.taskId ?? undefined,
        },
        idempotencyKey: `run:${agent.id}:${sha1(message.text + message.fromName)}:${Date.now()}`,
      });
      store.setAgentStatus(agent.id, "online");
      office.setActivity(agent.id, null);
      lastErrors.delete(agent.id);
      office.terminals.push(
        agent.id,
        `✓ 执行完成${result.usage ? `（${result.usage.toLocaleString()} tokens）` : ""}`,
        "info",
      );
      office.event({ type: "run", agentId: agent.id, text: "执行完成，已回复并发布简报" });
      if (message.handoffId) {
        store.updateTaskHandoff(message.handoffId, { status: "accepted", error: null });
        // 交接落定：任务推进到 review 等待验收方确认（接任者完成的是阶段产出）
        office.advanceTaskToReview(message.taskId, agent.name);
      }
    } catch (error) {
      // 失败也要清收件箱，否则未读数只增不减（直连输入没有投递记录，跳过）
      if (!message.raw) store.markDeliveriesRead(agent.id);
      store.setAgentStatus(agent.id, "online");
      office.setActivity(agent.id, null);
      const raw = error instanceof Error ? error.message : String(error);
      const brief = truncate(raw.replaceAll(/\s+/g, " ").trim(), 160);
      const repeated = lastErrors.get(agent.id) === brief;
      lastErrors.set(agent.id, brief);
      if (message.handoffId) {
        store.updateTaskHandoff(message.handoffId, { status: "failed", error: brief });
      }
      office.terminals.push(agent.id, `✗ ${brief}`, "error");
      office.event({
        type: "run-error",
        agentId: agent.id,
        text: repeated ? "执行失败（与上次相同的错误，详情见前文）" : `执行失败：${brief}`,
      });
    } finally {
      office.clearRunKill(agent.id);
      release();
    }
  }
}
