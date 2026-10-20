import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentCard } from "@agent-office/protocol";
import type { OfficeConfig } from "../src/config.js";
import { OfficeBus } from "../src/domain/bus.js";
import { OfficeService } from "../src/domain/office.js";
import { createManagedDispatcher, type TurnRunner } from "../src/domain/runners.js";
import { OfficeStore } from "../src/domain/store.js";
import { worktreeOf } from "../src/domain/team.js";
import { git } from "../src/domain/worktree.js";

const config = { port: 4599, dataDir: ".", cursorModel: "x", codexTurnTimeoutMs: 30_000 } as OfficeConfig;

let dir: string;
let repo: string;

function sh(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "office-iso-"));
  repo = join(dir, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  sh(repo, "init", "-q", "-b", "main");
  sh(repo, "config", "core.autocrlf", "false"); // 断言按字节比对，不受本机全局换行配置影响
  writeFileSync(join(repo, "src", "a.txt"), "line1\nline2\n");
  writeFileSync(join(repo, "src", "b.txt"), "b\n");
  sh(repo, "add", "-A");
  sh(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
});

afterEach(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Windows 上 git 句柄偶尔晚释放，临时目录留给系统清理 */
  }
});

function makeOffice(runners: Record<string, TurnRunner> = {}) {
  const office = new OfficeService(new OfficeStore(":memory:"), new OfficeBus());
  office.worktreeRoot = join(dir, "worktrees");
  office.setManagedDispatcher(createManagedDispatcher(office, config, runners));
  const lead = office.store.registerAgent({ name: "lead", kind: "claude-cli", workspace: join(repo, "src") });
  return { office, lead };
}

async function spawnIsolated(office: OfficeService, name: string): Promise<AgentCard> {
  const r = office.team.spawn({ parentName: "lead", runtime: "codex", name, instructions: "写代码", writable: true });
  if (!r.ok) throw new Error(r.error);
  const iso = await office.team.isolate(r.agent.id);
  expect(iso.isolated).toBe(true);
  return office.store.getAgentById(r.agent.id)!;
}

async function waitIdle(office: OfficeService, id: string) {
  for (let i = 0; i < 300 && !office.isIdle(id); i++) await new Promise((r) => setTimeout(r, 20));
}

describe("编队工作区隔离", () => {
  it("可写下级迁入独立 worktree：保留子目录、专属分支，彼此改动互不可见", async () => {
    const { office } = makeOffice();
    const w1 = await spawnIsolated(office, "w1");
    const w2 = await spawnIsolated(office, "w2");
    expect(w1.workspace).not.toBe(w2.workspace);
    expect(w1.workspace!.endsWith("src")).toBe(true);
    expect(worktreeOf(w1)!.branch).toMatch(/^office\/w1-/);

    writeFileSync(join(w1.workspace!, "a.txt"), "line1\nline2 by w1\n");
    expect(readFileSync(join(w2.workspace!, "a.txt"), "utf8")).toBe("line1\nline2\n");
    expect(readFileSync(join(repo, "src", "a.txt"), "utf8")).toBe("line1\nline2\n");
  });

  it("只读下级、非 git 目录不隔离", async () => {
    const { office } = makeOffice();
    const ro = office.team.spawn({ parentName: "lead", runtime: "codex", instructions: "看代码" });
    if (!ro.ok) throw new Error(ro.error);
    expect((await office.team.isolate(ro.agent.id)).isolated).toBe(false);

    office.store.registerAgent({ name: "plain", kind: "claude-cli", workspace: dir });
    const p = office.team.spawn({ parentName: "plain", runtime: "codex", instructions: "x", writable: true });
    if (!p.ok) throw new Error(p.error);
    const r = await office.team.isolate(p.agent.id);
    expect(r.isolated).toBe(false);
    expect(r.note).toContain("git");
  });

  it("review 含未跟踪文件；merge 只改上级工作树不提交；冲突时 apply 一个文件都不动", async () => {
    const { office } = makeOffice();
    const w1 = await spawnIsolated(office, "w1");
    const w2 = await spawnIsolated(office, "w2");
    writeFileSync(join(w1.workspace!, "a.txt"), "line1\nline2 by w1\n");
    writeFileSync(join(w1.workspace!, "new.txt"), "brand new\n");
    writeFileSync(join(w2.workspace!, "a.txt"), "line1\nline2 by w2\n");
    writeFileSync(join(w2.workspace!, "b.txt"), "b by w2\n");

    const review = await office.team.changes("lead", "w1");
    if (!review.ok) throw new Error(review.error);
    expect(review.files.sort()).toEqual(["src/a.txt", "src/new.txt"]);
    expect(review.patch).toContain("+brand new");

    const m1 = await office.team.merge("lead", "w1");
    expect(m1.ok).toBe(true);
    expect(readFileSync(join(repo, "src", "a.txt"), "utf8")).toBe("line1\nline2 by w1\n");
    expect(existsSync(join(repo, "src", "new.txt"))).toBe(true);
    expect(sh(repo, "rev-list", "--count", "HEAD").trim()).toBe("1"); // 没替老板提交

    const m2 = await office.team.merge("lead", "w2");
    expect(m2.ok).toBe(false);
    expect(readFileSync(join(repo, "src", "b.txt"), "utf8")).toBe("b\n"); // 整体回退，b.txt 也没动
    // 非上级无权合并
    office.store.registerAgent({ name: "路人", kind: "claude-cli" });
    expect((await office.team.merge("路人", "w2")).ok).toBe(false);
  });

  it("遣散后收回 worktree：未合并改动快照保留在分支，已合并的连分支删除", async () => {
    const { office } = makeOffice();
    const w1 = await spawnIsolated(office, "w1");
    const w2 = await spawnIsolated(office, "w2");
    writeFileSync(join(w1.workspace!, "b.txt"), "kept\n");
    writeFileSync(join(w2.workspace!, "a.txt"), "merged\n");
    expect((await office.team.merge("lead", "w2")).ok).toBe(true);

    const b1 = worktreeOf(office.store.getAgentById(w1.id)!)!.branch;
    const b2 = worktreeOf(office.store.getAgentById(w2.id)!)!.branch;
    expect(await office.team.releaseWorkspace(w1.id)).toContain(b1);
    expect(await office.team.releaseWorkspace(w2.id)).toBe("独立工作区已清理");
    const branches = sh(repo, "branch", "--list", "office/*");
    expect(branches).toContain(b1);
    expect(branches).not.toContain(b2);
    expect((await git(repo, ["show", `${b1}:src/b.txt`])).stdout).toBe("kept\n");
    expect(worktreeOf(office.store.getAgentById(w1.id)!)).toBeNull();
  });
});

describe("验收关卡", () => {
  const CHECK = `node -e "process.exit(require('fs').existsSync('ok.txt')?0:1)"`;

  it("不通过自动打回返工，通过后才汇报一次，汇报附验收结论", async () => {
    let turns = 0;
    const prompts: string[] = [];
    const { office, lead } = makeOffice({
      "codex-managed": async (agent, prompt) => {
        turns++;
        prompts.push(prompt);
        if (turns === 2) writeFileSync(join(agent.workspace!, "ok.txt"), "x");
        return { text: `第 ${turns} 轮完成`, meta: {} };
      },
    });
    const r = office.team.spawn({
      parentName: "lead",
      runtime: "codex",
      name: "w",
      instructions: "x",
      writable: true,
      verify: { command: CHECK },
    });
    if (!r.ok) throw new Error(r.error);
    office.store.updateAgentWorkspace(r.agent.id, dir);
    office.team.assign({ fromName: "lead", targetName: "w", task: "做完" });
    await waitIdle(office, r.agent.id);

    expect(turns).toBe(2);
    expect(prompts[1]).toContain("未通过");
    const reports = office.store.pendingMessagesFor(lead.id).filter((m) => m.text.includes("【下级汇报】"));
    expect(reports).toHaveLength(1);
    expect(reports[0].text).toContain("✓ 验收通过");
    expect(office.store.getAgentById(r.agent.id)!.meta).toMatchObject({ lastVerify: { ok: true }, verifyAttempts: 0 });
  });

  it("返工次数用完仍不通过：带失败输出交上级定夺", async () => {
    let turns = 0;
    const { office, lead } = makeOffice({
      "codex-managed": async () => {
        turns++;
        return { text: "我觉得好了", meta: {} };
      },
    });
    const r = office.team.spawn({ parentName: "lead", runtime: "codex", name: "w", instructions: "x", writable: true });
    if (!r.ok) throw new Error(r.error);
    office.store.updateAgentWorkspace(r.agent.id, dir);
    office.team.assign({ fromName: "lead", targetName: "w", task: "做完", verify: { command: CHECK, retries: 1 } });
    await waitIdle(office, r.agent.id);

    expect(turns).toBe(2);
    const reports = office.store.pendingMessagesFor(lead.id).filter((m) => m.text.includes("【下级汇报】"));
    expect(reports).toHaveLength(1);
    expect(reports[0].text).toContain("✗ 验收未通过（已自动返工 1 次）");
  });

  it("只读上级不能设置验收命令", () => {
    const { office } = makeOffice();
    office.store.registerAgent({ name: "ro", kind: "codex-managed", meta: { sandbox: "read-only" } });
    const r = office.team.spawn({ parentName: "ro", runtime: "codex", instructions: "x", verify: { command: "echo hi" } });
    expect(r.ok).toBe(false);
  });
});
