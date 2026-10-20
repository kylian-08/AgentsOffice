// 模型网关：Anthropic 兼容代理。DeepSeek 驱动的 Claude Code 工位把 ANTHROPIC_BASE_URL 指到这里，
// 中枢转发到 DeepSeek 的 Anthropic 兼容端点，同时按工位记账（token / 费用 / 耗时）。
import { randomBytes } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { DeepSeekConfig } from "../config.js";
import { estimateCost, type FetchLike } from "./deepseek.js";
import type { OfficeStore } from "./store.js";

export const GATEWAY_PREFIX = "/gateway/anthropic";
/** 工位归属头：Claude Code 经 ANTHROPIC_CUSTOM_HEADERS 带上 */
export const AGENT_HEADER = "x-office-agent";

export interface GatewayInfo {
  /** 给工位用的 ANTHROPIC_BASE_URL */
  baseUrl: string;
  /** 每次中枢启动随机生成；只发给中枢拉起的工位，防止本机其他进程白用 DeepSeek 额度 */
  token: string;
}

export function createGatewayInfo(port: number): GatewayInfo {
  return {
    baseUrl: `http://127.0.0.1:${port}${GATEWAY_PREFIX}`,
    token: `aog-${randomBytes(18).toString("hex")}`,
  };
}

/** 从 SSE 流里累计 usage（message_start 带输入，message_delta 带输出） */
export class SseUsageParser {
  usage = { in: 0, out: 0, hit: 0 };
  private rest = "";

  feed(chunk: string): void {
    const text = this.rest + chunk;
    const lines = text.split("\n");
    this.rest = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      let event: any;
      try {
        event = JSON.parse(line.slice(5).trim());
      } catch {
        continue;
      }
      const u = event?.type === "message_start" ? event.message?.usage : event?.usage;
      if (!u) continue;
      if (typeof u.input_tokens === "number") this.usage.in = Math.max(this.usage.in, u.input_tokens);
      if (typeof u.cache_read_input_tokens === "number") {
        this.usage.hit = Math.max(this.usage.hit, u.cache_read_input_tokens);
      }
      if (typeof u.output_tokens === "number") this.usage.out = Math.max(this.usage.out, u.output_tokens);
    }
  }
}

/** Claude Code 会按需请求 haiku/sonnet 等官方模型名，统一改写成 DeepSeek 模型 */
export function rewriteModel(model: unknown, ds: DeepSeekConfig): string {
  const name = typeof model === "string" ? model : "";
  return name.startsWith("deepseek") ? name : ds.anthropicModel || ds.model;
}

const PASS_HEADERS = ["anthropic-version", "anthropic-beta", "content-type", "accept"];

export function registerGateway(
  app: FastifyInstance,
  deps: {
    store: OfficeStore;
    deepseek: () => DeepSeekConfig;
    info: GatewayInfo;
    fetchImpl?: FetchLike;
  },
): void {
  const doFetch = deps.fetchImpl ?? (fetch as FetchLike);

  app.all(`${GATEWAY_PREFIX}/*`, async (request, reply) => {
    const auth =
      (request.headers["x-api-key"] as string | undefined) ??
      (request.headers.authorization as string | undefined)?.replace(/^Bearer\s+/i, "");
    if (auth !== deps.info.token) {
      return reply.code(401).send({ type: "error", error: { type: "authentication_error", message: "网关令牌无效" } });
    }
    const ds = deps.deepseek();
    if (!ds.apiKey) {
      return reply
        .code(503)
        .send({ type: "error", error: { type: "api_error", message: "模型网关未配置 DeepSeek API Key" } });
    }
    const rawAgent = request.headers[AGENT_HEADER];
    const agentId = typeof rawAgent === "string" && deps.store.getAgentById(rawAgent) ? rawAgent : null;
    const rest = (request.params as { "*": string })["*"] ?? "";
    const query = request.url.includes("?") ? request.url.slice(request.url.indexOf("?")) : "";
    const target = `${ds.anthropicBaseUrl.replace(/\/+$/, "")}/${rest}${query}`;

    let body: Record<string, any> | undefined;
    let model = ds.anthropicModel || ds.model;
    if (request.method !== "GET" && request.body && typeof request.body === "object") {
      body = { ...(request.body as Record<string, any>) };
      if ("model" in body) {
        body.model = rewriteModel(body.model, ds);
        model = body.model;
      }
    }

    const headers: Record<string, string> = {
      "x-api-key": ds.apiKey,
      authorization: `Bearer ${ds.apiKey}`,
    };
    for (const h of PASS_HEADERS) {
      const v = request.headers[h];
      if (typeof v === "string") headers[h] = v;
    }

    const started = Date.now();
    const record = (status: "ok" | "error", usage: { in: number; out: number; hit: number }, error?: string) => {
      // count_tokens 等辅助端点不计费、不记流水
      if (!rest.endsWith("messages")) return;
      deps.store.insertLlmCall({
        agentId,
        channel: "gateway",
        provider: "deepseek",
        model,
        label: null,
        batch: null,
        status,
        inputTokens: usage.in,
        outputTokens: usage.out,
        cacheHitTokens: usage.hit,
        costUsd: status === "ok" ? estimateCost(usage) : 0,
        ms: Date.now() - started,
        error: error ?? null,
      });
    };

    let upstream: Response;
    try {
      upstream = await doFetch(target, {
        method: request.method,
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(ds.timeoutSec * 1000 * 3),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      record("error", { in: 0, out: 0, hit: 0 }, message);
      return reply
        .code(502)
        .send({ type: "error", error: { type: "api_error", message: `网关转发失败：${message}` } });
    }

    const contentType = upstream.headers.get("content-type") ?? "application/json";
    if (!upstream.ok || !contentType.includes("text/event-stream") || !upstream.body) {
      const text = await upstream.text();
      let usage = { in: 0, out: 0, hit: 0 };
      try {
        const u = JSON.parse(text)?.usage;
        if (u) usage = { in: u.input_tokens ?? 0, out: u.output_tokens ?? 0, hit: u.cache_read_input_tokens ?? 0 };
      } catch {
        /* 非 JSON 响应 */
      }
      record(upstream.ok ? "ok" : "error", usage, upstream.ok ? undefined : text.slice(0, 300));
      return reply.code(upstream.status).header("content-type", contentType).send(text);
    }

    // 流式：边转发边累计 usage
    reply.hijack();
    reply.raw.writeHead(upstream.status, {
      "content-type": contentType,
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const parser = new SseUsageParser();
    const decoder = new TextDecoder();
    let failed: string | undefined;
    try {
      for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
        parser.feed(decoder.decode(chunk, { stream: true }));
        reply.raw.write(chunk);
      }
    } catch (error) {
      failed = error instanceof Error ? error.message : String(error);
    } finally {
      reply.raw.end();
      record(failed ? "error" : "ok", parser.usage, failed);
    }
  });
}
