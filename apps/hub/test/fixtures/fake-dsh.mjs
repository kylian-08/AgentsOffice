// 伪 dsh：按 headless --json 事件契约回放，用于测试托管 DSH 运行器（参数 / stdin / 环境 / 续接）
import { readFileSync } from "node:fs";

const argv = process.argv.slice(2);
const task = readFileSync(0, "utf8");
const out = (e) => process.stdout.write(`${JSON.stringify(e)}\n`);
const idx = argv.indexOf("--session-id");
const resumed = idx >= 0 ? argv[idx + 1] : null;

if (resumed === "session-gone") {
  process.stderr.write("dsh: no persisted session session-gone\n");
  out({ type: "error", message: "no persisted session session-gone" });
  process.exit(1);
}

out({ type: "session", sessionId: resumed ?? "session-fake-1", cwd: process.cwd() });
out({ type: "status", phase: "turn_start", turn: 1 });
out({ type: "tool_call", callId: "c1", tool: "mcp__agent-office__read_inbox", input: {} });
out({ type: "tool_result", callId: "c1", status: "completed", result: "[]" });
out({ type: "status", phase: "step_end", turn: 1, step: 1, usage: { inputTokens: 100, outputTokens: 30, cacheReadTokens: 20 } });
const echo = {
  argv,
  task,
  mode: process.env.DSH_PERMISSION_MODE,
  key: process.env.DEEPSEEK_API_KEY ? "set" : "unset",
};
out({ type: "text", text: `ECHO ${JSON.stringify(echo)}` });
out({ type: "status", phase: "turn_end", turn: 1, reason: { kind: "completed" } });
out({ type: "final", text: `完成：${resumed ? "续接" : "新会话"}` });
