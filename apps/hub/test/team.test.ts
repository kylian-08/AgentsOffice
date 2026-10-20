import { beforeEach, describe, expect, it } from "vitest";
import type { AgentCard } from "@agent-office/protocol";
import { OfficeBus } from "../src/domain/bus.js";
import { OfficeService } from "../src/domain/office.js";
import { OfficeStore } from "../src/domain/store.js";

function makeOffice() {
  const office = new OfficeService(new OfficeStore(":memory:"), new OfficeBus());
  const dispatched: Array<{ name: string; from: string; text: string }> = [];
  office.setManagedDispatcher((agent, message) =>
    dispatched.push({ name: agent.name, from: message.fromName, text: message.text }),
  );
  return { office, dispatched };
}

function managed(office: OfficeService, name: string, meta: Record<string, unknown> = {}): AgentCard {
  return office.store.registerAgent({ name, kind: "codex-managed", meta });
}

describe("控制层：谁的消息能唤醒谁", () => {
  let office: OfficeService;
  let dispatched: Array<{ name: string; from: string; text: string }>;

  beforeEach(() => {
    ({ office, dispatched } = makeOffice());
  });

  it("顶层平级成员保持原行为：同事 @ 也会唤醒", () => {
    office.store.registerAgent({ name: "同事", kind: "claude-cli" });
    managed(office, "worker");
    const r = office.sendMessage({ fromName: "同事", text: "@worker 帮我看下" });
    expect(r.routed).toEqual([{ name: "worker", mode: "managed" }]);
  });

  it("编队成员只听上级链与老板，平级同事的消息只进收件箱", () => {
    const lead = office.store.registerAgent({ name: "lead", kind: "claude-cli" });
    const w = managed(office, "worker");
    office.store.registerAgent({ name: "同事", kind: "claude-cli" });
    expect(office.team.setParent(w.id, lead.id).ok).toBe(true);

    expect(office.sendMessage({ fromName: "同事", text: "@worker 顺手做个事" }).routed).toEqual([
      { name: "worker", mode: "inbox" },
    ]);
    expect(office.sendMessage({ fromName: "lead", text: "@worker 开工" }).routed).toEqual([
      { name: "worker", mode: "managed" },
    ]);
    expect(office.sendMessage({ fromName: "老板", text: "@worker 也看看这个" }).routed).toEqual([
      { name: "worker", mode: "managed" },
    ]);
    expect(dispatched.map((d) => d.from)).toEqual(["lead", "老板"]);
  });

  it("祖父级上级也能唤醒孙辈", () => {
    const boss1 = office.store.registerAgent({ name: "总指挥", kind: "claude-cli" });
    const mid = managed(office, "中层");
    const leaf = managed(office, "执行");
    office.team.setParent(mid.id, boss1.id);
    office.team.setParent(leaf.id, mid.id);
    expect(office.sendMessage({ fromName: "总指挥", text: "@执行 直接干" }).routed[0].mode).toBe(
      "managed",
    );
  });

  it("人工/暂停模式：指令只进收件箱；恢复自动后积压合并补派", () => {
    const w = managed(office, "worker");
    expect(office.team.setDriveMode("老板", "worker", "human").ok).toBe(true);
    expect(office.sendMessage({ fromName: "老板", text: "@worker 第一件" }).routed[0].mode).toBe(
      "inbox",
    );
    expect(office.sendMessage({ fromName: "老板", text: "@worker 第二件" }).routed[0].mode).toBe(
      "inbox",
    );
    expect(dispatched).toHaveLength(0);
    expect(office.store.getAgentById(w.id)!.driveMode).toBe("human");

    office.team.setDriveMode("老板", "worker", "auto");
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0].text).toContain("第一件");
    expect(dispatched[0].text).toContain("第二件");
    // 原来的两条已消化；只剩合并后的那一轮（由托管运行器执行完再标已读）
    const left = office.store.pendingMessagesFor(w.id);
    expect(left).toHaveLength(1);
    expect(left[0].text).toContain("恢复自动驱动");
  });

  it("防循环闸门：同一对成员 10 分钟内超过 30 次自动唤醒后改进收件箱", () => {
    office.store.registerAgent({ name: "话痨", kind: "claude-cli" });
    managed(office, "worker");
    for (let i = 0; i < 30; i++) office.sendMessage({ fromName: "话痨", text: `@worker 第${i}次` });
    expect(dispatched).toHaveLength(30);
    const r = office.sendMessage({ fromName: "话痨", text: "@worker 再来" });
    expect(r.routed[0].mode).toBe("inbox");
    // 老板不受闸门限制
    expect(office.sendMessage({ fromName: "老板", text: "@worker 老板的话" }).routed[0].mode).toBe(
      "managed",
    );
  });
});

describe("控制层：编队结构", () => {
  it("拒绝成环、拒绝把老板编入队伍，挂到老板名下即回到顶层", () => {
    const { office } = makeOffice();
    const a = managed(office, "a");
    const b = managed(office, "b");
    expect(office.team.setParent(b.id, a.id).ok).toBe(true);
    const cycle = office.team.setParent(a.id, b.id);
    expect(cycle.ok).toBe(false);
    const boss = office.store.listAgents().find((x) => x.kind === "user")!;
    expect(office.team.setParent(boss.id, a.id).ok).toBe(false);
    expect(office.team.setParent(b.id, boss.id).ok).toBe(true);
    expect(office.store.getAgentById(b.id)!.parentId).toBeNull();
  });

  it("层级深度上限", () => {
    const { office } = makeOffice();
    const chain = ["l0", "l1", "l2", "l3", "l4"].map((n) => managed(office, n));
    expect(office.team.setParent(chain[1].id, chain[0].id).ok).toBe(true);
    expect(office.team.setParent(chain[2].id, chain[1].id).ok).toBe(true);
    expect(office.team.setParent(chain[3].id, chain[2].id).ok).toBe(true);
    expect(office.team.setParent(chain[4].id, chain[3].id).ok).toBe(false);
  });

  it("删除成员时下级挂回其上级，不留孤儿", () => {
    const { office } = makeOffice();
    const top = managed(office, "top");
    const mid = managed(office, "mid");
    const leaf = managed(office, "leaf");
    office.team.setParent(mid.id, top.id);
    office.team.setParent(leaf.id, mid.id);
    office.deleteAgent(mid.id);
    expect(office.store.getAgentById(leaf.id)!.parentId).toBe(top.id);
  });
});

describe("控制层：派生 / 派活 / 遣散 / 汇报", () => {
  it("spawn_agent：下级挂在调用者名下、写入职责；只读上级不能派生可写下级", () => {
    const { office } = makeOffice();
    managed(office, "只读指挥", { sandbox: "read-only" });
    const r = office.team.spawn({
      parentName: "只读指挥",
      runtime: "deepseek-code",
      instructions: "负责批量迁移测试文件",
      writable: true,
      role: "迁移工",
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.agent.kind).toBe("claude-managed");
    expect(r.agent.parentId).toBe(office.store.getAgentByName("只读指挥")!.id);
    expect(r.agent.meta).toMatchObject({
      provider: "deepseek",
      instructions: "负责批量迁移测试文件",
      sandbox: "read-only",
    });
    expect((r.agent.meta as { title?: string }).title).toBe("迁移工");
  });

  it("手工会话指挥官可派生可写下级", () => {
    const { office } = makeOffice();
    office.store.registerAgent({ name: "claude-主", kind: "claude-cli" });
    const r = office.team.spawn({
      parentName: "claude-主",
      runtime: "codex",
      instructions: "实现接口",
      writable: true,
    });
    expect(r.ok && r.agent.meta).toMatchObject({ sandbox: "workspace-write" });
  });

  it("deepseek-code 运行时派生为经模型网关驱动的 Claude 托管工位", () => {
    const { office } = makeOffice();
    office.store.registerAgent({ name: "claude-主", kind: "claude-cli" });
    const r = office.team.spawn({ parentName: "claude-主", runtime: "deepseek-code", instructions: "写测试" });
    expect(r.ok && r.agent.kind).toBe("claude-managed");
    expect(r.ok && r.agent.meta).toMatchObject({ provider: "deepseek", instructions: "写测试" });
    expect(r.ok && r.agent.drive).toBe("managed");
  });

  it("assign：非上级无权派活；上级派活建任务并唤醒下级", () => {
    const { office, dispatched } = makeOffice();
    office.store.registerAgent({ name: "lead", kind: "claude-cli" });
    office.store.registerAgent({ name: "路人", kind: "claude-cli" });
    const child = office.team.spawn({ parentName: "lead", runtime: "codex", instructions: "写代码" });
    if (!child.ok) throw new Error(child.error);

    const denied = office.team.assign({ fromName: "路人", targetName: child.agent.name, task: "做 X" });
    expect(denied.ok).toBe(false);

    const r = office.team.assign({
      fromName: "lead",
      targetName: child.agent.name,
      task: "实现登录接口",
      acceptance: "单测通过",
    });
    expect(r.ok && r.routed).toBe("managed");
    if (!r.ok) return;
    const task = office.store.getTask(r.taskId)!;
    expect(task.assigneeAgentId).toBe(child.agent.id);
    expect(dispatched.at(-1)!.text).toContain("实现登录接口");
  });

  it("dismiss：遣散托管下级（归档），孙辈挂回调用者；手工会话不能遣散", () => {
    const { office } = makeOffice();
    office.store.registerAgent({ name: "lead", kind: "claude-cli" });
    const mid = office.team.spawn({ parentName: "lead", runtime: "codex", instructions: "中层" });
    if (!mid.ok) throw new Error(mid.error);
    const leaf = office.team.spawn({ parentName: mid.agent.name, runtime: "deepseek", instructions: "叶子" });
    if (!leaf.ok) throw new Error(leaf.error);

    expect(office.team.stop({ fromName: "lead", targetName: mid.agent.name, action: "dismiss" }).ok).toBe(true);
    expect(office.store.getAgentById(mid.agent.id)!.status).toBe("archived");
    expect(office.store.getAgentById(leaf.agent.id)!.parentId).toBe(office.store.getAgentByName("lead")!.id);

    const manual = office.store.registerAgent({ name: "手工", kind: "claude-cli" });
    office.team.setParent(manual.id, office.store.getAgentByName("lead")!.id);
    expect(office.team.stop({ fromName: "lead", targetName: "手工", action: "dismiss" }).ok).toBe(false);
  });

  it("下级发布简报 → 自动汇报给上级（手工上级进收件箱，托管上级被唤醒）", () => {
    const { office, dispatched } = makeOffice();
    const manualLead = office.store.registerAgent({ name: "人工指挥", kind: "claude-cli" });
    const w = managed(office, "worker");
    office.team.setParent(w.id, manualLead.id);
    office.publishBrief({
      agentName: "worker",
      kind: "auto",
      source: "test",
      brief: { title: "完成迁移", result: "12 个文件已迁移" },
    });
    const inbox = office.readInbox("人工指挥")!;
    expect(inbox.messages).toHaveLength(1);
    expect(inbox.messages[0].text).toContain("【下级汇报】完成迁移");

    const managedLead = managed(office, "托管指挥");
    office.team.setParent(w.id, managedLead.id);
    office.publishBrief({
      agentName: "worker",
      kind: "auto",
      source: "test",
      brief: { title: "第二阶段", result: "接口已联调" },
    });
    expect(dispatched.at(-1)).toMatchObject({ name: "托管指挥", from: "worker" });
  });

  it("status：指挥官看到直属下级与最新汇报；老板看到全部顶层", () => {
    const { office } = makeOffice();
    office.store.registerAgent({ name: "lead", kind: "claude-cli" });
    const c = office.team.spawn({ parentName: "lead", runtime: "codex", instructions: "x" });
    if (!c.ok) throw new Error(c.error);
    office.publishBrief({
      agentName: c.agent.name,
      kind: "auto",
      source: "test",
      brief: { title: "进度", result: "50%" },
    });
    const s = office.team.status("lead");
    expect(s.ok && s.team.map((n) => n.name)).toEqual([c.agent.name]);
    expect(s.ok && s.team[0].lastReport?.title).toBe("进度");
    const bossView = office.team.status("老板");
    expect(bossView.ok && bossView.team.some((n) => n.name === "lead")).toBe(true);
    expect(bossView.ok && bossView.team.find((n) => n.name === "lead")!.children?.[0].name).toBe(
      c.agent.name,
    );
  });

  it("wait：在途回合结束前不算空闲，超时返回 done=false", async () => {
    const { office } = makeOffice();
    const w = managed(office, "worker");
    office.trackInflight(w.id, 1);
    const pending = await office.team.wait({ names: ["worker"], until: "all", timeoutSec: 1, pollMs: 50 });
    expect(pending.ok && pending.done).toBe(false);
    office.trackInflight(w.id, -1);
    const done = await office.team.wait({ names: ["worker"], until: "all", timeoutSec: 1, pollMs: 50 });
    expect(done.ok && done.done).toBe(true);
  });
});
