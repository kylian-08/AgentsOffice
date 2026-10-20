import { beforeEach, describe, expect, it } from "vitest";
import { OfficeBus } from "../src/domain/bus.js";
import { OfficeService } from "../src/domain/office.js";
import { PtyDriver, sanitize, type PtyHost } from "../src/domain/ptydriver.js";
import { OfficeStore } from "../src/domain/store.js";

const IDLE_CLAUDE = ["╭──────────────────╮", "│ > ", "╰──────────────────╯", "  ? for shortcuts"];

/** 模拟一个交互式 CLI 的伪终端：粘贴回显到输入框，回车后进入"干活中" */
class FakeTerm implements PtyHost {
  screen = [...IDLE_CLAUDE];
  writes: string[] = [];
  alive = true;
  lastOutputAt = 0;
  lastHumanInputAt = 0;
  acceptEnter = true;
  private exitCb: ((code: number) => void) | null = null;
  private pasting = false;
  private draft = "";

  inject(_id: string, data: string): boolean {
    this.writes.push(data);
    if (data === "\x1b[200~") {
      this.pasting = true;
      this.draft = "";
    } else if (data === "\x1b[201~") {
      this.pasting = false;
      this.screen = ["╭──────────────────╮", `│ > ${this.draft.split("\n")[0]}`, "╰──────────────────╯"];
    } else if (this.pasting) {
      this.draft += data;
    } else if (data === "\r" && this.acceptEnter) {
      this.screen = ["> " + this.draft.split("\n")[0], "", "✻ Working… (esc to interrupt)"];
    }
    return true;
  }
  screenLines(): string[] {
    return this.screen;
  }
  flushScreen(): Promise<void> {
    return Promise.resolve();
  }
  activity() {
    return { alive: this.alive, lastOutputAt: this.lastOutputAt, lastHumanInputAt: this.lastHumanInputAt };
  }
  watchExit(_id: string, onExit: (code: number) => void): boolean {
    this.exitCb = onExit;
    return true;
  }
  exit(): void {
    this.alive = false;
    this.exitCb?.(0);
  }
  pasted(): string {
    const start = this.writes.indexOf("\x1b[200~");
    const end = this.writes.indexOf("\x1b[201~");
    return this.writes.slice(start + 1, end).join("");
  }
}

function setup(opts: { maxAutoTurns?: number } = {}) {
  const office = new OfficeService(new OfficeStore(":memory:"), new OfficeBus());
  const term = new FakeTerm();
  const driver = new PtyDriver(office, term, {
    quietMs: 0,
    humanGraceMs: 5_000,
    echoTimeoutMs: 100,
    submitTimeoutMs: 100,
    maxAutoTurns: opts.maxAutoTurns ?? 20,
  });
  office.setPtyDispatcher(driver);
  const agent = office.registerTerminalAgent({ cli: "claude", cwd: "C:/proj", title: "claude-终端" });
  driver.attach(agent.id, "term-1");
  return { office, term, driver, agentId: agent.id };
}

/** 跑到注入结束：两次就绪确认 + 注入本身的异步流程 */
async function settle(driver: PtyDriver, rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await driver.tick();
    await new Promise((r) => setTimeout(r, 20));
  }
  await new Promise((r) => setTimeout(r, 400));
}

describe("终端驱动（方案一）", () => {
  let ctx: ReturnType<typeof setup>;
  beforeEach(() => {
    ctx = setup();
  });

  it("内置终端里的 CLI 被识别为终端驱动，@ 它走 pty 路由", () => {
    const agent = ctx.office.store.getAgentById(ctx.agentId)!;
    expect(agent.drive).toBe("pty");
    const r = ctx.office.sendMessage({ fromName: "老板", text: `@${agent.name} 跑一下测试` });
    expect(r.routed).toEqual([{ name: agent.name, mode: "pty" }]);
    expect(ctx.driver.pending(ctx.agentId)).toBe(1);
  });

  it("空闲时：bracketed paste 写入 → 单独回车 → 校验开工，投递标已读、状态转忙", async () => {
    const name = ctx.office.store.getAgentById(ctx.agentId)!.name;
    ctx.office.sendMessage({ fromName: "老板", text: `@${name} 跑一下测试\n然后汇报` });
    await settle(ctx.driver);
    expect(ctx.term.pasted()).toContain("跑一下测试");
    expect(ctx.term.pasted()).toContain("【办公室指令】来自「老板」");
    const afterPaste = ctx.term.writes.slice(ctx.term.writes.indexOf("\x1b[201~") + 1);
    expect(afterPaste).toEqual(["\r"]);
    expect(ctx.office.store.pendingCount(ctx.agentId)).toBe(0);
    expect(ctx.office.store.getAgentById(ctx.agentId)!.status).toBe("busy");
    expect(ctx.driver.pending(ctx.agentId)).toBe(0);
  });

  it("屏幕显示 esc to interrupt（还在干活）时不注入", async () => {
    ctx.term.screen = ["✻ Thinking… (esc to interrupt)", "│ > "];
    ctx.office.sendMessage({ fromName: "老板", text: `@${ctx.office.store.getAgentById(ctx.agentId)!.name} 下一步` });
    await settle(ctx.driver);
    expect(ctx.term.writes).toHaveLength(0);
    expect(ctx.driver.pending(ctx.agentId)).toBe(1);
  });

  it("人刚敲过键盘时让路，不抢输入框", async () => {
    ctx.term.lastHumanInputAt = Date.now();
    ctx.office.sendMessage({ fromName: "老板", text: `@${ctx.office.store.getAgentById(ctx.agentId)!.name} 下一步` });
    await settle(ctx.driver);
    expect(ctx.term.writes).toHaveLength(0);
  });

  it("停在权限确认菜单时不粘贴（ESC 会被当取消），提示等人工", async () => {
    ctx.term.screen = ["Do you want to proceed?", "❯ 1. Yes", "  2. No", "Enter to select · Esc to cancel"];
    ctx.office.sendMessage({ fromName: "老板", text: `@${ctx.office.store.getAgentById(ctx.agentId)!.name} 下一步` });
    await settle(ctx.driver);
    expect(ctx.term.writes).toHaveLength(0);
    expect(
      (ctx.office.store.getAgentById(ctx.agentId)!.meta as { lastActivity?: string }).lastActivity,
    ).toContain("等待人工确认");
  });

  it("CLI 退回 shell 提示符时不注入，提示已退出（残留菜单文字不算数）", async () => {
    ctx.term.screen = ["❯ No, exit", "Enter to confirm · Esc to cancel", "PS C:\\proj> "];
    ctx.office.sendMessage({ fromName: "老板", text: `@${ctx.office.store.getAgentById(ctx.agentId)!.name} 下一步` });
    await settle(ctx.driver);
    expect(ctx.term.writes).toHaveLength(0);
    expect(
      (ctx.office.store.getAgentById(ctx.agentId)!.meta as { lastActivity?: string }).lastActivity,
    ).toContain("CLI 已退出");
  });

  it("回车没反应：退避重发共 3 次后放弃，指令留在收件箱", async () => {
    ctx.term.acceptEnter = false;
    ctx.office.sendMessage({ fromName: "老板", text: `@${ctx.office.store.getAgentById(ctx.agentId)!.name} 下一步` });
    await settle(ctx.driver, 4);
    await new Promise((r) => setTimeout(r, 600));
    expect(ctx.term.writes.filter((w) => w === "\r")).toHaveLength(3);
    expect(ctx.office.store.pendingCount(ctx.agentId)).toBe(1);
    expect(ctx.office.store.getAgentById(ctx.agentId)!.status).not.toBe("busy");
  });

  it("人工模式：指令不进终端队列，只进收件箱", () => {
    ctx.office.team.setDriveMode("老板", ctx.office.store.getAgentById(ctx.agentId)!.name, "human");
    const r = ctx.office.sendMessage({ fromName: "老板", text: `@${ctx.office.store.getAgentById(ctx.agentId)!.name} 下一步` });
    expect(r.routed[0].mode).toBe("inbox");
    expect(ctx.driver.pending(ctx.agentId)).toBe(0);
  });

  it("终端关闭：解绑 shellTermId，能力降级，队列退回收件箱", () => {
    const name = ctx.office.store.getAgentById(ctx.agentId)!.name;
    ctx.office.sendMessage({ fromName: "老板", text: `@${name} 下一步` });
    ctx.term.exit();
    const agent = ctx.office.store.getAgentById(ctx.agentId)!;
    expect((agent.meta as { shellTermId?: string }).shellTermId).toBeUndefined();
    expect(agent.drive).not.toBe("pty");
    expect(ctx.driver.pending(ctx.agentId)).toBe(0);
    expect(ctx.office.store.pendingCount(ctx.agentId)).toBe(1);
  });

  it("连续自动执行达到上限后自动暂停，等人确认", async () => {
    const c = setup({ maxAutoTurns: 1 });
    const name = c.office.store.getAgentById(c.agentId)!.name;
    c.office.sendMessage({ fromName: "老板", text: `@${name} 第一轮` });
    await settle(c.driver);
    expect(c.office.store.getAgentById(c.agentId)!.driveMode).toBe("paused");
  });
});

describe("sanitize", () => {
  it("去掉 ESC/CR 等控制字符，TAB 换空格", () => {
    expect(sanitize("a\x1b[31mb\r\nc\td\x07")).toBe("a[31mb\nc  d");
  });
});
