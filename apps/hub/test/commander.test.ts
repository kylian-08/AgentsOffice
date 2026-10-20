import { describe, expect, it } from "vitest";
import type { AgentCard } from "@agent-office/protocol";
import type { OfficeConfig } from "../src/config.js";
import { OfficeBus } from "../src/domain/bus.js";
import { buildTranscript, COMMANDER_ROLE } from "../src/domain/commander.js";
import { OfficeService } from "../src/domain/office.js";
import { buildCodexExecArgs, createManagedDispatcher, type TurnRunner } from "../src/domain/runners.js";
import { OfficeStore } from "../src/domain/store.js";

const config = { port: 4599, dataDir: ".", cursorModel: "x", codexTurnTimeoutMs: 30_000 } as OfficeConfig;

/** 用假运行器记录每轮收到的 kind 与提示词 */
function makeOffice() {
  const office = new OfficeService(new OfficeStore(":memory:"), new OfficeBus());
  const calls: Array<{ kind: string; prompt: string; meta: Record<string, unknown> }> = [];
  const fake =
    (reply: string, meta: Record<string, unknown> = {}): TurnRunner =>
    async (agent: AgentCard, prompt: string) => {
      calls.push({ kind: agent.kind, prompt, meta: agent.meta });
      return { text: reply, meta };
    };
  office.setManagedDispatcher(
    createManagedDispatcher(office, config, {
      "claude-managed": fake("Claude 的回复", { sessionId: "claude-sess-1" }),
      "dsh-managed": fake("DSH 的回复", { dshSessionId: "session-dsh-1" }),
      "codex-managed": fake("Codex 的回复", { threadId: "thread-1" }),
    }),
  );
  return { office, calls };
}

async function waitIdle(office: OfficeService, id: string) {
  for (let i = 0; i < 100 && !office.isIdle(id); i++) await new Promise((r) => setTimeout(r, 20));
}

describe("指挥台", () => {
  it("buildTranscript：只保留指令/用户/回复，去重连续重复，超长时从最新往前截取", () => {
    const t = buildTranscript([
      { kind: "cmd", text: "→ 老板：做个登录页" },
      { kind: "info", text: "⚒ 调用工具 Write" },
      { kind: "out", text: "已完成登录页" },
      { kind: "final", text: "已完成登录页" },
      { kind: "prompt", text: "再加验证码" },
    ]);
    expect(t).toBe("【指令】老板：做个登录页\n【回复】已完成登录页\n【用户】再加验证码");
    const long = buildTranscript(
      Array.from({ length: 50 }, (_, i) => ({ kind: "out", text: `第${i}条`.padEnd(100, "x") })),
      1000,
    );
    expect(long.startsWith("……（更早的记录已省略）")).toBe(true);
    expect(long).toContain("第49条");
    expect(long).not.toContain("第0条");
  });

  it("创建指挥官：顶层、可写、任「指挥官」职位、带指挥职责与选定模型", () => {
    const { office } = makeOffice();
    const r = office.commanders.create({ runtime: "claude", model: "claude-opus-5-5", workspace: "C:/proj" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.agent.kind).toBe("claude-managed");
    expect(r.agent.parentId ?? null).toBeNull();
    expect(r.agent.meta).toMatchObject({
      commander: true,
      modelChoice: "claude-opus-5-5",
      sandbox: "workspace-write",
      title: COMMANDER_ROLE,
    });
    expect((r.agent.meta as { instructions: string }).instructions).toContain("spawn_agent");
    expect(office.commanders.list().map((a) => a.id)).toEqual([r.agent.id]);
    // 同名再建自动加后缀
    const r2 = office.commanders.create({ runtime: "claude" });
    expect(r2.ok && r2.agent.name).not.toBe(r.agent.name);
  });

  it("托管指挥官换模型接管：原地换 kind，清旧会话凭证，下一轮带上历史，跑完清除接管上下文", async () => {
    const { office, calls } = makeOffice();
    const created = office.commanders.create({ runtime: "claude" });
    if (!created.ok) throw new Error(created.error);
    const id = created.agent.id;
    const name = created.agent.name;

    office.sendMessage({ fromName: office.bossName(), text: `@${name} 设计一个缓存层` });
    await waitIdle(office, id);
    expect(office.store.getAgentById(id)!.meta).toMatchObject({ sessionId: "claude-sess-1" });

    const t = office.commanders.takeover(id, { runtime: "dsh" });
    expect(t.ok && t.inPlace).toBe(true);
    const after = office.store.getAgentById(id)!;
    expect(after.kind).toBe("dsh-managed");
    expect((after.meta as { sessionId?: string }).sessionId).toBeUndefined();
    expect((after.meta as { takeoverContext?: string }).takeoverContext).toContain("设计一个缓存层");

    office.sendMessage({ fromName: office.bossName(), text: `@${name} 继续，补上失效策略` });
    await waitIdle(office, id);
    const last = calls.at(-1)!;
    expect(last.kind).toBe("dsh-managed");
    expect(last.prompt).toContain("【会话接管】");
    expect(last.prompt).toContain("Claude 的回复");
    expect(last.prompt).toContain("补上失效策略");
    const done = office.store.getAgentById(id)!.meta as { takeoverContext?: string; dshSessionId?: string };
    expect(done.takeoverContext).toBeUndefined();
    expect(done.dshSessionId).toBe("session-dsh-1");
    // 再一轮不再重复注入
    office.sendMessage({ fromName: office.bossName(), text: `@${name} 收尾` });
    await waitIdle(office, id);
    expect(calls.at(-1)!.prompt).not.toContain("【会话接管】");
  });

  it("手工会话被接管：新建一位指挥官继承历史与工作目录，原会话不动", async () => {
    const { office, calls } = makeOffice();
    const manual = office.store.registerAgent({ name: "claude-abc123", kind: "claude-cli", workspace: "D:/repo" });
    office.store.appendHistory(manual.id, "prompt", "帮我排查内存泄漏");
    office.store.appendHistory(manual.id, "final", "定位到 cache.ts 的监听器未释放");

    const t = office.commanders.takeover(manual.id, { runtime: "codex", model: "gpt-5.6" });
    if (!t.ok) throw new Error(t.error);
    expect(t.inPlace).toBe(false);
    expect(t.agent.name).toBe("claude-abc123-接管");
    expect(t.agent.kind).toBe("codex-managed");
    expect(t.agent.workspace).toBe("D:/repo");
    expect(t.agent.meta).toMatchObject({ commander: true, modelChoice: "gpt-5.6" });
    expect(office.store.getAgentById(manual.id)!.kind).toBe("claude-cli");

    office.sendMessage({ fromName: office.bossName(), text: `@${t.agent.name} 把它修掉` });
    await waitIdle(office, t.agent.id);
    expect(calls.at(-1)!.prompt).toContain("定位到 cache.ts 的监听器未释放");
  });

  it("执行中的工位不能接管；老板/主管不能接管", () => {
    const { office } = makeOffice();
    const created = office.commanders.create({ runtime: "claude" });
    if (!created.ok) throw new Error(created.error);
    office.store.setAgentStatus(created.agent.id, "busy");
    const r = office.commanders.takeover(created.agent.id, { runtime: "dsh" });
    expect(r.ok).toBe(false);
    const boss = office.store.getAgentByName(office.bossName())!;
    expect(office.commanders.takeover(boss.id, { runtime: "dsh" }).ok).toBe(false);
  });

  it("上级回合中收到的下级汇报：被 wait_agents 消化则不再唤醒，否则回合结束后补唤醒一次", async () => {
    for (const waits of [true, false]) {
      const office = new OfficeService(new OfficeStore(":memory:"), new OfficeBus());
      let turns = 0;
      let child: AgentCard | undefined;
      office.setManagedDispatcher(
        createManagedDispatcher(office, config, {
          "claude-managed": async () => {
            turns++;
            // 第一轮里下级完成并汇报（模拟上级正卡在 wait_agents 时下级发简报）
            if (turns === 1) {
              office.team.reportToParent(child!, { title: "写完测试", result: "add.test.md" });
              if (waits) await office.team.wait({ names: [child!.name], until: "all", timeoutSec: 1, pollMs: 10 });
            }
            return { text: "ok", meta: {} };
          },
        }),
      );
      const created = office.commanders.create({ runtime: "claude" });
      if (!created.ok) throw new Error(created.error);
      child = office.store.registerAgent({ name: `sub-${waits}`, kind: "codex-cli" });
      office.store.setAgentParent(child.id, created.agent.id);

      office.sendMessage({ fromName: office.bossName(), text: `@${created.agent.name} 开工` });
      await waitIdle(office, created.agent.id);
      await new Promise((r) => setTimeout(r, 50));
      await waitIdle(office, created.agent.id);
      expect(turns).toBe(waits ? 1 : 2);
    }
  });

  it("Codex 选定模型：exec 与 resume 都用 -c model= 覆盖", () => {
    expect(buildCodexExecArgs({ modelChoice: "gpt-5.6" }, "C:/p")).toContain("model=gpt-5.6");
    const resume = buildCodexExecArgs({ threadId: "t1", modelChoice: "gpt-5.6" }, null);
    expect(resume.slice(0, 3)).toEqual(["exec", "resume", "t1"]);
    expect(resume).toContain("model=gpt-5.6");
  });
});
