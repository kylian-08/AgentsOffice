import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DEEPSEEK_DEFAULTS, type DeepSeekConfig, type OfficeConfig } from "../src/config.js";
import { OfficeBus } from "../src/domain/bus.js";
import { chat, delegate, estimateCost, formatDelegateResults, type FetchLike } from "../src/domain/deepseek.js";
import { AGENT_HEADER, GATEWAY_PREFIX, SseUsageParser, registerGateway, rewriteModel } from "../src/domain/gateway.js";
import { OfficeService } from "../src/domain/office.js";
import { runDeepSeekTurn } from "../src/domain/runners.js";
import { OfficeStore } from "../src/domain/store.js";

const DS: DeepSeekConfig = { ...DEEPSEEK_DEFAULTS, apiKey: "sk-test", anthropicModel: "deepseek-flash" };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const completion = (text: string, usage = { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 40 }) =>
  json({ choices: [{ message: { content: text }, finish_reason: "stop" }], usage });

describe("DeepSeek 调用与计费", () => {
  it("非峰时 5 折；缓存命中按低价计", () => {
    const offPeak = new Date("2026-10-18T12:00:00Z"); // 周日
    const peak = new Date("2026-10-19T02:00:00Z"); // 周一 UTC 02 点
    const u = { in: 1_000_000, hit: 0, out: 0 };
    expect(estimateCost(u, peak)).toBeCloseTo(0.3);
    expect(estimateCost(u, offPeak)).toBeCloseTo(0.15);
    expect(estimateCost({ in: 1_000_000, hit: 1_000_000, out: 0 }, peak)).toBeCloseTo(0.006);
  });

  it("chat：429 退避重试后成功，解析 usage", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => (++calls === 1 ? json({ error: "busy" }, 429) : completion("好"));
    const r = await chat(DS, [{ role: "user", content: "hi" }], { fetchImpl, retryDelayMs: 1 });
    expect(calls).toBe(2);
    expect(r.text).toBe("好");
    expect(r.usage).toEqual({ in: 100, out: 20, hit: 40 });
  });

  it("chat：没配 Key 直接报可读错误", async () => {
    await expect(chat({ ...DS, apiKey: "" }, [])).rejects.toThrow(/DeepSeek API Key/);
  });

  it("delegate：files 拼进 prompt、output_path 去围栏落盘、每个任务一条流水并归属工位", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ds-"));
    const store = new OfficeStore(":memory:");
    const agent = store.registerAgent({ name: "claude-boss", kind: "claude-cli" });
    const prompts: string[] = [];
    const fetchImpl: FetchLike = async (_url, init) => {
      const body = JSON.parse(String(init.body));
      prompts.push(body.messages.at(-1).content);
      return completion("```ts\nexport const a = 1;\n```");
    };
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(dir, "in.txt"), "原文内容");
    const { results } = await delegate(
      DS,
      store,
      {
        label: "测试批次",
        cwd: dir,
        agentId: agent.id,
        tasks: [{ prompt: "翻译", files: ["in.txt"], output_path: "out/a.ts" }, { prompt: "第二个" }],
      },
      fetchImpl,
    );
    expect(results.every((r) => r.ok)).toBe(true);
    expect(prompts[0]).toContain("----- FILE: in.txt -----\n原文内容");
    expect(readFileSync(join(dir, "out/a.ts"), "utf8")).toBe("export const a = 1;\n");
    const calls = store.listLlmCalls(10);
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c.agentId === agent.id && c.channel === "delegate" && c.label === "测试批次")).toBe(true);
    expect(store.llmTotals(0).calls).toBe(2);
  });

  it("formatDelegateResults：超长结果落盘只回预览；全失败标 isError", () => {
    const dir = mkdtempSync(join(tmpdir(), "ds-res-"));
    const big = { id: "1", ok: true, text: "x".repeat(70_000), usage: { in: 1, out: 1, hit: 0 }, cost: 0, ms: 10 };
    const out = formatDelegateResults("b1", [big], dir);
    expect(out.text).toContain("完整内容已写入");
    expect(readFileSync(join(dir, "b1.md"), "utf8").length).toBeGreaterThan(70_000);
    expect(formatDelegateResults("b2", [{ id: "1", ok: false, error: "炸了", ms: 1 }], dir).isError).toBe(true);
  });
});

describe("模型网关", () => {
  const apps: Array<{ close: () => Promise<unknown> }> = [];
  afterEach(async () => {
    while (apps.length) await apps.pop()!.close();
  });

  function setup(fetchImpl: FetchLike, ds: DeepSeekConfig = DS) {
    const store = new OfficeStore(":memory:");
    const agent = store.registerAgent({ name: "ds-coder", kind: "claude-managed" });
    const app = Fastify();
    const seen: Array<{ url: string; init: RequestInit }> = [];
    registerGateway(app, {
      store,
      deepseek: () => ds,
      info: { baseUrl: "http://x", token: "aog-t" },
      fetchImpl: async (url, init) => {
        seen.push({ url, init });
        return fetchImpl(url, init);
      },
    });
    apps.push(app);
    return { app, store, agent, seen };
  }

  it("令牌不对返回 401；没配 Key 返回 503", async () => {
    const { app } = setup(async () => json({}));
    const r1 = await app.inject({ method: "POST", url: `${GATEWAY_PREFIX}/v1/messages`, headers: { "x-api-key": "bad" }, payload: {} });
    expect(r1.statusCode).toBe(401);
    const noKey = setup(async () => json({}), { ...DS, apiKey: "" });
    const r2 = await noKey.app.inject({
      method: "POST",
      url: `${GATEWAY_PREFIX}/v1/messages`,
      headers: { authorization: "Bearer aog-t" },
      payload: {},
    });
    expect(r2.statusCode).toBe(503);
  });

  it("非流式：改写官方模型名、换上 DeepSeek Key 转发，按工位记账", async () => {
    const { app, store, agent, seen } = setup(async () =>
      json({ content: [{ type: "text", text: "ok" }], usage: { input_tokens: 50, output_tokens: 7 } }),
    );
    const r = await app.inject({
      method: "POST",
      url: `${GATEWAY_PREFIX}/v1/messages?beta=true`,
      headers: { "x-api-key": "aog-t", [AGENT_HEADER]: agent.id, "anthropic-version": "2023-06-01" },
      payload: { model: "claude-haiku-4-5", messages: [] },
    });
    expect(r.statusCode).toBe(200);
    expect(seen[0].url).toBe("https://api.deepseek.com/anthropic/v1/messages?beta=true");
    expect(JSON.parse(String(seen[0].init.body)).model).toBe("deepseek-flash");
    const headers = seen[0].init.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("sk-test");
    expect(headers["anthropic-version"]).toBe("2023-06-01");
    const [call] = store.listLlmCalls(5);
    expect(call).toMatchObject({ agentId: agent.id, channel: "gateway", inputTokens: 50, outputTokens: 7, status: "ok" });
  });

  it("count_tokens 等辅助端点不记流水", async () => {
    const { app, store } = setup(async () => json({ input_tokens: 3 }));
    await app.inject({
      method: "POST",
      url: `${GATEWAY_PREFIX}/v1/messages/count_tokens`,
      headers: { "x-api-key": "aog-t" },
      payload: { model: "x" },
    });
    expect(store.listLlmCalls(5)).toHaveLength(0);
  });

  it("流式：原样转发 SSE，并从 message_start/message_delta 累计 usage", async () => {
    const sse =
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":80,"cache_read_input_tokens":30,"output_tokens":1}}}\n\n' +
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":12}}\n\n';
    const { app, store } = setup(
      async () => new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );
    const r = await app.inject({
      method: "POST",
      url: `${GATEWAY_PREFIX}/v1/messages`,
      headers: { "x-api-key": "aog-t" },
      payload: { model: "claude-sonnet-4-5", stream: true },
    });
    expect(r.body).toBe(sse);
    const [call] = store.listLlmCalls(5);
    expect(call).toMatchObject({ inputTokens: 80, cacheHitTokens: 30, outputTokens: 12, agentId: null });
  });

  it("上游连不上返回 502 并记一条失败流水", async () => {
    const { app, store } = setup(async () => {
      throw new Error("ECONNREFUSED");
    });
    const r = await app.inject({
      method: "POST",
      url: `${GATEWAY_PREFIX}/v1/messages`,
      headers: { "x-api-key": "aog-t" },
      payload: { model: "x" },
    });
    expect(r.statusCode).toBe(502);
    expect(store.listLlmCalls(5)[0]).toMatchObject({ status: "error" });
  });

  it("SseUsageParser 能跨 chunk 拼接半行；rewriteModel 保留 deepseek 模型名", () => {
    const p = new SseUsageParser();
    p.feed('data: {"type":"message_delta","usa');
    p.feed('ge":{"output_tokens":9}}\n');
    expect(p.usage.out).toBe(9);
    expect(rewriteModel("deepseek-pro", DS)).toBe("deepseek-pro");
    expect(rewriteModel("claude-opus-4", DS)).toBe("deepseek-flash");
  });
});

describe("DeepSeek 托管工位", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("带上历史多轮上下文，记一条 worker 流水，提示词入历史", async () => {
    const office = new OfficeService(new OfficeStore(":memory:"), new OfficeBus());
    const agent = office.store.registerAgent({ name: "ds-writer", kind: "deepseek-managed" });
    office.store.appendHistory(agent.id, "prompt", "上一轮问题");
    let sent: any;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent = JSON.parse(String(init.body));
      return completion("这是回复");
    });
    const config = { deepseek: DS } as OfficeConfig;
    const r = await runDeepSeekTurn(agent, "新问题", config, office);
    expect(r.text).toBe("这是回复");
    expect(sent.messages[1]).toEqual({ role: "user", content: "上一轮问题" });
    expect(sent.messages.at(-1)).toEqual({ role: "user", content: "新问题" });
    expect(office.store.listLlmCalls(5)[0]).toMatchObject({ agentId: agent.id, channel: "worker" });
  });
});
