// DeepSeek Harness（官方开源 dsh，github.com/deepseek-ai/deepseek-harness）托管运行器。
// 与 codex exec 同构：每次唤醒起一个 `dsh headless --json` 进程，任务走 stdin，
// 首条 session 事件给出会话 id，下一轮用 --session-id 续接；
// 经 --patch 叠一层 dsh-mcp-client，让 DSH 工位也能调用办公室的 MCP 协作工具。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentCard } from "@agent-office/protocol";
import type { OfficeConfig } from "../config.js";
import { DEFAULT_DSH_COMMAND } from "../config.js";
import { runCli, truncate } from "../util.js";
import { estimateCost, type Usage } from "./deepseek.js";
import type { OfficeStore } from "./store.js";
import type { TermLineKind } from "./terminal.js";

/** 拆命令行：支持双引号包住带空格的路径 */
export function splitCommand(command: string): string[] {
  return [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
}

/** 叠加在 headless profile 上的 patch：只插入一台指向本中枢的 streamable-http MCP 服务器 */
export function dshPatchYaml(port: number): string {
  return [
    "# 由 Agent Office 生成：让 dsh 工位连接办公室 MCP（工具名 mcp__agent-office__*）",
    "- insert:",
    "    - id: mcp-agent-office",
    "      name: '@deepseek-ai/dsh-mcp-client'",
    "      config:",
    "        serverName: agent-office",
    "        transport: streamable-http",
    `        url: http://127.0.0.1:${port}/mcp`,
    "",
  ].join("\n");
}

export function writeDshPatch(dataDir: string, port: number): string {
  const dir = join(dataDir, "dsh");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "agent-office.patch.yml");
  writeFileSync(path, dshPatchYaml(port), "utf8");
  return path;
}

export function buildDshArgs(opts: { command: string; patchPath: string; sessionId?: string }): {
  bin: string;
  args: string[];
} {
  const [bin, ...pre] = splitCommand(opts.command);
  return {
    bin,
    args: [
      ...pre,
      "headless",
      "--patch",
      opts.patchPath,
      "--json",
      ...(opts.sessionId ? ["--session-id", opts.sessionId] : []),
      "-",
    ],
  };
}

/**
 * step_end.usage 是 dsh 的 TokenUsage：各项互不重叠，inputTokens 只含未命中缓存的输入，
 * 计费输入 = inputTokens + cacheReadTokens + cacheWriteTokens；换算成办公室的 Usage（in 含命中）。
 */
function readUsage(raw: unknown): Usage | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number };
  if (typeof u.inputTokens !== "number" || typeof u.outputTokens !== "number") return null;
  const hit = u.cacheReadTokens ?? 0;
  return { in: u.inputTokens + hit + (u.cacheWriteTokens ?? 0), out: u.outputTokens, hit };
}

/** headless --json 事件流 → 终端行 / 会话 id / 最终答案 / 用量 */
export class DshEventCollector {
  sessionId: string | undefined;
  finalText = "";
  lastText = "";
  turnEndReason: string | undefined;
  error: string | undefined;
  usage: Usage = { in: 0, out: 0, hit: 0 };

  constructor(
    private readonly term: (text: string, kind?: TermLineKind) => void,
    private readonly onSession?: (sessionId: string) => void,
  ) {}

  feed(line: string): void {
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    switch (e?.type) {
      case "session":
        if (typeof e.sessionId === "string") {
          this.sessionId = e.sessionId;
          this.onSession?.(e.sessionId);
          this.term(`会话就绪（dsh ${e.sessionId}）`, "info");
        }
        break;
      case "text":
        if (typeof e.text === "string" && e.text.trim()) {
          this.lastText = e.text;
          this.term(e.text, "out");
        }
        break;
      case "tool_call":
        this.term(`⚒ 调用工具 ${e.tool ?? "?"}`, "info");
        break;
      case "tool_result":
        // 实测成功状态是 completed
        if (e.status && e.status !== "completed") {
          this.term(`工具 ${e.callId ?? ""} 返回 ${e.status}`, "error");
        }
        break;
      case "status":
        if (e.phase === "step_end") {
          const u = readUsage(e.usage);
          if (u) {
            this.usage.in += u.in;
            this.usage.out += u.out;
            this.usage.hit += u.hit;
          }
        } else if (e.phase === "turn_end") {
          // 实测 reason 是对象：{ kind: "completed" | "error" | …, error?: { message, code } }
          const reason = e.reason;
          this.turnEndReason = typeof reason === "string" ? reason : reason?.kind;
          if (reason?.error?.message) {
            this.error = `${reason.error.code ? `${reason.error.code}: ` : ""}${reason.error.message}`;
            this.term(this.error, "error");
          }
        }
        break;
      case "error":
        this.error = String(e.message ?? "dsh 运行出错");
        this.term(this.error, "error");
        break;
      case "final":
        if (typeof e.text === "string") this.finalText = e.text;
        break;
    }
  }
}

/** 托管 DSH：dsh headless --json；会话 id 存 meta.dshSessionId 续聊，调用记入模型网关流水 */
export async function runDshTurn(
  agent: AgentCard,
  prompt: string,
  config: OfficeConfig,
  store: Pick<OfficeStore, "insertLlmCall">,
  io: {
    term: (text: string, kind?: TermLineKind) => void;
    registerKill?: (kill: () => void) => void;
    meta?: (patch: Record<string, unknown>) => void;
  },
): Promise<{ text: string; meta?: Record<string, unknown> }> {
  const meta = agent.meta as { dshSessionId?: string; sandbox?: string };
  const patchPath = writeDshPatch(config.dataDir, config.port);
  const { bin, args } = buildDshArgs({
    command: config.dshCommand || DEFAULT_DSH_COMMAND,
    patchPath,
    sessionId: meta.dshSessionId,
  });
  const env: Record<string, string> = {
    // headless 不读 GUI 存的凭据，只认启动环境；办公室有 Key 时补上
    ...(!process.env.DEEPSEEK_API_KEY && config.deepseek?.apiKey ? { DEEPSEEK_API_KEY: config.deepseek.apiKey } : {}),
    DSH_PERMISSION_MODE: meta.sandbox === "workspace-write" ? "workspace-write" : "read-only",
  };
  const collector = new DshEventCollector(io.term, (sessionId) => io.meta?.({ dshSessionId: sessionId }));
  const started = Date.now();
  const result = await runCli(bin, args, {
    cwd: agent.workspace ?? undefined,
    timeoutMs: config.codexTurnTimeoutMs,
    stdinData: prompt,
    registerKill: io.registerKill,
    env,
    onLine: (line) => collector.feed(line),
  });
  const failed = result.timedOut || result.code !== 0;
  store.insertLlmCall({
    agentId: agent.id,
    channel: "worker",
    provider: "dsh",
    model: "dsh",
    label: null,
    batch: null,
    status: failed ? "error" : "ok",
    inputTokens: collector.usage.in,
    outputTokens: collector.usage.out,
    cacheHitTokens: collector.usage.hit,
    costUsd: estimateCost(collector.usage),
    ms: Date.now() - started,
    error: failed ? truncate(collector.error || result.stderr || `退出码 ${result.code}`, 500) : null,
  });
  if (result.timedOut) {
    throw new Error(`dsh 运行超时（${Math.round(config.codexTurnTimeoutMs / 60000)} 分钟）`);
  }
  // 续接失败（会话 id 失效 / cwd 变了）时清掉 id，下一轮开新会话而不是一直撞墙
  if (result.code !== 0 && meta.dshSessionId && !collector.sessionId) io.meta?.({ dshSessionId: undefined });
  const text = collector.finalText || collector.lastText;
  if (result.code !== 0 && !text) {
    throw new Error(
      `dsh headless 退出码 ${result.code}${collector.turnEndReason ? `（${collector.turnEndReason}）` : ""}：${truncate(
        collector.error || result.stderr || result.stdout,
        400,
      )}`,
    );
  }
  // token 已经记入流水（insertLlmCall 会累计工位 token），不再返回 usage，避免重复计数
  return {
    text: text || "(无输出)",
    meta: collector.sessionId ? { dshSessionId: collector.sessionId } : undefined,
  };
}
