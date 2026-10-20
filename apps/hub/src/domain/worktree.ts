// 编队工作区隔离：可写下级在独立 git worktree（专属分支）里干活，互不覆盖；
// 上级审 diff 后把改动应用到自己的工作区（只改工作树，不替老板提交）。
import { execFile } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export interface WorktreeInfo {
  /** 仓库根（主工作树） */
  repo: string;
  /** 派生时上级的工作目录（合并目标） */
  origin: string;
  /** 下级的 worktree 根目录 */
  path: string;
  branch: string;
  /** 分叉点提交 */
  base: string;
  mergedAt?: number;
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export function git(cwd: string, args: string[], input?: string): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = execFile(
      "git",
      ["-c", "core.quotepath=false", ...args],
      { cwd, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === "number" ? error.code : 1) : 0;
        resolve({ code, stdout: String(stdout), stderr: String(stderr || (error && code !== 0 ? error.message : "")) });
      },
    );
    if (input !== undefined) child.stdin?.end(input);
  });
}

/** 快照提交用的身份：不依赖用户的 git 配置，也不冒充用户 */
const BOT = ["-c", "user.name=AgentOffice", "-c", "user.email=agent-office@localhost"];

const safeRef = (name: string) =>
  name.replaceAll(/[^A-Za-z0-9._-]+/g, "-").replaceAll(/^-+|-+$/g, "").slice(0, 40) || "agent";

/**
 * 从 origin 所在仓库的 HEAD 开一个 worktree。不在仓库里 / 仓库还没有提交时返回 null（退回共用目录）。
 * 返回的 workspace 保留 origin 在仓库内的相对子目录。
 */
export async function createWorktree(
  origin: string,
  root: string,
  agentName: string,
  suffix: string,
): Promise<{ info: WorktreeInfo; workspace: string } | { skipped: string }> {
  // 子目录用 --show-prefix 取：toplevel 是长路径，origin 可能是 8.3 短路径/大小写不同，不能 path.relative
  const [top, prefix] = await Promise.all([
    git(origin, ["rev-parse", "--show-toplevel"]),
    git(origin, ["rev-parse", "--show-prefix"]),
  ]);
  if (top.code !== 0) return { skipped: "工作目录不在 git 仓库里" };
  const head = await git(origin, ["rev-parse", "HEAD"]);
  if (head.code !== 0) return { skipped: "仓库还没有任何提交" };
  const repo = top.stdout.trim();
  const base = head.stdout.trim();
  const slug = `${safeRef(agentName)}-${suffix}`;
  const branch = `office/${slug}`;
  mkdirSync(root, { recursive: true });
  const path = join(root, slug);
  const add = await git(repo, ["worktree", "add", "-b", branch, path, base]);
  if (add.code !== 0) return { skipped: `git worktree add 失败：${add.stderr.trim()}` };
  const sub = prefix.stdout.trim().replace(/\/$/, "");
  return { info: { repo, origin, path, branch, base }, workspace: sub ? join(path, ...sub.split("/")) : path };
}

/** 下级相对分叉点的全部改动（含未提交、未跟踪文件）；暂存只动 worktree 自己的索引 */
export async function collectChanges(info: WorktreeInfo): Promise<{ stat: string; patch: string; files: string[] }> {
  await git(info.path, ["add", "-A"]);
  const [stat, patch, names] = await Promise.all([
    git(info.path, ["diff", "--cached", "--stat", info.base]),
    git(info.path, ["diff", "--cached", "--binary", info.base]),
    git(info.path, ["diff", "--cached", "--name-only", info.base]),
  ]);
  return {
    stat: stat.stdout.trim(),
    patch: patch.stdout,
    files: names.stdout.split("\n").map((s) => s.trim()).filter(Boolean),
  };
}

/**
 * 把下级改动应用到 origin 的工作树（不提交）。
 * apply：先整体校验，冲突则一个文件都不动；threeway：尽量合并，冲突处留冲突标记。
 */
export async function applyChanges(
  info: WorktreeInfo,
  mode: "apply" | "threeway",
): Promise<{ ok: boolean; files: string[]; output: string }> {
  const { patch, files } = await collectChanges(info);
  if (!patch.trim()) return { ok: true, files: [], output: "没有改动" };
  // 补丁路径相对仓库根，在仓库根执行
  const args = mode === "threeway" ? ["apply", "--3way", "--whitespace=nowarn", "-"] : ["apply", "--whitespace=nowarn", "-"];
  if (mode === "apply") {
    const check = await git(info.repo, ["apply", "--check", "--whitespace=nowarn", "-"], patch);
    if (check.code !== 0) return { ok: false, files, output: check.stderr.trim() };
  }
  const r = await git(info.repo, args, patch);
  return { ok: r.code === 0, files, output: (r.stderr || r.stdout).trim() };
}

/**
 * 收回 worktree。未合并且有改动时先在专属分支上做快照提交并保留分支（改动不丢），否则连分支一起删。
 */
export async function removeWorktree(info: WorktreeInfo): Promise<{ keptBranch: string | null }> {
  const { files } = await collectChanges(info);
  let keep = false;
  if (files.length > 0 && !info.mergedAt) {
    const commit = await git(info.path, [...BOT, "commit", "-q", "--no-verify", "-m", "AgentOffice：下级未合并改动快照"]);
    keep = commit.code === 0;
  }
  await git(info.repo, ["worktree", "remove", "--force", info.path]);
  if (!keep) await git(info.repo, ["branch", "-D", info.branch]);
  return { keptBranch: keep ? info.branch : null };
}
