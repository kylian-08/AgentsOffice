import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DEEPSEEK_DEFAULTS, type OfficeConfig } from "../src/config.js";
import { OfficeBus } from "../src/domain/bus.js";
import { buildDshArgs, DshEventCollector, dshPatchYaml, runDshTurn, splitCommand } from "../src/domain/dsh.js";
import { OfficeService } from "../src/domain/office.js";
import { createManagedDispatcher } from "../src/domain/runners.js";
import { OfficeStore } from "../src/domain/store.js";

const FAKE = resolve(__dirname, "fixtures/fake-dsh.mjs");

function makeConfig(): OfficeConfig {
  return {
    port: 4599,
    dataDir: mkdtempSync(join(tmpdir(), "dsh-")),
    cursorModel: "x",
    codexTurnTimeoutMs: 30_000,
    deepseek: { ...DEEPSEEK_DEFAULTS, apiKey: "sk-test" },
    dshCommand: `node "${FAKE}"`,
  };
}

describe("DeepSeek Harness（dsh）托管运行器", () => {
  it("命令拆分支持带引号的路径；参数按 headless 契约组装，续接时带 --session-id，任务走 stdin", () => {
    expect(splitCommand('node "C:/a b/fake.mjs" --x')).toEqual(["node", "C:/a b/fake.mjs", "--x"]);
    expect(buildDshArgs({ command: "npx -y @deepseek-ai/dsh", patchPath: "p.yml" })).toEqual({
      bin: "npx",
      args: ["-y", "@deepseek-ai/dsh", "headless", "--patch", "p.yml", "--json", "-"],
    });
    expect(buildDshArgs({ command: "dsh", patchPath: "p.yml", sessionId: "session-1" }).args).toEqual([
      "headless",
      "--patch",
      "p.yml",
      "--json",
      "--session-id",
      "session-1",
      "-",
    ]);
  });

  it("patch 插入一台指向本中枢的 streamable-http MCP 服务器", () => {
    const yaml = dshPatchYaml(4527);
    expect(yaml).toContain("- insert:");
    expect(yaml).toContain("name: '@deepseek-ai/dsh-mcp-client'");
    expect(yaml).toContain("serverName: agent-office");
    expect(yaml).toContain("url: http://127.0.0.1:4527/mcp");
  });

  it("事件收集：session / text / tool_call / step_end 用量 / final", () => {
    const lines: string[] = [];
    const sessions: string[] = [];
    const c = new DshEventCollector((t) => lines.push(t), (s) => sessions.push(s));
    for (const e of [
      { type: "session", sessionId: "session-9" },
      { type: "tool_call", tool: "bash" },
      { type: "status", phase: "step_end", usage: { inputTokens: 10, outputTokens: 2 } },
      // 真实 dsh：inputTokens 不含缓存命中，命中单独在 cacheReadTokens
      { type: "status", phase: "step_end", usage: { inputTokens: 5, outputTokens: 1, cacheReadTokens: 3 } },
      { type: "text", text: "中间回复" },
      { type: "status", phase: "turn_end", reason: { kind: "completed" } },
      { type: "final", text: "最终答案" },
    ]) {
      c.feed(JSON.stringify(e));
    }
    c.feed("不是 JSON");
    expect(sessions).toEqual(["session-9"]);
    expect(c.usage).toEqual({ in: 18, out: 3, hit: 3 });
    expect(c.finalText).toBe("最终答案");
    expect(c.turnEndReason).toBe("completed");
    expect(lines).toContain("⚒ 调用工具 bash");
  });

  it("端到端（伪 dsh）：首轮拿到会话 id 并记流水，第二轮续接；只读工位映射 read-only 权限", async () => {
    const config = makeConfig();
    const store = new OfficeStore(":memory:");
    const agent = store.registerAgent({ name: "dsh-1", kind: "dsh-managed", meta: { sandbox: "read-only" } });
    const metas: Array<Record<string, unknown>> = [];
    const terms: string[] = [];
    const io = { term: (t: string) => terms.push(t), meta: (p: Record<string, unknown>) => metas.push(p) };

    const r1 = await runDshTurn(agent, "第一轮任务", config, store, io);
    expect(r1.text).toBe("完成：新会话");
    expect(r1.meta).toEqual({ dshSessionId: "session-fake-1" });
    expect(metas[0]).toEqual({ dshSessionId: "session-fake-1" });
    const echo = JSON.parse(terms.find((t) => t.startsWith("ECHO "))!.slice(5));
    expect(echo.task).toBe("第一轮任务");
    expect(echo.mode).toBe("read-only");
    expect(echo.key).toBe("set");
    expect(echo.argv.slice(0, 3)).toEqual(["headless", "--patch", join(config.dataDir, "dsh", "agent-office.patch.yml")]);
    expect(readFileSync(join(config.dataDir, "dsh", "agent-office.patch.yml"), "utf8")).toContain("127.0.0.1:4599/mcp");
    expect(store.listLlmCalls(5)[0]).toMatchObject({ agentId: agent.id, provider: "dsh", inputTokens: 120, outputTokens: 30, status: "ok" });

    store.updateAgentMeta(agent.id, { dshSessionId: "session-fake-1" });
    const r2 = await runDshTurn(store.getAgentById(agent.id)!, "继续", config, store, io);
    expect(r2.text).toBe("完成：续接");
  });

  it("轮次内失败（真实 dsh 的 turn_end.reason 是对象）：错误信息透出，不吞成空回复", () => {
    const c = new DshEventCollector(() => {});
    c.feed(
      JSON.stringify({
        type: "status",
        phase: "turn_end",
        reason: { kind: "error", error: { message: "no API key", code: "MISSING_CREDENTIAL" } },
      }),
    );
    c.feed(JSON.stringify({ type: "final", text: "" }));
    expect(c.turnEndReason).toBe("error");
    expect(c.error).toBe("MISSING_CREDENTIAL: no API key");
  });

  it("续接的会话已失效：报错并清掉 dshSessionId，下一轮开新会话", async () => {
    const config = makeConfig();
    const store = new OfficeStore(":memory:");
    const agent = store.registerAgent({ name: "dsh-2", kind: "dsh-managed", meta: { dshSessionId: "session-gone" } });
    const metas: Array<Record<string, unknown>> = [];
    await expect(
      runDshTurn(agent, "x", config, store, { term: () => {}, meta: (p) => metas.push(p) }),
    ).rejects.toThrow(/no persisted session/);
    expect(metas).toContainEqual({ dshSessionId: undefined });
    expect(store.listLlmCalls(5)[0]).toMatchObject({ status: "error" });
  });

  it("编队：spawn_agent(runtime=dsh) 派生的 DSH 下级被派活后执行并自动汇报上级", async () => {
    const config = makeConfig();
    const office = new OfficeService(new OfficeStore(":memory:"), new OfficeBus());
    office.setManagedDispatcher(createManagedDispatcher(office, config));
    office.store.registerAgent({ name: "lead", kind: "claude-cli" });
    const spawned = office.team.spawn({ parentName: "lead", runtime: "dsh", name: "dsh-工", instructions: "跑测试" });
    expect(spawned.ok && spawned.agent.kind).toBe("dsh-managed");
    const assigned = office.team.assign({ fromName: "lead", targetName: "dsh-工", task: "运行测试并汇报" });
    expect(assigned.ok && assigned.routed).toBe("managed");
    const waited = await office.team.wait({ callerName: "lead", names: ["dsh-工"], until: "all", timeoutSec: 20, pollMs: 50 });
    expect(waited.ok && waited.done).toBe(true);
    const agent = office.store.getAgentByName("dsh-工")!;
    expect((agent.meta as { dshSessionId?: string }).dshSessionId).toBe("session-fake-1");
    const reports = office.store.listMessages(50).filter((m) => m.text.includes("【下级汇报】"));
    expect(reports.some((m) => m.text.startsWith("@lead") && m.text.includes("完成：新会话"))).toBe(true);
  });
});
