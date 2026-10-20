// DeepSeek 调用、批量委派与计费（移植自本地 DeepClaude 的 lib/deepseek.js）
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { DeepSeekConfig } from "../config.js";
import { uuid } from "../util.js";
import type { OfficeStore } from "./store.js";

/** deepseek-flash 价格（USD / 1M tokens，峰时价；非峰时 5 折） */
const PRICE = { hit: 0.006, miss: 0.3, out: 1.2 };

export interface Usage {
  in: number;
  out: number;
  hit: number;
}

export function isPeak(d = new Date()): boolean {
  const day = d.getUTCDay();
  const h = d.getUTCHours();
  return day >= 1 && day <= 5 && ((h >= 1 && h < 4) || (h >= 6 && h < 10));
}

export function estimateCost(u: Usage, at = new Date()): number {
  const factor = isPeak(at) ? 1 : 0.5;
  const miss = Math.max(0, u.in - u.hit);
  return (factor * (u.hit * PRICE.hit + miss * PRICE.miss + u.out * PRICE.out)) / 1e6;
}

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 单次 chat/completions，429/5xx/网络错误指数退避重试 3 次 */
export async function chat(
  ds: DeepSeekConfig,
  messages: ChatMessage[],
  opts: { json?: boolean; maxTokens?: number; thinking?: boolean; fetchImpl?: FetchLike; retryDelayMs?: number } = {},
): Promise<{ text: string; finish: string | undefined; usage: Usage }> {
  if (!ds.apiKey) {
    throw new Error("未配置 DeepSeek API Key：在 ~/.agent-office/config.json 的 deepseek.apiKey 填写，或设置 DEEPSEEK_API_KEY");
  }
  const doFetch = opts.fetchImpl ?? (fetch as FetchLike);
  const base = opts.retryDelayMs ?? 1000;
  const body: Record<string, unknown> = {
    model: ds.model,
    messages,
    max_tokens: opts.maxTokens || ds.maxTokens,
    thinking: { type: (opts.thinking ?? ds.thinking) ? "enabled" : "disabled" },
  };
  if (opts.json) body.response_format = { type: "json_object" };
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await doFetch(`${ds.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${ds.apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(ds.timeoutSec * 1000),
      });
    } catch (error) {
      if (attempt < 3) {
        await sleep(base * 2 ** attempt);
        continue;
      }
      throw error;
    }
    if (res.ok) {
      const data = (await res.json()) as any;
      const choice = data.choices?.[0] ?? {};
      const u = data.usage ?? {};
      return {
        text: choice.message?.content ?? "",
        finish: choice.finish_reason,
        usage: {
          in: u.prompt_tokens ?? 0,
          out: u.completion_tokens ?? 0,
          hit: u.prompt_cache_hit_tokens ?? 0,
        },
      };
    }
    const errText = await res.text();
    if (attempt < 3 && (res.status === 429 || res.status >= 500)) {
      await sleep(base * 2 ** attempt);
      continue;
    }
    throw new Error(`DeepSeek HTTP ${res.status}: ${errText.slice(0, 300)}`);
  }
}

export interface DelegateTask {
  id?: string;
  prompt: string;
  system?: string;
  files?: string[];
  output_path?: string;
}

export interface DelegateResult {
  id: string;
  ok: boolean;
  text?: string;
  usage?: Usage;
  cost?: number;
  finish?: string;
  outPath?: string;
  error?: string;
  ms: number;
}

async function pool<T, R>(items: T[], n: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  return out;
}

/** 整段回复只是一个代码块时，落盘去掉 ``` 围栏 */
function stripFence(text: string): string {
  const m = text.trim().match(/^```[\w.+-]*\r?\n([\s\S]*?)\r?\n```$/);
  return m ? `${m[1]}\n` : text;
}

/**
 * 批量委派：彼此独立的子任务并发跑 DeepSeek，每个任务一条网关流水。
 * files 由中枢读取拼进 prompt（不占调用方上下文），output_path 直接落盘。
 */
export async function delegate(
  ds: DeepSeekConfig,
  store: OfficeStore,
  args: {
    tasks: DelegateTask[];
    label?: string;
    system?: string;
    json?: boolean;
    thinking?: boolean;
    max_tokens?: number;
    concurrency?: number;
    cwd?: string;
    agentId?: string | null;
  },
  fetchImpl?: FetchLike,
): Promise<{ batch: string; results: DelegateResult[] }> {
  if (!Array.isArray(args.tasks) || args.tasks.length === 0) throw new Error("tasks 不能为空");
  const batch = uuid().slice(0, 6);
  const cwd = args.cwd || process.cwd();
  const concurrency = Math.max(1, Math.min(Number(args.concurrency) || ds.concurrency, 64));
  const results = await pool(args.tasks, concurrency, async (task, idx) => {
    const id = task.id || String(idx + 1);
    const start = Date.now();
    try {
      let content = task.prompt || "";
      for (const f of task.files ?? []) {
        content += `\n\n----- FILE: ${f} -----\n${readFileSync(resolve(cwd, f), "utf8")}`;
      }
      const system = [args.system, task.system].filter(Boolean).join("\n\n");
      const messages: ChatMessage[] = [
        ...(system ? [{ role: "system" as const, content: system }] : []),
        { role: "user", content },
      ];
      const r = await chat(ds, messages, {
        json: args.json,
        maxTokens: args.max_tokens,
        thinking: args.thinking,
        fetchImpl,
      });
      const cost = estimateCost(r.usage);
      let outPath: string | undefined;
      if (task.output_path) {
        outPath = resolve(cwd, task.output_path);
        mkdirSync(dirname(outPath), { recursive: true });
        writeFileSync(outPath, stripFence(r.text));
      }
      const ms = Date.now() - start;
      store.insertLlmCall({
        agentId: args.agentId ?? null,
        channel: "delegate",
        provider: "deepseek",
        model: ds.model,
        label: args.label ?? null,
        batch,
        status: "ok",
        inputTokens: r.usage.in,
        outputTokens: r.usage.out,
        cacheHitTokens: r.usage.hit,
        costUsd: cost,
        ms,
        error: null,
      });
      return { id, ok: true, text: r.text, usage: r.usage, cost, finish: r.finish, outPath, ms };
    } catch (error) {
      const ms = Date.now() - start;
      const message = error instanceof Error ? error.message : String(error);
      store.insertLlmCall({
        agentId: args.agentId ?? null,
        channel: "delegate",
        provider: "deepseek",
        model: ds.model,
        label: args.label ?? null,
        batch,
        status: "error",
        inputTokens: 0,
        outputTokens: 0,
        cacheHitTokens: 0,
        costUsd: 0,
        ms,
        error: message.slice(0, 500),
      });
      return { id, ok: false, error: message, ms };
    }
  });
  return { batch, results };
}

const MAX_INLINE_CHARS = 60_000;

/** 委派结果排版；过长时整份落到 resultsDir，只回预览 */
export function formatDelegateResults(
  batch: string,
  results: DelegateResult[],
  resultsDir: string,
): { text: string; isError: boolean } {
  const ok = results.filter((r) => r.ok);
  const tok = ok.reduce((a, r) => ({ in: a.in + r.usage!.in, out: a.out + r.usage!.out }), { in: 0, out: 0 });
  const cost = ok.reduce((a, r) => a + (r.cost ?? 0), 0);
  const header = `批次 ${batch}：${ok.length}/${results.length} 成功 · 输入 ${tok.in} / 输出 ${tok.out} tokens · 估算 $${cost.toFixed(4)}`;
  const sections = results.map((r) => {
    if (!r.ok) return `### [${r.id}] ❌ 失败\n${r.error}`;
    const warn = r.finish === "length" ? " ⚠️输出被 max_tokens 截断" : "";
    const meta = `(${(r.ms / 1000).toFixed(1)}s, ${r.usage!.out} tok${warn})`;
    if (r.outPath) return `### [${r.id}] ✅ ${meta}\n已写入 ${r.outPath}（${r.text!.length} 字符）`;
    return `### [${r.id}] ✅ ${meta}\n${r.text}`;
  });
  let body = sections.join("\n\n");
  if (body.length > MAX_INLINE_CHARS) {
    mkdirSync(resultsDir, { recursive: true });
    const file = resolve(resultsDir, `${batch}.md`);
    writeFileSync(file, `${header}\n\n${body}`);
    body = `结果过长（${body.length} 字符），完整内容已写入 ${file}，请按需分段读取。\n\n预览：\n${body.slice(0, 4000)}…`;
  }
  return { text: `${header}\n\n${body}`, isError: ok.length === 0 };
}
