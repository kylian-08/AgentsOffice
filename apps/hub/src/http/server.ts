import Fastify, { type FastifyInstance } from "fastify";
import fastifyStatic from "@fastify/static";
import fastifyWebsocket from "@fastify/websocket";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { COMMANDER_RUNTIMES, type CommanderRuntime, type GatewayStats, type IntegrationClient } from "@agent-office/protocol";
import { truncate, uuid } from "../util.js";
import { DEEPSEEK_DEFAULTS, type OfficeConfig } from "../config.js";
import { generateAvatar } from "../domain/avatar.js";
import type { OfficeService } from "../domain/office.js";
import {
  handleClaudeHook,
  handleCodexNotify,
  handleCursorHook,
  handleKimiHook,
  handleOpenCodeHook,
  handleQoderHook,
  handleZcodeHook,
} from "../integrations/ingest.js";
import { createGatewayInfo, registerGateway } from "../domain/gateway.js";
import { createMcpServer } from "../mcp/tools.js";
import { PtyDriver } from "../domain/ptydriver.js";
import { ShellTerminalManager } from "../domain/shellterm.js";
import { repairIntegration } from "../setup/install.js";
import { readOfficeHealth } from "../setup/status.js";

const HERE = dirname(fileURLToPath(import.meta.url));

export async function createServer(
  office: OfficeService,
  config: OfficeConfig,
): Promise<FastifyInstance> {
  // bodyLimit 放宽以支持 base64 图片上传（约 20MB 原图）
  const app = Fastify({ logger: false, bodyLimit: 30 * 1024 * 1024 });
  await app.register(fastifyWebsocket);

  // 上传目录：附图落盘在数据目录下，经 /files/ 对外提供
  const uploadsDir = join(config.dataDir, "uploads");
  mkdirSync(uploadsDir, { recursive: true });
  office.uploadsDir = uploadsDir;
  office.worktreeRoot = join(config.dataDir, "worktrees");

  // ---------- 模型网关：DeepSeek 驱动的 Claude 工位经此转发并按工位记账 ----------
  const deepseek = () => config.deepseek ?? DEEPSEEK_DEFAULTS;
  const gatewayInfo = createGatewayInfo(config.port);
  office.gateway = gatewayInfo;
  registerGateway(app, { store: office.store, deepseek, info: gatewayInfo });
  const mcpDeps = { deepseek, resultsDir: join(config.dataDir, "results") };

  // ---------- MCP（无状态 Streamable HTTP） ----------
  app.post("/mcp", async (request, reply) => {
    const server = createMcpServer(office, mcpDeps);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    reply.hijack();
    reply.raw.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(request.raw, reply.raw, request.body);
  });
  const methodNotAllowed = (_req: unknown, reply: any) =>
    reply.code(405).send({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed（无状态模式）" },
      id: null,
    });
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);

  // ---------- Hooks / notify 摄入 ----------
  app.post("/ingest/cursor-hook", async (request) => {
    return handleCursorHook(office, (request.body ?? {}) as Record<string, any>);
  });
  app.post("/ingest/codex-notify", async (request) => {
    return handleCodexNotify(office, (request.body ?? {}) as Record<string, any>);
  });
  app.post("/ingest/claude-hook", async (request) => {
    return handleClaudeHook(office, (request.body ?? {}) as Record<string, any>);
  });
  app.post("/ingest/zcode-hook", async (request) => {
    return handleZcodeHook(office, (request.body ?? {}) as Record<string, any>);
  });
  app.post("/ingest/opencode-hook", async (request) => {
    return handleOpenCodeHook(office, (request.body ?? {}) as Record<string, any>);
  });
  app.post("/ingest/kimi-hook", async (request) => {
    return handleKimiHook(office, (request.body ?? {}) as Record<string, any>);
  });
  app.post("/ingest/qoder-hook", async (request) => {
    return handleQoderHook(office, (request.body ?? {}) as Record<string, any>);
  });

  // ---------- REST API ----------
  const health = () =>
    readOfficeHealth({
      port: config.port,
      dataDir: config.dataDir,
      cursorKey: Boolean(process.env.CURSOR_API_KEY),
    });

  app.get("/api/health", health);

  app.post("/api/integrations/repair", async (request, reply) => {
    const client = (request.body as { client?: unknown } | undefined)?.client;
    const allowed = ["cursor", "codex", "claude", "zcode", "workbuddy", "opencode", "kimi", "qoder", "kilo", "trae"] as const;
    if (typeof client !== "string" || !(allowed as readonly string[]).includes(client)) {
      return reply.code(400).send({ error: `client 必须是 ${allowed.join("、")}` });
    }
    repairIntegration(client as IntegrationClient);
    return health();
  });

  app.get("/api/state", async () => ({
    agents: office.store.listAgents(),
    groups: office.store.listGroups(),
    roles: office.store.listRoles(),
    messages: office.store.listMessages(200),
    tasks: office.store.listTasks(),
    briefs: office.store.listBriefs(40),
    events: office.store.listEvents(80),
  }));

  app.post("/api/messages", async (request, reply) => {
    const body = (request.body ?? {}) as {
      text?: string;
      from?: string;
      channel?: string;
      images?: string[];
    };
    const images = Array.isArray(body.images)
      ? body.images.filter((u) => typeof u === "string" && u.startsWith("/files/"))
      : [];
    if (!body.text?.trim() && images.length === 0) {
      return reply.code(400).send({ error: "text 不能为空" });
    }
    const result = office.sendMessage({
      fromName: body.from?.trim() || office.bossName(),
      text: body.text?.trim() || "（图片）",
      channel: body.channel,
      images,
    });
    return result;
  });

  // ---------- 附图上传（JSON base64，落盘到数据目录 uploads/） ----------
  const IMAGE_EXT: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
  };
  app.post("/api/uploads", async (request, reply) => {
    const body = (request.body ?? {}) as { mime?: string; data?: string };
    const ext = body.mime ? IMAGE_EXT[body.mime] : undefined;
    if (!ext) return reply.code(400).send({ error: "只支持 png / jpeg / gif / webp 图片" });
    if (typeof body.data !== "string" || body.data.length === 0) {
      return reply.code(400).send({ error: "data（base64）不能为空" });
    }
    let buffer: Buffer;
    try {
      buffer = Buffer.from(body.data, "base64");
    } catch {
      return reply.code(400).send({ error: "base64 解码失败" });
    }
    if (buffer.length === 0) return reply.code(400).send({ error: "图片内容为空" });
    if (buffer.length > 20 * 1024 * 1024) {
      return reply.code(400).send({ error: "图片超过 20MB 上限" });
    }
    const name = `${uuid()}.${ext}`;
    writeFileSync(join(uploadsDir, name), buffer);
    return { ok: true, url: `/files/${name}` };
  });

  // ---------- 应用内 Windows 终端（ConPTY 伪终端 + WebSocket 双向流） ----------
  const shellTerms = new ShellTerminalManager();
  // 终端驱动（方案一）：编进自动队列的内置终端会话，空闲时由中枢注入上级/老板的指令
  const ptyDriver = new PtyDriver(office, shellTerms);
  office.setPtyDispatcher(ptyDriver);
  ptyDriver.start();
  app.addHook("onClose", async () => {
    ptyDriver.stop();
    shellTerms.shutdown();
  });

  app.get("/api/shellterms", async () => ({ terminals: shellTerms.list() }));

  app.post("/api/shellterms", async (request, reply) => {
    const body = (request.body ?? {}) as {
      shell?: string;
      cwd?: string;
      cols?: number;
      rows?: number;
      title?: string;
      command?: "codex" | "claude" | "kimi";
    };
    if (body.cwd && !existsSync(body.cwd.trim())) {
      return reply.code(400).send({ error: `启动目录不存在：${body.cwd.trim()}` });
    }
    if (body.command && body.command !== "codex" && body.command !== "claude" && body.command !== "kimi") {
      return reply.code(400).send({ error: "command 只支持 codex / claude / kimi" });
    }
    const result = await shellTerms.create(body);
    if (!result.ok) return reply.code(500).send({ error: result.error });
    // Agent 工位终端：开终端即入驻花名册（占位），CLI 会话回帧时自动绑定；终端关了就下线
    if (body.command) {
      const agent = office.registerTerminalAgent({
        cli: body.command,
        cwd: result.info.cwd,
        title: body.title,
      });
      ptyDriver.attach(agent.id, result.info.id);
      shellTerms.watchExit(result.info.id, () => {
        office.store.setAgentStatus(agent.id, "offline");
        office.setActivity(agent.id, null);
        office.event({ type: "leave", agentId: agent.id, text: "终端工位关闭，成员下线" });
      });
    }
    return result.info;
  });

  app.delete("/api/shellterms/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!shellTerms.close(id)) return reply.code(404).send({ error: "终端不存在" });
    return { ok: true };
  });

  app.post("/api/shellterms/:id/resize", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { cols?: number; rows?: number };
    if (!shellTerms.resize(id, Number(body.cols), Number(body.rows))) {
      return reply.code(400).send({ error: "resize 失败" });
    }
    return { ok: true };
  });

  app.get("/api/shellterms/:id/ws", { websocket: true }, (socket, request) => {
    const { id } = request.params as { id: string };
    const detach = shellTerms.attach(
      id,
      (chunk) => socket.send(JSON.stringify({ type: "out", data: chunk })),
      (code) => {
        socket.send(JSON.stringify({ type: "exit", code }));
        socket.close();
      },
    );
    if (!detach) {
      socket.send(JSON.stringify({ type: "error", message: "终端不存在" }));
      socket.close();
      return;
    }
    socket.on("message", (raw: Buffer) => {
      try {
        const msg = JSON.parse(raw.toString()) as {
          type?: string;
          data?: string;
          cols?: number;
          rows?: number;
        };
        if (msg.type === "in" && typeof msg.data === "string") {
          shellTerms.write(id, msg.data);
        } else if (msg.type === "resize") {
          shellTerms.resize(id, Number(msg.cols), Number(msg.rows));
        }
      } catch {
        /* 忽略坏帧 */
      }
    });
    socket.on("close", () => detach());
  });

  // ---------- 目录浏览（本机文件夹选择器用；仅列目录不列文件） ----------
  app.get("/api/fs/dirs", async (request, reply) => {
    const q = (request.query ?? {}) as { path?: string };
    if (!q.path?.trim()) {
      // 根级：Windows 列所有盘符，其他平台给根目录
      const roots: Array<{ name: string; path: string }> = [];
      if (process.platform === "win32") {
        for (let i = 65; i <= 90; i++) {
          const root = `${String.fromCharCode(i)}:\\`;
          if (existsSync(root)) roots.push({ name: root, path: root });
        }
      } else {
        roots.push({ name: "/", path: "/" });
      }
      return { path: null, parent: null, dirs: roots, home: homedir() };
    }
    const target = resolve(q.path.trim());
    if (!existsSync(target)) {
      return reply.code(400).send({ error: `目录不存在：${target}` });
    }
    let dirs: Array<{ name: string; path: string }>;
    try {
      dirs = readdirSync(target, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => ({ name: entry.name, path: join(target, entry.name) }))
        .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    } catch (error) {
      return reply
        .code(400)
        .send({ error: `无法读取目录：${error instanceof Error ? error.message : String(error)}` });
    }
    const parent = dirname(target);
    return {
      path: target,
      parent: parent === target ? null : parent,
      dirs,
      home: homedir(),
    };
  });

  // ---------- 职位（岗位上下文交接） ----------
  app.get("/api/roles", async () => ({ roles: office.store.listRoles() }));

  app.post("/api/roles", async (request, reply) => {
    const body = (request.body ?? {}) as {
      name?: string;
      description?: string;
      groupId?: string;
    };
    if (!body.name?.trim()) return reply.code(400).send({ error: "name 不能为空" });
    const result = office.createRole(body.name, body.description, body.groupId);
    if (!result.ok) return reply.code(409).send({ error: result.error });
    return result.role;
  });

  app.patch("/api/roles/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { groupId?: string };
    if (!body.groupId?.trim()) return reply.code(400).send({ error: "groupId 不能为空" });
    const result = office.setRoleDepartment(id, body.groupId.trim());
    if (!result.ok) return reply.code(404).send({ error: result.error });
    return { ok: true, role: office.store.getRoleById(id) };
  });

  app.delete("/api/roles/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = office.deleteRole(id);
    if (!result.ok) return reply.code(404).send({ error: result.error });
    return { ok: true };
  });

  app.get("/api/roles/:id/dossier", async (request, reply) => {
    const { id } = request.params as { id: string };
    const dossier = office.roleDossier(id);
    if (!dossier) return reply.code(404).send({ error: "职位不存在" });
    return dossier;
  });

  app.post("/api/roles/:id/notes", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { title?: string; content?: string; author?: string };
    if (!body.title?.trim() || !body.content?.trim()) {
      return reply.code(400).send({ error: "title 与 content 不能为空" });
    }
    const result = office.writeRoleNote({
      roleId: id,
      title: body.title,
      content: body.content,
      author: body.author ?? office.bossName(),
    });
    if (!result.ok) return reply.code(404).send({ error: result.error });
    return { ok: true, noteId: result.noteId };
  });

  app.delete("/api/roles/:roleId/notes/:noteId", async (request, reply) => {
    const { noteId } = request.params as { roleId: string; noteId: string };
    if (!office.store.deleteRoleNote(noteId)) {
      return reply.code(404).send({ error: "笔记不存在" });
    }
    return { ok: true };
  });

  // ---------- 清空频道消息 ----------
  app.delete("/api/channels/:channel/messages", async (request, reply) => {
    const { channel } = request.params as { channel: string };
    const query = (request.query ?? {}) as { events?: string };
    const result = office.clearChannel(channel, {
      includeEvents: query.events === "1" || query.events === "true",
    });
    if (!result.ok) return reply.code(404).send({ error: result.error });
    return { ok: true, cleared: result.cleared, clearedEvents: result.clearedEvents };
  });

  // ---------- 项目组 ----------
  app.get("/api/groups", async () => ({ groups: office.store.listGroups() }));

  app.post("/api/groups", async (request, reply) => {
    const body = (request.body ?? {}) as { name?: string };
    if (!body.name?.trim()) return reply.code(400).send({ error: "name 不能为空" });
    const result = office.createGroup(body.name);
    if (!result.ok) return reply.code(409).send({ error: result.error });
    return result.group;
  });

  app.delete("/api/groups/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = office.deleteGroup(id);
    if (!result.ok) return reply.code(404).send({ error: result.error });
    return { ok: true };
  });

  app.post("/api/tasks", async (request, reply) => {
    const body = (request.body ?? {}) as {
      title?: string;
      description?: string;
      assignee?: string;
      acceptance_criteria?: string;
    };
    if (!body.title?.trim()) return reply.code(400).send({ error: "title 不能为空" });
    return office.createTask({
      title: body.title.trim(),
      description: body.description ?? null,
      createdBy: office.bossName(),
      assigneeName: body.assignee ?? null,
      acceptanceCriteria: body.acceptance_criteria?.trim() || null,
    });
  });

  app.patch("/api/tasks/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      status?: any;
      assignee?: string | null;
      acceptance_criteria?: string;
    };
    // 验收标准更新（创建后也可补录）
    if (body.acceptance_criteria !== undefined) {
      const task = office.store.getTask(id);
      if (!task) return reply.code(404).send({ error: "任务不存在" });
      office.store.db
        .prepare("UPDATE tasks SET acceptance_criteria = ? WHERE id = ?")
        .run(String(body.acceptance_criteria), id);
    }
    const result = office.updateTask({
      taskId: id,
      status: body.status,
      assigneeName: body.assignee,
      byAgentName: office.bossName(),
    });
    if (!result) return reply.code(404).send({ error: "任务不存在" });
    if ("error" in result) return reply.code(409).send({ error: result.error });
    return result;
  });

  // 任务验收：验收通过（review → done）或打回（review → in_progress，附意见）
  app.post("/api/tasks/:id/review", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { action?: "accept" | "reject"; note?: string };
    const task = office.store.getTask(id);
    if (!task) return reply.code(404).send({ error: "任务不存在" });
    if (task.status !== "review") {
      return reply.code(409).send({ error: `当前状态为 ${task.status}，只能验收 review 状态的任务` });
    }
    const next = body.action === "reject" ? "in_progress" : "done";
    const result = office.updateTask({
      taskId: id,
      status: next,
      byAgentName: office.bossName(),
      note: body.note,
    });
    if (!result) return reply.code(404).send({ error: "任务不存在" });
    if ("error" in result) {
      return reply.code(409).send({ error: result.error });
    }
    office.event({
      type: "task",
      text: body.action === "reject"
        ? `任务「${truncate(task.title, 40)}」打回：${body.note ?? "未附意见"}`
        : `任务「${truncate(task.title, 40)}」验收通过`,
    });
    return result;
  });

  app.get("/api/tasks/:id/timeline", async (request, reply) => {
    const { id } = request.params as { id: string };
    const timeline = office.getTaskTimeline(id);
    if (!timeline) return reply.code(404).send({ error: "任务不存在" });
    return timeline;
  });

  app.post("/api/agents/managed", async (request, reply) => {
    const body = (request.body ?? {}) as {
      name?: string;
      kind?: "codex" | "cursor" | "claude" | "kimi" | "qoder" | "kilo" | "deepseek" | "deepseek-code" | "dsh";
      workspace?: string;
      sandbox?: "read-only" | "workspace-write";
      model?: string;
    };
    if (!body.name?.trim()) return reply.code(400).send({ error: "name 不能为空" });
    if (/^\d+$/.test(body.name.trim())) {
      return reply.code(400).send({ error: "工号不能是纯数字（容易误 @），请带上业务前缀，如 codex-画布" });
    }
    const kindMap = {
      codex: "codex-managed",
      cursor: "cursor-managed",
      claude: "claude-managed",
      kimi: "kimi-managed",
      qoder: "qoder-managed",
      kilo: "kilo-managed",
      deepseek: "deepseek-managed",
      "deepseek-code": "claude-managed",
      dsh: "dsh-managed",
    } as const;
    const kind = body.kind ? kindMap[body.kind] : undefined;
    if (!kind) {
      return reply
        .code(400)
        .send({ error: "kind 必须是 codex、cursor、claude、kimi、qoder、kilo、deepseek、deepseek-code 或 dsh" });
    }
    if (office.store.getAgentByName(body.name.trim())) {
      return reply.code(409).send({ error: "该工号已存在" });
    }
    const agent = office.store.registerAgent({
      name: body.name.trim(),
      kind,
      workspace: body.workspace?.trim() || null,
      meta: {
        ...(kind !== "cursor-managed" ? { sandbox: body.sandbox ?? "read-only" } : {}),
        ...(body.model?.trim() ? { model: body.model.trim() } : {}),
        ...(body.kind === "deepseek-code" ? { provider: "deepseek" } : {}),
      },
      status: "online",
    });
    office.event({ type: "join", agentId: agent.id, text: "托管工位创建" });
    return agent;
  });

  app.patch("/api/agents/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      name?: string;
      model?: string;
      title?: string;
      /** 组归属整体覆盖；空数组 = 退出所有组 */
      groupIds?: string[];
      /** 任职职位 ID；null = 卸任 */
      roleId?: string | null;
      /** 人物形象图 URL（/files/xxx）；空字符串 = 清除 */
      spriteUrl?: string;
    };
    const agent = office.renameAgent(id, body);
    if (!agent) return reply.code(409).send({ error: "改名失败：Agent 不存在或工号已被占用" });
    if (body.spriteUrl !== undefined) {
      const url = String(body.spriteUrl).trim();
      if (url && !url.startsWith("/files/")) {
        return reply.code(400).send({ error: "spriteUrl 必须是 /files/ 开头的已上传图片" });
      }
      office.store.updateAgentMeta(id, { spriteUrl: url || undefined });
      office.bus.publish({ type: "agent", payload: { agentId: id } });
    }
    if (body.groupIds !== undefined) {
      if (!Array.isArray(body.groupIds) || body.groupIds.some((g) => typeof g !== "string")) {
        return reply.code(400).send({ error: "groupIds 必须是字符串数组" });
      }
      const result = office.assignGroups(id, body.groupIds);
      if (!result.ok) return reply.code(400).send({ error: result.error });
    }
    if (body.roleId !== undefined) {
      const result = office.assignRole(id, body.roleId);
      if (!result.ok) return reply.code(400).send({ error: result.error });
    }
    return office.store.listAgents().find((a) => a.id === id) ?? agent;
  });

  app.delete("/api/agents/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = office.deleteAgent(id);
    if (!result.ok) return reply.code(400).send({ error: result.error });
    return { ok: true };
  });

  // 一键归档：全部超期离线（默认 72 小时）且名下无未完成任务的员工转 archived
  app.post("/api/agents/archive-all", async (request, reply) => {
    const body = (request.body ?? {}) as { idle_ms?: number };
    const archived = office.archiveAllStale(
      Number.isFinite(body.idle_ms) && Number(body.idle_ms!) > 0 ? Number(body.idle_ms) : undefined,
    );
    return { ok: true, archived };
  });

  app.post("/api/agents/:id/promote", async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = office.promoteAgent(id);
    if (!result.ok) return reply.code(400).send({ error: result.error });
    return { ok: true, agent: result.agent };
  });

  // 终端直连输入：原样透传到底层会话（不套办公室提示词）
  app.post("/api/agents/:id/input", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { text?: string; images?: string[] };
    if (typeof body.text !== "string" || !body.text.trim()) {
      return reply.code(400).send({ error: "text 不能为空" });
    }
    const images = Array.isArray(body.images)
      ? body.images.filter((u) => typeof u === "string" && u.startsWith("/files/"))
      : undefined;
    const result = office.directInput(id, body.text, images);
    if (!result.ok) return reply.code(400).send({ error: result.error });
    return { ok: true };
  });

  app.post("/api/agents/:id/stop", async (request, reply) => {
    const { id } = request.params as { id: string };
    const agent = office.store.getAgentById(id);
    if (!agent) return reply.code(404).send({ error: "成员不存在" });
    const stopped = office.stopRun(id) || Boolean(office.pty?.interrupt(id));
    if (!stopped) return reply.code(409).send({ error: "该成员当前没有可终止的执行" });
    return { ok: true };
  });

  // ---------- 控制层：编队（拖动挂上级）与驱动模式 ----------
  app.get("/api/gateway/stats", async (): Promise<GatewayStats> => {
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const ds = deepseek();
    return {
      today: office.store.llmTotals(startOfDay.getTime()),
      total: office.store.llmTotals(0),
      byAgent: office.store.llmByAgent(20),
      recent: office.store.listLlmCalls(50),
      configured: Boolean(ds.apiKey),
      model: ds.model,
    };
  });

  // ---------- 指挥台：创建指挥官 / 换模型接管历史会话 ----------
  const isCommanderRuntime = (v: unknown): v is CommanderRuntime =>
    typeof v === "string" && (COMMANDER_RUNTIMES as readonly string[]).includes(v);

  app.get("/api/commanders", async () => ({ commanders: office.commanders.list() }));

  app.post("/api/commanders", async (request, reply) => {
    const body = (request.body ?? {}) as {
      runtime?: string;
      name?: string;
      workspace?: string;
      model?: string;
      writable?: boolean;
    };
    if (!isCommanderRuntime(body.runtime)) {
      return reply.code(400).send({ error: `runtime 必须是 ${COMMANDER_RUNTIMES.join("、")}` });
    }
    if (body.workspace?.trim() && !existsSync(body.workspace.trim())) {
      return reply.code(400).send({ error: `工作目录不存在：${body.workspace.trim()}` });
    }
    const result = office.commanders.create({ ...body, runtime: body.runtime });
    if (!result.ok) return reply.code(400).send({ error: result.error });
    return { ok: true, agent: result.agent };
  });

  app.post("/api/agents/:id/takeover", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { runtime?: string; model?: string };
    if (!isCommanderRuntime(body.runtime)) {
      return reply.code(400).send({ error: `runtime 必须是 ${COMMANDER_RUNTIMES.join("、")}` });
    }
    const result = office.commanders.takeover(id, { runtime: body.runtime, model: body.model });
    if (!result.ok) return reply.code(400).send({ error: result.error });
    return result;
  });

  // 编队隔离：老板在网页上审 / 合并下级 worktree 的改动
  app.get("/api/agents/:id/changes", async (request, reply) => {
    const { id } = request.params as { id: string };
    const agent = office.store.getAgentById(id);
    if (!agent) return reply.code(404).send({ error: "成员不存在" });
    const result = await office.team.changes(office.bossName(), agent.name, 200_000);
    if (!result.ok) return reply.code(400).send({ error: result.error });
    return result;
  });

  app.post("/api/agents/:id/merge", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { mode?: string };
    const agent = office.store.getAgentById(id);
    if (!agent) return reply.code(404).send({ error: "成员不存在" });
    const result = await office.team.merge(office.bossName(), agent.name, body.mode === "threeway" ? "threeway" : "apply");
    if (!result.ok) return reply.code(400).send({ error: result.error });
    return result;
  });

  app.get("/api/team", async () => {
    const result = office.team.status(office.bossName(), 4);
    return result.ok ? { team: result.team } : { team: [] };
  });

  app.post("/api/agents/:id/parent", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { parentId?: string | null };
    const result = office.team.setParent(id, body.parentId ?? null);
    if (!result.ok) return reply.code(400).send({ error: result.error });
    return { ok: true, agent: result.agent };
  });

  app.post("/api/agents/:id/mode", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { mode?: string };
    if (body.mode !== "auto" && body.mode !== "human" && body.mode !== "paused") {
      return reply.code(400).send({ error: "mode 必须是 auto、human 或 paused" });
    }
    const agent = office.store.getAgentById(id);
    if (!agent) return reply.code(404).send({ error: "成员不存在" });
    const result = office.team.setDriveMode(office.bossName(), agent.name, body.mode);
    if (!result.ok) return reply.code(400).send({ error: result.error });
    return { ok: true, agent: result.agent };
  });

  app.post("/api/agents/:id/avatar", async (request, reply) => {
    const { id } = request.params as { id: string };
    const agent = office.store.getAgentById(id);
    if (!agent) return reply.code(404).send({ error: "成员不存在" });
    const body = (request.body ?? {}) as { style?: string };
    const { svg, source } = await generateAvatar(agent, body.style?.trim() || undefined);
    office.store.updateAgentMeta(id, { avatarSvg: svg });
    office.event({
      type: "rename",
      agentId: id,
      text: source === "codex" ? "codex 为其生成了新头像" : "生成了本地几何头像",
    });
    office.bus.publish({ type: "agent", payload: { agentId: id } });
    return { ok: true, source, agent: office.store.getAgentById(id) };
  });

  app.get("/api/agents/:id/history", async (request, reply) => {
    const { id } = request.params as { id: string };
    const agent = office.store.getAgentById(id);
    if (!agent) return reply.code(404).send({ error: "成员不存在" });
    const query = request.query as { limit?: string; since?: string };
    return {
      agent: { id: agent.id, name: agent.name, kind: agent.kind, status: agent.status },
      lines: office.store.listHistory(id, {
        limit: query.limit ? Number(query.limit) : 500,
        since: query.since ? Number(query.since) : undefined,
      }),
    };
  });

  app.get("/api/terminals", async () => {
    // 托管工位 + 带续聊凭证的手工会话（后者可通过直连输入激活）
    const agents = office.store.listAgents().filter((a) => {
      if (a.kind.endsWith("-managed")) return true;
      const meta = a.meta as { threadId?: string; sessionId?: string };
      if (a.kind === "codex-cli" && meta.threadId) return true;
      if (a.kind === "claude-cli" && meta.sessionId) return true;
      return false;
    });
    return {
      agents: agents.map((a) => ({
        id: a.id,
        name: a.name,
        kind: a.kind,
        status: a.status,
        lastSeenAt: a.lastSeenAt,
        lines: office.terminals.get(a.id),
      })),
    };
  });

  // ---------- 日志（对网页与所有 Agent 开放） ----------
  app.get("/api/logs", async (request) => {
    const query = request.query as { limit?: string; since?: string; source?: string };
    return {
      logs: office.logs.list({
        limit: query.limit ? Number(query.limit) : 200,
        since: query.since ? Number(query.since) : undefined,
        source: query.source || undefined,
      }),
    };
  });

  // ---------- 公共知识库 ----------
  app.get("/api/kb/catalog", async () => ({ catalog: office.store.kbCatalog() }));

  // 待审队列（知识策展后台）
  app.get("/api/kb/pending", async () => ({ docs: office.kbPending() }));

  // 知识生命周期切换：pending → active（批准） / active ↔ retired（退役/恢复）
  app.post("/api/kb/docs/:id/status", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { status?: string };
    const status = body.status;
    if (status !== "pending" && status !== "active" && status !== "retired") {
      return reply.code(400).send({ error: "status 必须是 pending / active / retired" });
    }
    const doc = office.kbSetStatus(id, status, office.bossName());
    if (!doc) return reply.code(404).send({ error: "文档不存在" });
    return doc;
  });

  app.get("/api/kb/docs", async (request) => {
    const query = request.query as { category?: string; q?: string };
    if (query.q?.trim()) return { docs: office.store.searchKbDocs(query.q.trim()) };
    return { docs: office.store.listKbDocs(query.category?.trim() || undefined) };
  });

  app.get("/api/kb/docs/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const doc = office.store.getKbDoc(id);
    if (!doc) return reply.code(404).send({ error: "文档不存在" });
    return doc;
  });

  app.post("/api/kb/docs", async (request, reply) => {
    const body = (request.body ?? {}) as {
      category?: string;
      title?: string;
      content?: string;
      tags?: string[];
      author?: string;
    };
    if (!body.category?.trim() || !body.title?.trim() || !body.content?.trim()) {
      return reply.code(400).send({ error: "category、title、content 均不能为空" });
    }
    const result = office.kbWrite({
      category: body.category,
      title: body.title,
      content: body.content,
      tags: body.tags,
      author: body.author?.trim() || office.bossName(),
      sourceType: "manual",
    });
    return result!.doc;
  });

  app.post("/api/kb/import", async (request, reply) => {
    const body = (request.body ?? {}) as {
      mode?: "paste" | "url" | "file";
      category?: string;
      title?: string;
      content?: string;
      url?: string;
      filename?: string;
      mime?: string;
      data?: string;
      tags?: string[];
    };
    if (!body.mode || !["paste", "url", "file"].includes(body.mode)) {
      return reply.code(400).send({ error: "mode 必须是 paste、url 或 file" });
    }
    const result = await office.kbImport({
      ...body,
      mode: body.mode,
      author: office.bossName(),
    });
    if (!result.ok) return reply.code(400).send({ error: result.error });
    return result.doc;
  });

  app.patch("/api/kb/docs/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      category?: string;
      title?: string;
      content?: string;
      tags?: string[];
    };
    const existing = office.store.getKbDoc(id);
    if (!existing) return reply.code(404).send({ error: "文档不存在" });
    const result = office.kbWrite({
      id,
      category: body.category ?? existing.category,
      title: body.title ?? existing.title,
      content: body.content ?? existing.content,
      tags: body.tags,
      author: office.bossName(),
    });
    return result!.doc;
  });

  app.delete("/api/kb/docs/:id", async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!office.kbDelete(id)) return reply.code(404).send({ error: "文档不存在" });
    return { ok: true };
  });

  app.post("/api/dispatch", async (request, reply) => {
    const body = (request.body ?? {}) as {
      title?: string;
      description?: string;
      agents?: string[];
    };
    if (!body.title?.trim()) return reply.code(400).send({ error: "title 不能为空" });
    const result = office.dispatchWork({
      title: body.title.trim(),
      description: body.description?.trim() || null,
      agentNames: body.agents?.filter((a) => a?.trim()),
      auto: !body.agents || body.agents.length === 0,
      requestedBy: office.bossName(),
    });
    if (!result) return reply.code(409).send({ error: "没有可分派的在线成员" });
    return result;
  });

  // ---------- SSE ----------
  app.get("/api/events", (request, reply) => {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    res.write(`event: hello\ndata: {}\n\n`);
    const unsubscribe = office.bus.subscribe((event) => {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    });
    const heartbeat = setInterval(() => res.write(`: ping\n\n`), 25_000);
    request.raw.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  // ---------- 附图静态服务 ----------
  await app.register(fastifyStatic, {
    root: uploadsDir,
    prefix: "/files/",
    decorateReply: false,
  });

  // ---------- 网页静态资源 ----------
  // 桌面客户端打包后 hub 与 web 不在源码目录里，用环境变量指过去
  const webDist = process.env.AGENT_OFFICE_WEB_DIST ?? join(HERE, "../../../web/dist");
  if (existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist });
    app.setNotFoundHandler((request, reply) => {
      if (request.url.startsWith("/api") || request.url.startsWith("/mcp")) {
        return reply.code(404).send({ error: "not found" });
      }
      return reply.sendFile("index.html");
    });
  }

  return app;
}
