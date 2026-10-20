// Claude Code hook 转发器：stdin JSON → Hub /ingest/claude-hook → stdout JSON
// Hub 不在线时 fail-open，输出 {} 不阻塞 Claude Code。
import { readFileSync } from "node:fs";

// 中枢拉起的进程带 AGENT_OFFICE_URL，优先于安装时写死在命令行里的地址（隔离实例不串到正式办公室）
const base = process.env.AGENT_OFFICE_URL || process.argv[2] || "http://127.0.0.1:4517";

let payload = {};
try {
  payload = JSON.parse(readFileSync(0, "utf8"));
} catch {
  /* 保持空对象 */
}

try {
  const res = await fetch(`${base}/ingest/claude-hook`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(2000),
  });
  const out = res.ok ? await res.json() : {};
  process.stdout.write(JSON.stringify(out ?? {}));
} catch {
  process.stdout.write("{}");
}
