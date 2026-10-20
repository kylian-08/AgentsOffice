// 验收关卡：下级每轮完成后在它的工作区跑验收命令（测试 / lint / 构建），通过才向上汇报。
import { spawn } from "node:child_process";

export interface VerifySpec {
  command: string;
  /** 失败后自动打回返工的次数，默认 2 */
  retries?: number;
  timeoutSec?: number;
}

export interface VerifyResult {
  ok: boolean;
  code: number | null;
  /** 输出尾部（失败时给下级看） */
  tail: string;
  ms: number;
}

const TAIL = 3000;

export function runVerify(spec: VerifySpec, cwd: string): Promise<VerifyResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    let out = "";
    const child = spawn(spec.command, { cwd, shell: true, windowsHide: true, env: process.env });
    const collect = (d: Buffer) => {
      out = (out + d.toString()).slice(-TAIL * 2);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    const timer = setTimeout(() => {
      out += `\n（验收超时 ${spec.timeoutSec ?? 300}s，已终止）`;
      child.kill();
    }, (spec.timeoutSec ?? 300) * 1000);
    const done = (code: number | null) => {
      clearTimeout(timer);
      resolve({ ok: code === 0, code, tail: out.trim().slice(-TAIL), ms: Date.now() - started });
    };
    child.on("error", (e) => {
      out += `\n${e.message}`;
      done(null);
    });
    child.on("close", done);
  });
}
