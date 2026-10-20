import { join } from "node:path";
import { loadConfig } from "./config.js";
import { OfficeBus } from "./domain/bus.js";
import { OfficeService } from "./domain/office.js";
import { createManagedDispatcher } from "./domain/runners.js";
import { OfficeStore } from "./domain/store.js";
import { createServer } from "./http/server.js";

async function main(): Promise<void> {
  const config = loadConfig();
  // 中枢拉起的子进程（托管回合、内置终端里的 CLI 及其 hooks / MCP 代理）都回报给本中枢
  process.env.AGENT_OFFICE_URL = `http://127.0.0.1:${config.port}`;
  const store = new OfficeStore(join(config.dataDir, "office.db"));
  const bus = new OfficeBus();
  const office = new OfficeService(store, bus);
  office.setManagedDispatcher(createManagedDispatcher(office, config));

  const app = await createServer(office, config);
  await app.listen({ port: config.port, host: "127.0.0.1" });

  console.log(`[agent-office] 办公室已开门：http://127.0.0.1:${config.port}`);
  console.log(`[agent-office] MCP 端点：http://127.0.0.1:${config.port}/mcp`);
  console.log(`[agent-office] 数据目录：${config.dataDir}`);

  // 手工会话闲置 30 分钟自动标记离席；超期离线（默认 72 小时）自动归档
  office.sweepIdleSessions();
  office.archiveStaleAgents(72 * 60 * 60_000);
  const sweeper = setInterval(() => {
    office.sweepIdleSessions();
    office.archiveStaleAgents(72 * 60 * 60_000);
  }, 60_000);

  // 重启不丢活：把上次进程退出时没来得及执行的积压未读重新派发
  const recovered = office.recoverPendingDispatches();
  if (recovered > 0) {
    console.log(`[agent-office] 重启恢复：为 ${recovered} 位托管员工补派了积压消息`);
  }
  const recoveredHandoffs = office.recoverQueuedHandoffs();
  if (recoveredHandoffs > 0) {
    console.log(`[agent-office] 重启恢复：补齐了 ${recoveredHandoffs} 个待派发任务交接`);
  }

  const shutdown = async () => {
    clearInterval(sweeper);
    await app.close();
    store.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error) => {
  console.error("[agent-office] 启动失败：", error);
  process.exit(1);
});
