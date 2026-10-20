import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type {
  AgentCard,
  AgentKind,
  AgentStatus,
  DriveCapability,
  DriveMode,
  LlmCall,
  BriefInput,
  KbDoc,
  KbSourceType,
  KbStatus,
  OfficeBrief,
  OfficeEvent,
  OfficeGroup,
  OfficeMessage,
  OfficeRole,
  OfficeTask,
  RoleNote,
  TaskHandoff,
  TaskHandoffStatus,
  TaskStatus,
  TaskTimeline,
  TaskTimelineItem,
} from "@agent-office/protocol";
import { DEFAULT_DEPARTMENT_NAME } from "@agent-office/protocol";
import { now, uuid } from "../util.js";
import { applyMigrations } from "./migrations.js";

/** 基础表结构（不含演进列，列演进一律走 migrations.ts 的版本化迁移） */
export const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'offline',
  workspace TEXT,
  meta TEXT NOT NULL DEFAULT '{}',
  last_seen_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions(
  external_key TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages(
  id TEXT PRIMARY KEY,
  from_agent_id TEXT,
  text TEXT NOT NULL,
  mentions TEXT NOT NULL DEFAULT '[]',
  task_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS deliveries(
  message_id TEXT NOT NULL,
  to_agent_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  read_at INTEGER,
  PRIMARY KEY(message_id, to_agent_id)
);
CREATE TABLE IF NOT EXISTS tasks(
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  assignee_agent_id TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS briefs(
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  task_id TEXT,
  kind TEXT NOT NULL,
  source TEXT NOT NULL,
  idempotency_key TEXT UNIQUE,
  title TEXT NOT NULL,
  result TEXT NOT NULL,
  progress TEXT,
  decisions TEXT,
  artifacts TEXT,
  blockers TEXT,
  next_steps TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events(
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  agent_id TEXT,
  text TEXT,
  payload TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS token_usage(
  agent_id TEXT NOT NULL,
  day TEXT NOT NULL,
  tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(agent_id, day)
);
CREATE TABLE IF NOT EXISTS history(
  agent_id TEXT NOT NULL,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_history_agent ON history(agent_id, at);
CREATE TABLE IF NOT EXISTS kb_docs(
  id TEXT PRIMARY KEY,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  author TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_kb_category ON kb_docs(category, updated_at DESC);
CREATE TABLE IF NOT EXISTS groups(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS group_members(
  group_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  PRIMARY KEY(group_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_group_members_agent ON group_members(agent_id);
CREATE TABLE IF NOT EXISTS roles(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL COLLATE NOCASE UNIQUE,
  description TEXT,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS role_notes(
  id TEXT PRIMARY KEY,
  role_id TEXT NOT NULL,
  title TEXT NOT NULL,
  content TEXT NOT NULL,
  author TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_role_notes_role ON role_notes(role_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS role_messages(
  role_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  PRIMARY KEY(role_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_deliveries_to ON deliveries(to_agent_id, status);
CREATE INDEX IF NOT EXISTS idx_briefs_created ON briefs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at DESC);
`;

interface AgentRow {
  id: string;
  name: string;
  kind: string;
  status: string;
  workspace: string | null;
  meta: string;
  last_seen_at: number | null;
  created_at: number;
  parent_id?: string | null;
  drive_mode?: string | null;
}

/** 终端驱动可识别的 CLI（办公室内置终端里能开的那几种） */
const PTY_KINDS = new Set(["codex-cli", "claude-cli", "kimi-cli"]);

/**
 * 推断驱动能力：托管进程 > 内置终端伪终端 > 续聊凭证 > 收件箱。
 * 纯函数，只看类型与 meta（shellTermId 在终端退出时由驱动器清除）。
 */
export function inferDriveCapability(kind: string, meta: Record<string, unknown>): DriveCapability {
  if (kind.endsWith("-managed")) return "managed";
  if (PTY_KINDS.has(kind) && typeof meta.shellTermId === "string") return "pty";
  if (kind === "codex-cli" && typeof meta.threadId === "string") return "resume";
  if (kind === "claude-cli" && typeof meta.sessionId === "string") return "resume";
  return "inbox";
}

/** 本地时区的 YYYY-MM-DD，作为 token 日结键 */
function dayKey(): string {
  return new Date().toLocaleDateString("sv");
}

function rowToAgent(row: AgentRow): AgentCard {
  const meta = JSON.parse(row.meta ?? "{}") as Record<string, unknown>;
  return {
    id: row.id,
    name: row.name,
    kind: row.kind as AgentKind,
    status: row.status as AgentStatus,
    workspace: row.workspace,
    meta,
    lastSeenAt: row.last_seen_at,
    createdAt: row.created_at,
    parentId: row.parent_id ?? null,
    driveMode: (row.drive_mode as DriveMode | null) ?? "auto",
    drive: inferDriveCapability(row.kind, meta),
  };
}

export class OfficeStore {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
    // 版本化迁移：老库缺哪个补哪个，已存在的结构只打标不重复执行（见 migrations.ts）
    applyMigrations(this.db);
  }

  close(): void {
    this.db.close();
  }

  // ---------- Agents ----------

  registerAgent(input: {
    name: string;
    kind: AgentKind;
    workspace?: string | null;
    meta?: Record<string, unknown>;
    status?: AgentStatus;
  }): AgentCard {
    const existing = this.getAgentByName(input.name);
    if (existing) {
      const wasArchived = existing.status === "archived";
      this.db
        .prepare(
          `UPDATE agents SET status = ?, workspace = COALESCE(?, workspace),
           meta = ?, last_seen_at = ? WHERE id = ?`,
        )
        .run(
          input.status ?? "online",
          input.workspace ?? null,
          JSON.stringify({ ...existing.meta, ...(input.meta ?? {}) }),
          now(),
          existing.id,
        );
      this.autoAssignAgentRole(existing.id);
      if (wasArchived) {
        // 同名工号重新注册：员工自动复活，原部门与职位档案无缝接回
        this.syncAgentToRoleDepartment(existing.id);
        this.insertEvent({
          type: "join",
          agentId: existing.id,
          text: "同名工号重新注册，员工自动复活（原部门与职位档案保留）",
        });
      }
      return this.getAgentById(existing.id)!;
    }
    const id = uuid();
    this.db
      .prepare(
        `INSERT INTO agents(id, name, kind, status, workspace, meta, last_seen_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.kind,
        input.status ?? "online",
        input.workspace ?? null,
        JSON.stringify(input.meta ?? {}),
        now(),
        now(),
      );
    this.autoAssignAgentRole(id);
    return this.getAgentById(id)!;
  }

  getAgentById(id: string): AgentCard | null {
    const row = this.db.prepare("SELECT * FROM agents WHERE id = ?").get(id) as
      | AgentRow
      | undefined;
    return row ? rowToAgent(row) : null;
  }

  getAgentByName(name: string): AgentCard | null {
    const row = this.db
      .prepare("SELECT * FROM agents WHERE name = ? COLLATE NOCASE")
      .get(name) as AgentRow | undefined;
    return row ? rowToAgent(row) : null;
  }

  listAgents(): AgentCard[] {
    const rows = this.db
      .prepare("SELECT * FROM agents ORDER BY created_at ASC")
      .all() as unknown as AgentRow[];
    const agents = rows.map(rowToAgent);
    const pending = this.db
      .prepare(
        `SELECT to_agent_id AS agentId, COUNT(*) AS cnt FROM deliveries
         WHERE status = 'pending' GROUP BY to_agent_id`,
      )
      .all() as unknown as Array<{ agentId: string; cnt: number }>;
    const map = new Map(pending.map((p) => [p.agentId, p.cnt]));
    const tokens = this.db
      .prepare("SELECT agent_id AS agentId, tokens FROM token_usage WHERE day = ?")
      .all(dayKey()) as unknown as Array<{ agentId: string; tokens: number }>;
    const tokenMap = new Map(tokens.map((t) => [t.agentId, t.tokens]));
    const done = this.db
      .prepare(
        `SELECT assignee_agent_id AS agentId, COUNT(*) AS cnt FROM tasks
         WHERE status = 'done' AND assignee_agent_id IS NOT NULL GROUP BY assignee_agent_id`,
      )
      .all() as unknown as Array<{ agentId: string; cnt: number }>;
    const doneMap = new Map(done.map((d) => [d.agentId, d.cnt]));
    const memberships = this.db
      .prepare(
        `SELECT gm.agent_id AS agentId, gm.group_id AS groupId, g.name AS groupName
         FROM group_members gm JOIN groups g ON g.id = gm.group_id
         ORDER BY g.created_at ASC`,
      )
      .all() as unknown as Array<{ agentId: string; groupId: string; groupName: string }>;
    const groupMap = new Map<string, Array<{ id: string; name: string }>>();
    for (const m of memberships) {
      const list = groupMap.get(m.agentId) ?? [];
      list.push({ id: m.groupId, name: m.groupName });
      groupMap.set(m.agentId, list);
    }
    for (const agent of agents) {
      agent.pendingCount = map.get(agent.id) ?? 0;
      agent.todayTokens = tokenMap.get(agent.id) ?? 0;
      agent.doneTasks = doneMap.get(agent.id) ?? 0;
      const groups = groupMap.get(agent.id) ?? [];
      agent.groupIds = groups.map((g) => g.id);
      agent.groupNames = groups.map((g) => g.name);
    }
    return agents;
  }

  // ---------- 项目组 ----------

  createGroup(name: string): OfficeGroup | null {
    const trimmed = name.trim();
    if (!trimmed) return null;
    if (this.getGroupByName(trimmed)) return null;
    const id = uuid();
    this.db
      .prepare("INSERT INTO groups(id, name, created_at) VALUES (?, ?, ?)")
      .run(id, trimmed, now());
    return this.getGroupById(id);
  }

  getGroupById(id: string): OfficeGroup | null {
    const row = this.db.prepare("SELECT * FROM groups WHERE id = ?").get(id) as
      | { id: string; name: string; created_at: number }
      | undefined;
    return row ? { id: row.id, name: row.name, createdAt: row.created_at } : null;
  }

  getGroupByName(name: string): OfficeGroup | null {
    const row = this.db
      .prepare("SELECT * FROM groups WHERE name = ? COLLATE NOCASE")
      .get(name.trim()) as { id: string; name: string; created_at: number } | undefined;
    return row ? { id: row.id, name: row.name, createdAt: row.created_at } : null;
  }

  listGroups(): OfficeGroup[] {
    const rows = this.db
      .prepare(
        `SELECT g.id, g.name, g.created_at, COUNT(gm.agent_id) AS member_count
         FROM groups g LEFT JOIN group_members gm ON gm.group_id = g.id
         GROUP BY g.id ORDER BY g.created_at ASC`,
      )
      .all() as unknown as Array<{
      id: string;
      name: string;
      created_at: number;
      member_count: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      createdAt: r.created_at,
      memberCount: r.member_count,
    }));
  }

  /** 解散部门：职位回落综合部，成员退出该部门频道；历史消息保留 */
  deleteGroup(id: string): boolean {
    if (!this.getGroupById(id)) return false;
    const fallback = this.ensureDefaultDepartment();
    if (fallback.id !== id) {
      this.db.prepare("UPDATE roles SET group_id = ? WHERE group_id = ?").run(fallback.id, id);
    } else {
      // 不允许删综合部时把职位挂空：若真要删，职位 group_id 置空再由下次 ensure 补回
      this.db.prepare("UPDATE roles SET group_id = NULL WHERE group_id = ?").run(id);
    }
    this.db.prepare("DELETE FROM group_members WHERE group_id = ?").run(id);
    this.db.prepare("DELETE FROM groups WHERE id = ?").run(id);
    return true;
  }

  /** 确保默认部门「综合部」存在并返回 */
  ensureDefaultDepartment(): OfficeGroup {
    const existing = this.getGroupByName(DEFAULT_DEPARTMENT_NAME);
    if (existing) return existing;
    const created = this.createGroup(DEFAULT_DEPARTMENT_NAME);
    if (!created) {
      // 竞态下可能刚被插入
      return this.getGroupByName(DEFAULT_DEPARTMENT_NAME)!;
    }
    return created;
  }

  /** 把员工同步到其职位所属部门（单部门归属） */
  syncAgentToRoleDepartment(agentId: string): void {
    const agent = this.getAgentById(agentId);
    if (!agent || agent.kind === "user" || agent.kind === "supervisor") return;
    const roleId = (agent.meta as { roleId?: string }).roleId;
    if (!roleId) {
      this.setAgentGroups(agentId, []);
      return;
    }
    const role = this.getRoleById(roleId);
    const deptId = role?.groupId ?? this.ensureDefaultDepartment().id;
    this.setAgentGroups(agentId, [deptId]);
  }

  /** Hub 启动时为全体在岗员工补齐部门归属 */
  syncAllAgentsToRoleDepartments(): number {
    this.ensureDefaultDepartment();
    let n = 0;
    for (const agent of this.listAgents()) {
      if (agent.kind === "user" || agent.kind === "supervisor") continue;
      const before = (agent.groupIds ?? []).join(",");
      this.syncAgentToRoleDepartment(agent.id);
      const after = this.agentGroupIds(agent.id).join(",");
      if (before !== after) n += 1;
    }
    return n;
  }

  /** 整体覆盖一名员工的组归属（可同时在多个组）；有任一组不存在则整体失败 */
  setAgentGroups(agentId: string, groupIds: string[]): boolean {
    const unique = [...new Set(groupIds)];
    if (unique.some((gid) => !this.getGroupById(gid))) return false;
    this.db.prepare("DELETE FROM group_members WHERE agent_id = ?").run(agentId);
    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO group_members(group_id, agent_id) VALUES (?, ?)",
    );
    for (const gid of unique) stmt.run(gid, agentId);
    return true;
  }

  agentGroupIds(agentId: string): string[] {
    const rows = this.db
      .prepare("SELECT group_id AS groupId FROM group_members WHERE agent_id = ?")
      .all(agentId) as unknown as Array<{ groupId: string }>;
    return rows.map((r) => r.groupId);
  }

  groupMembers(groupId: string): AgentCard[] {
    return this.listAgents().filter((a) => a.groupIds?.includes(groupId));
  }

  // ---------- 职位（岗位上下文的锚点） ----------

  createRole(name: string, description?: string, groupId?: string | null): OfficeRole | null {
    const id = uuid();
    const deptId = groupId?.trim() || this.ensureDefaultDepartment().id;
    if (!this.getGroupById(deptId)) return null;
    try {
      this.db
        .prepare(
          "INSERT INTO roles(id, name, description, group_id, created_at) VALUES (?, ?, ?, ?, ?)",
        )
        .run(id, name.trim(), description?.trim() || null, deptId, now());
    } catch {
      return null; // 重名
    }
    return this.getRoleById(id);
  }

  getRoleById(id: string): OfficeRole | null {
    const row = this.db
      .prepare(
        `SELECT r.*, g.name AS group_name FROM roles r
         LEFT JOIN groups g ON g.id = r.group_id WHERE r.id = ?`,
      )
      .get(id) as
      | {
          id: string;
          name: string;
          description: string | null;
          group_id: string | null;
          group_name: string | null;
          created_at: number;
        }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      groupId: row.group_id,
      groupName: row.group_name,
      createdAt: row.created_at,
    };
  }

  listRoles(): OfficeRole[] {
    const rows = this.db
      .prepare(
        `SELECT r.*, g.name AS group_name FROM roles r
         LEFT JOIN groups g ON g.id = r.group_id ORDER BY r.created_at ASC`,
      )
      .all() as unknown as Array<{
      id: string;
      name: string;
      description: string | null;
      group_id: string | null;
      group_name: string | null;
      created_at: number;
    }>;
    const agents = this.listAgents();
    const noteStmt = this.db.prepare(
      "SELECT COUNT(*) AS cnt FROM role_notes WHERE role_id = ?",
    );
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description,
      groupId: row.group_id,
      groupName: row.group_name,
      createdAt: row.created_at,
      holderNames: agents
        .filter((a) => (a.meta as { roleId?: string }).roleId === row.id)
        .map((a) => a.name),
      noteCount: (noteStmt.get(row.id) as { cnt: number }).cnt,
    }));
  }

  /** 调整职位所属部门；返回是否成功 */
  setRoleDepartment(roleId: string, groupId: string): boolean {
    const role = this.getRoleById(roleId);
    if (!role) return false;
    if (!this.getGroupById(groupId)) return false;
    this.db.prepare("UPDATE roles SET group_id = ? WHERE id = ?").run(groupId, roleId);
    for (const agent of this.listAgents()) {
      if ((agent.meta as { roleId?: string }).roleId === roleId) {
        this.syncAgentToRoleDepartment(agent.id);
      }
    }
    return true;
  }

  /**
   * 自动选岗：普通员工注册时进入当前人数最少的职位；同人数按职位创建顺序选择。
   * 已有人工任命永不覆盖，user / supervisor 不占用业务职位。
   */
  private autoAssignAgentRole(agentId: string): OfficeRole | null {
    const agent = this.getAgentById(agentId);
    if (!agent || agent.kind === "user" || agent.kind === "supervisor") return null;
    if ((agent.meta as { roleId?: string }).roleId) return null;
    const role = this.listRoles().sort((a, b) => {
      const holderDiff = (a.holderNames?.length ?? 0) - (b.holderNames?.length ?? 0);
      return holderDiff || a.createdAt - b.createdAt;
    })[0];
    if (!role || !this.setAgentRole(agentId, role.id)) return null;
    return role;
  }

  /** Hub 启动或新建职位时，为历史未任职员工补齐职位。 */
  assignRolesToUnassignedAgents(): number {
    let assigned = 0;
    for (const agent of this.listAgents()) {
      if (this.autoAssignAgentRole(agent.id)) assigned += 1;
    }
    return assigned;
  }

  /** 删除职位：清空在岗者的任职、连带删除档案笔记与定向消息索引 */
  deleteRole(id: string): boolean {
    const role = this.getRoleById(id);
    if (!role) return false;
    for (const agent of this.listAgents()) {
      if ((agent.meta as { roleId?: string }).roleId === id) {
        this.updateAgentMeta(agent.id, { roleId: undefined, title: undefined });
      }
    }
    this.db.prepare("DELETE FROM role_notes WHERE role_id = ?").run(id);
    this.db.prepare("DELETE FROM role_messages WHERE role_id = ?").run(id);
    // 知识库内容不随职位删除，转为全办公室公共知识。
    this.db.prepare("UPDATE kb_docs SET role_id = NULL WHERE role_id = ?").run(id);
    this.db.prepare("DELETE FROM roles WHERE id = ?").run(id);
    return true;
  }

  /** 任免：roleId 为 null 表示卸任。职位显示名同步进 meta.title；部门跟随职位 */
  setAgentRole(agentId: string, roleId: string | null): boolean {
    const agent = this.getAgentById(agentId);
    if (!agent) return false;
    if (roleId === null) {
      this.updateAgentMeta(agentId, { roleId: undefined, title: undefined });
      this.syncAgentToRoleDepartment(agentId);
      return true;
    }
    const role = this.getRoleById(roleId);
    if (!role) return false;
    this.updateAgentMeta(agentId, { roleId, title: role.name });
    this.syncAgentToRoleDepartment(agentId);
    return true;
  }

  createRoleNote(input: {
    roleId: string;
    title: string;
    content: string;
    author?: string | null;
  }): RoleNote | null {
    if (!this.getRoleById(input.roleId)) return null;
    const id = uuid();
    const at = now();
    this.db
      .prepare(
        `INSERT INTO role_notes(id, role_id, title, content, author, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.roleId, input.title.trim(), input.content, input.author ?? null, at, at);
    return this.getRoleNote(id);
  }

  updateRoleNote(
    id: string,
    patch: { title?: string; content?: string },
  ): RoleNote | null {
    const note = this.getRoleNote(id);
    if (!note) return null;
    this.db
      .prepare("UPDATE role_notes SET title = ?, content = ?, updated_at = ? WHERE id = ?")
      .run(patch.title?.trim() || note.title, patch.content ?? note.content, now(), id);
    return this.getRoleNote(id);
  }

  deleteRoleNote(id: string): boolean {
    return Number(this.db.prepare("DELETE FROM role_notes WHERE id = ?").run(id).changes) > 0;
  }

  getRoleNote(id: string): RoleNote | null {
    const row = this.db.prepare("SELECT * FROM role_notes WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    return {
      id: row.id as string,
      roleId: row.role_id as string,
      title: row.title as string,
      content: row.content as string,
      author: (row.author as string) ?? null,
      createdAt: row.created_at as number,
      updatedAt: row.updated_at as number,
    };
  }

  listRoleNotes(roleId: string): RoleNote[] {
    const rows = this.db
      .prepare("SELECT id FROM role_notes WHERE role_id = ? ORDER BY updated_at DESC")
      .all(roleId) as unknown as Array<{ id: string }>;
    return rows.map((r) => this.getRoleNote(r.id)!).filter(Boolean);
  }

  /** 定向消息进岗位档案：消息路由到在岗者时打标 */
  tagRoleMessage(roleId: string, messageId: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO role_messages(role_id, message_id) VALUES (?, ?)")
      .run(roleId, messageId);
  }

  /** 岗位收到过的定向消息（近 N 条，老→新） */
  roleMessages(roleId: string, limit = 30): Array<{ fromName: string; text: string; createdAt: number }> {
    const rows = this.db
      .prepare(
        `SELECT COALESCE(a.name, m.from_name, '系统') AS fromName, m.text, m.created_at AS createdAt
         FROM role_messages rm
         JOIN messages m ON m.id = rm.message_id
         LEFT JOIN agents a ON a.id = m.from_agent_id
         WHERE rm.role_id = ?
         ORDER BY m.created_at DESC LIMIT ?`,
      )
      .all(roleId, limit) as unknown as Array<{ fromName: string; text: string; createdAt: number }>;
    return rows.reverse();
  }

  /** 历任在岗者发布的简报（近 N 条，新→老） */
  roleBriefs(roleId: string, limit = 10): OfficeBrief[] {
    const rows = this.db
      .prepare(
        `SELECT b.*, COALESCE(a.name, '已离职成员') AS agent_name FROM briefs b
         LEFT JOIN agents a ON a.id = b.agent_id
         WHERE b.role_id = ? ORDER BY b.created_at DESC LIMIT ?`,
      )
      .all(roleId, limit) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.briefFromRow(r));
  }

  /** 清空操作记录（事件时间线）：不传 agentIds 清全部，传了只清这些成员的 */
  clearEvents(agentIds?: string[]): number {
    if (!agentIds) {
      return Number(this.db.prepare("DELETE FROM events").run().changes);
    }
    const stmt = this.db.prepare("DELETE FROM events WHERE agent_id = ?");
    let count = 0;
    for (const id of agentIds) count += Number(stmt.run(id).changes);
    return count;
  }

  /** 清空某频道的全部消息（含投递状态；岗位档案里的消息索引一并清理） */
  clearChannelMessages(channel: string): number {
    const ids = (
      this.db.prepare("SELECT id FROM messages WHERE channel = ?").all(channel) as unknown as Array<{
        id: string;
      }>
    ).map((r) => r.id);
    if (ids.length === 0) return 0;
    const delDelivery = this.db.prepare("DELETE FROM deliveries WHERE message_id = ?");
    const delRoleMsg = this.db.prepare("DELETE FROM role_messages WHERE message_id = ?");
    for (const id of ids) {
      delDelivery.run(id);
      delRoleMsg.run(id);
    }
    this.db.prepare("DELETE FROM messages WHERE channel = ?").run(channel);
    return ids.length;
  }

  /** 累计今日 token 用量（托管执行结束时调用） */
  addTokens(agentId: string, tokens: number): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    this.db
      .prepare(
        `INSERT INTO token_usage(agent_id, day, tokens) VALUES (?, ?, ?)
         ON CONFLICT(agent_id, day) DO UPDATE SET tokens = tokens + excluded.tokens`,
      )
      .run(agentId, dayKey(), Math.round(tokens));
  }

  todayTokens(agentId: string): number {
    const row = this.db
      .prepare("SELECT tokens FROM token_usage WHERE agent_id = ? AND day = ?")
      .get(agentId, dayKey()) as { tokens: number } | undefined;
    return row?.tokens ?? 0;
  }

  /** 删除员工：清收件箱/会话/用量/对话历史；历史消息与简报保留（靠名字快照） */
  deleteAgent(agentId: string): boolean {
    const agent = this.getAgentById(agentId);
    if (!agent) return false;
    this.db.prepare("DELETE FROM deliveries WHERE to_agent_id = ?").run(agentId);
    this.db.prepare("DELETE FROM sessions WHERE agent_id = ?").run(agentId);
    this.db.prepare("DELETE FROM token_usage WHERE agent_id = ?").run(agentId);
    this.db.prepare("DELETE FROM history WHERE agent_id = ?").run(agentId);
    this.db.prepare("DELETE FROM group_members WHERE agent_id = ?").run(agentId);
    // 下级不能变成孤儿：挂回被删者的上级（或回到顶层）
    this.db
      .prepare("UPDATE agents SET parent_id = ? WHERE parent_id = ?")
      .run(agent.parentId ?? null, agentId);
    this.db.prepare("DELETE FROM agents WHERE id = ?").run(agentId);
    return true;
  }

  // ---------- 对话历史（终端样式的持久流水） ----------

  /** 追加一条对话历史；每个员工最多保留 2000 条，超出滚动清理 */
  appendHistory(agentId: string, kind: string, text: string): void {
    const clipped = text.length > 4000 ? `${text.slice(0, 4000)}…` : text;
    this.db
      .prepare("INSERT INTO history(agent_id, at, kind, text) VALUES (?, ?, ?, ?)")
      .run(agentId, now(), kind, clipped);
    this.db
      .prepare(
        `DELETE FROM history WHERE agent_id = ? AND rowid NOT IN (
           SELECT rowid FROM history WHERE agent_id = ? ORDER BY at DESC, rowid DESC LIMIT 2000
         )`,
      )
      .run(agentId, agentId);
  }

  listHistory(
    agentId: string,
    opts: { limit?: number; since?: number } = {},
  ): Array<{ at: number; kind: string; text: string }> {
    const limit = Math.min(opts.limit ?? 500, 2000);
    if (opts.since) {
      return this.db
        .prepare(
          `SELECT at, kind, text FROM history WHERE agent_id = ? AND at > ?
           ORDER BY at ASC, rowid ASC LIMIT ?`,
        )
        .all(agentId, opts.since, limit) as unknown as Array<{
        at: number;
        kind: string;
        text: string;
      }>;
    }
    const rows = this.db
      .prepare(
        `SELECT at, kind, text FROM history WHERE agent_id = ?
         ORDER BY at DESC, rowid DESC LIMIT ?`,
      )
      .all(agentId, limit) as unknown as Array<{ at: number; kind: string; text: string }>;
    return rows.reverse();
  }

  setAgentStatus(agentId: string, status: AgentStatus): void {
    this.db
      .prepare("UPDATE agents SET status = ?, last_seen_at = ? WHERE id = ?")
      .run(status, now(), agentId);
  }

  /** 只改状态、不刷新 last_seen_at（闲置清扫用，避免把"最后活跃"顶掉） */
  setAgentStatusQuiet(agentId: string, status: AgentStatus): void {
    this.db.prepare("UPDATE agents SET status = ? WHERE id = ?").run(status, agentId);
  }

  // ---------- 指挥层级（控制层） ----------

  /** 设置上级；parentId 为 null 表示回到顶层平级 */
  setAgentParent(agentId: string, parentId: string | null): void {
    this.db.prepare("UPDATE agents SET parent_id = ? WHERE id = ?").run(parentId, agentId);
  }

  setDriveMode(agentId: string, mode: DriveMode): void {
    this.db.prepare("UPDATE agents SET drive_mode = ? WHERE id = ?").run(mode, agentId);
  }

  /** 直属下级（不含已归档） */
  listChildren(parentId: string): AgentCard[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM agents WHERE parent_id = ? AND status != 'archived' ORDER BY created_at ASC",
      )
      .all(parentId) as unknown as AgentRow[];
    return rows.map(rowToAgent);
  }

  /** 上级链（由近到远，防环：最多 16 层） */
  ancestors(agentId: string): AgentCard[] {
    const chain: AgentCard[] = [];
    const seen = new Set<string>([agentId]);
    let current = this.getAgentById(agentId);
    while (current?.parentId && !seen.has(current.parentId) && chain.length < 16) {
      seen.add(current.parentId);
      const parent = this.getAgentById(current.parentId);
      if (!parent) break;
      chain.push(parent);
      current = parent;
    }
    return chain;
  }

  /** 变更成员类型（手工会话转托管用） */
  updateAgentKind(agentId: string, kind: AgentKind): void {
    this.db.prepare("UPDATE agents SET kind = ? WHERE id = ?").run(kind, agentId);
  }

  /** 变更工作目录（编队隔离：下级迁入自己的 worktree） */
  updateAgentWorkspace(agentId: string, workspace: string | null): void {
    this.db.prepare("UPDATE agents SET workspace = ? WHERE id = ?").run(workspace, agentId);
  }

  /** 改名（工号唯一）；冲突时返回 null */
  renameAgent(agentId: string, newName: string): AgentCard | null {
    const existing = this.getAgentByName(newName);
    if (existing && existing.id !== agentId) return null;
    this.db.prepare("UPDATE agents SET name = ? WHERE id = ?").run(newName, agentId);
    return this.getAgentById(agentId);
  }

  /** 记录 Agent 当前正在做的事（实时工作台展示） */
  setAgentActivity(agentId: string, activity: string | null): void {
    this.updateAgentMeta(agentId, {
      lastActivity: activity,
      lastActivityAt: activity ? now() : undefined,
    });
    this.db.prepare("UPDATE agents SET last_seen_at = ? WHERE id = ?").run(now(), agentId);
  }

  updateAgentMeta(agentId: string, patch: Record<string, unknown>): void {
    const agent = this.getAgentById(agentId);
    if (!agent) return;
    this.db
      .prepare("UPDATE agents SET meta = ? WHERE id = ?")
      .run(JSON.stringify({ ...agent.meta, ...patch }), agentId);
  }

  /** 查外部会话键当前绑定的 Agent（不存在返回 null） */
  sessionAgent(externalKey: string): AgentCard | null {
    const row = this.db
      .prepare("SELECT agent_id FROM sessions WHERE external_key = ?")
      .get(externalKey) as { agent_id: string } | undefined;
    return row ? this.getAgentById(row.agent_id) : null;
  }

  /** 把外部会话键绑定到指定 Agent（终端占位工位收养 notify/hook 会话用） */
  linkSession(externalKey: string, agentId: string): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO sessions(external_key, agent_id, created_at) VALUES (?, ?, ?)",
      )
      .run(externalKey, agentId, now());
  }

  /** 通过外部会话键（cursor:conv:x / codex:thread:x）找到或创建 Agent */
  upsertAgentBySession(
    externalKey: string,
    defaults: {
      name: string;
      kind: AgentKind;
      workspace?: string | null;
      meta?: Record<string, unknown>;
    },
  ): AgentCard {
    const row = this.db
      .prepare("SELECT agent_id FROM sessions WHERE external_key = ?")
      .get(externalKey) as { agent_id: string } | undefined;
    if (row) {
      const agent = this.getAgentById(row.agent_id);
      if (agent) {
        this.db
          .prepare("UPDATE agents SET last_seen_at = ?, status = ? WHERE id = ?")
          .run(now(), "online", agent.id);
        if (defaults.meta) this.updateAgentMeta(agent.id, defaults.meta);
        this.autoAssignAgentRole(agent.id);
        return this.getAgentById(agent.id)!;
      }
    }
    const agent = this.registerAgent(defaults);
    this.db
      .prepare(
        "INSERT OR REPLACE INTO sessions(external_key, agent_id, created_at) VALUES (?, ?, ?)",
      )
      .run(externalKey, agent.id, now());
    return agent;
  }

  // ---------- Messages / deliveries ----------

  createMessage(input: {
    fromAgentId: string | null;
    text: string;
    mentionAgentIds: string[];
    taskId?: string | null;
    channel?: string;
    images?: string[];
  }): string {
    const id = uuid();
    const fromName = input.fromAgentId
      ? (this.getAgentById(input.fromAgentId)?.name ?? null)
      : null;
    this.db
      .prepare(
        `INSERT INTO messages(id, from_agent_id, from_name, text, mentions, task_id, channel, images, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.fromAgentId,
        fromName,
        input.text,
        JSON.stringify(input.mentionAgentIds),
        input.taskId ?? null,
        input.channel ?? "hall",
        JSON.stringify(input.images ?? []),
        now(),
      );
    const stmt = this.db.prepare(
      "INSERT OR IGNORE INTO deliveries(message_id, to_agent_id, status) VALUES (?, ?, 'pending')",
    );
    for (const toId of input.mentionAgentIds) stmt.run(id, toId);
    return id;
  }

  listMessages(limit = 100): OfficeMessage[] {
    const rows = this.db
      .prepare(
        `SELECT m.id, m.from_agent_id, m.text, m.mentions, m.task_id, m.channel, m.images, m.created_at,
                COALESCE(a.name, m.from_name) AS from_name FROM messages m
         LEFT JOIN agents a ON a.id = m.from_agent_id
         ORDER BY m.created_at DESC LIMIT ?`,
      )
      .all(limit) as unknown as Array<{
      id: string;
      from_agent_id: string | null;
      from_name: string | null;
      text: string;
      mentions: string;
      task_id: string | null;
      channel: string;
      images: string;
      created_at: number;
    }>;
    const deliveryStmt = this.db.prepare(
      `SELECT d.status, a.name AS to_name FROM deliveries d
       JOIN agents a ON a.id = d.to_agent_id WHERE d.message_id = ?`,
    );
    return rows.reverse().map((row) => ({
      id: row.id,
      fromAgentId: row.from_agent_id,
      fromName: row.from_name ?? "系统",
      text: row.text,
      mentions: JSON.parse(row.mentions) as string[],
      taskId: row.task_id,
      channel: row.channel ?? "hall",
      images: JSON.parse(row.images ?? "[]") as string[],
      createdAt: row.created_at,
      deliveries: (deliveryStmt.all(row.id) as unknown as Array<{
        status: "pending" | "read";
        to_name: string;
      }>).map((d) => ({ toName: d.to_name, status: d.status })),
    }));
  }

  pendingMessagesFor(agentId: string): Array<{
    messageId: string;
    fromName: string;
    text: string;
    taskId: string | null;
    channel: string;
    images: string[];
    createdAt: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT m.id AS messageId, COALESCE(a.name, m.from_name, '系统') AS fromName,
                m.text, m.task_id AS taskId, m.channel AS channel, m.images AS images,
                m.created_at AS createdAt
         FROM deliveries d
         JOIN messages m ON m.id = d.message_id
         LEFT JOIN agents a ON a.id = m.from_agent_id
         WHERE d.to_agent_id = ? AND d.status = 'pending'
         ORDER BY m.created_at ASC`,
      )
      .all(agentId) as unknown as Array<{
      messageId: string;
      fromName: string;
      text: string;
      taskId: string | null;
      channel: string;
      images: string;
      createdAt: number;
    }>;
    return rows.map((r) => ({ ...r, images: JSON.parse(r.images ?? "[]") as string[] }));
  }

  markDeliveriesRead(agentId: string, messageIds?: string[]): number {
    if (messageIds && messageIds.length > 0) {
      const stmt = this.db.prepare(
        `UPDATE deliveries SET status = 'read', read_at = ?
         WHERE to_agent_id = ? AND message_id = ? AND status = 'pending'`,
      );
      let count = 0;
      for (const id of messageIds) count += Number(stmt.run(now(), agentId, id).changes);
      return count;
    }
    const result = this.db
      .prepare(
        `UPDATE deliveries SET status = 'read', read_at = ?
         WHERE to_agent_id = ? AND status = 'pending'`,
      )
      .run(now(), agentId);
    return Number(result.changes);
  }

  pendingCount(agentId: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM deliveries WHERE to_agent_id = ? AND status = 'pending'",
      )
      .get(agentId) as { cnt: number };
    return row.cnt;
  }

  // ---------- Tasks ----------

  /**
   * 任务状态机：合法迁移表。执行者最多推进到 review；done 只能从 review 由验收方确认。
   * 同状态视为幂等 no-op；其余非法迁移直接拒绝。
   */
  private static readonly TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
    open: ["claimed", "in_progress", "cancelled", "blocked"],
    claimed: ["in_progress", "review", "cancelled", "blocked"],
    in_progress: ["review", "cancelled", "blocked"],
    review: ["done", "in_progress", "cancelled", "blocked"],
    blocked: ["in_progress", "review", "cancelled"],
    done: [],
    cancelled: [],
  };

  static assertTaskTransition(current: TaskStatus, next: TaskStatus): void {
    if (current === next) return;
    if (!OfficeStore.TASK_TRANSITIONS[current]?.includes(next)) {
      throw new Error(
        `非法任务状态迁移：${current} → ${next}。执行者最多推进到 review，done 必须由验收方确认（任务中心「验收通过」）。`,
      );
    }
  }

  createTask(input: {
    title: string;
    description?: string | null;
    createdBy?: string | null;
    assigneeAgentId?: string | null;
    acceptanceCriteria?: string | null;
  }): OfficeTask {
    const id = uuid();
    const t = now();
    this.db
      .prepare(
        `INSERT INTO tasks(id, title, description, status, assignee_agent_id, created_by, acceptance_criteria, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.title,
        input.description ?? null,
        input.assigneeAgentId ? "claimed" : "open",
        input.assigneeAgentId ?? null,
        input.createdBy ?? null,
        input.acceptanceCriteria ?? null,
        t,
        t,
      );
    return this.getTask(id)!;
  }

  getTask(id: string): OfficeTask | null {
    const row = this.db
      .prepare(
        `SELECT t.*, a.name AS assignee_name FROM tasks t
         LEFT JOIN agents a ON a.id = t.assignee_agent_id WHERE t.id = ?`,
      )
      .get(id) as
      | {
          id: string;
          title: string;
          description: string | null;
          status: string;
          assignee_agent_id: string | null;
          assignee_name: string | null;
          created_by: string | null;
          acceptance_criteria: string | null;
          created_at: number;
          updated_at: number;
        }
      | undefined;
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      description: row.description,
      status: row.status as TaskStatus,
      assigneeAgentId: row.assignee_agent_id,
      assigneeName: row.assignee_name,
      createdBy: row.created_by,
      acceptanceCriteria: row.acceptance_criteria ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listTasks(): OfficeTask[] {
    const rows = this.db
      .prepare("SELECT id FROM tasks ORDER BY created_at DESC LIMIT 200")
      .all() as unknown as Array<{ id: string }>;
    return rows.map((r) => this.getTask(r.id)!).filter(Boolean);
  }

  listMessagesByTask(taskId: string): OfficeMessage[] {
    const rows = this.db
      .prepare(
        `SELECT m.id, m.from_agent_id, m.text, m.mentions, m.task_id, m.channel, m.images, m.created_at,
                COALESCE(a.name, m.from_name) AS from_name FROM messages m
         LEFT JOIN agents a ON a.id = m.from_agent_id
         WHERE m.task_id = ?
         ORDER BY m.created_at ASC`,
      )
      .all(taskId) as unknown as Array<{
      id: string;
      from_agent_id: string | null;
      from_name: string | null;
      text: string;
      mentions: string;
      task_id: string | null;
      channel: string;
      images: string;
      created_at: number;
    }>;
    const deliveryStmt = this.db.prepare(
      `SELECT d.status, a.name AS to_name FROM deliveries d
       JOIN agents a ON a.id = d.to_agent_id WHERE d.message_id = ?`,
    );
    return rows.map((row) => ({
      id: row.id,
      fromAgentId: row.from_agent_id,
      fromName: row.from_name ?? "系统",
      text: row.text,
      mentions: JSON.parse(row.mentions) as string[],
      taskId: row.task_id,
      channel: row.channel ?? "hall",
      images: JSON.parse(row.images ?? "[]") as string[],
      createdAt: row.created_at,
      deliveries: (
        deliveryStmt.all(row.id) as unknown as Array<{
          status: "pending" | "read";
          to_name: string;
        }>
      ).map((d) => ({ toName: d.to_name, status: d.status })),
    }));
  }

  listBriefsByTask(taskId: string): OfficeBrief[] {
    const rows = this.db
      .prepare(
        `SELECT b.*, COALESCE(a.name, '已离职成员') AS agent_name FROM briefs b
         LEFT JOIN agents a ON a.id = b.agent_id
         WHERE b.task_id = ?
         ORDER BY b.created_at ASC`,
      )
      .all(taskId) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.briefFromRow(r));
  }

  listHandoffsByTask(taskId: string): TaskHandoff[] {
    const rows = this.db
      .prepare(
        "SELECT id FROM task_handoffs WHERE task_id = ? ORDER BY created_at ASC",
      )
      .all(taskId) as unknown as Array<{ id: string }>;
    return rows.map((r) => this.getTaskHandoff(r.id)!).filter(Boolean);
  }

  /** 任务时间线：消息 + 简报 + 交接按时间升序 */
  getTaskTimeline(taskId: string): TaskTimeline | null {
    const task = this.getTask(taskId);
    if (!task) return null;
    const items: TaskTimelineItem[] = [
      ...this.listMessagesByTask(taskId).map(
        (message): TaskTimelineItem => ({ kind: "message", at: message.createdAt, message }),
      ),
      ...this.listBriefsByTask(taskId).map(
        (brief): TaskTimelineItem => ({ kind: "brief", at: brief.createdAt, brief }),
      ),
      ...this.listHandoffsByTask(taskId).map(
        (handoff): TaskTimelineItem => ({ kind: "handoff", at: handoff.createdAt, handoff }),
      ),
    ];
    items.sort((a, b) => a.at - b.at);
    return { task, items };
  }

  updateTask(
    id: string,
    patch: { status?: TaskStatus; assigneeAgentId?: string | null },
  ): OfficeTask | null {
    const task = this.getTask(id);
    if (!task) return null;
    if (patch.status) OfficeStore.assertTaskTransition(task.status, patch.status);
    this.db
      .prepare(
        "UPDATE tasks SET status = ?, assignee_agent_id = ?, updated_at = ? WHERE id = ?",
      )
      .run(
        patch.status ?? task.status,
        patch.assigneeAgentId === undefined ? task.assigneeAgentId : patch.assigneeAgentId,
        now(),
        id,
      );
    return this.getTask(id);
  }

  // ---------- Task handoffs ----------

  /** 原子保存交接并把任务负责人转给接班员工；幂等键相同不会重复创建。 */
  createTaskHandoff(input: {
    taskId?: string | null;
    fromAgentId: string;
    toAgentId: string;
    requestedAgentId?: string | null;
    roleId?: string | null;
    summary: string;
    artifacts?: string[];
    decisions?: string[];
    blockers?: string[];
    nextSteps?: string[];
    acceptanceCriteria?: string[];
    idempotencyKey: string;
  }): { handoff: TaskHandoff; created: boolean } {
    const existing = this.getTaskHandoffByIdempotencyKey(input.idempotencyKey);
    if (existing) return { handoff: existing, created: false };
    const fromAgent = this.getAgentById(input.fromAgentId);
    const toAgent = this.getAgentById(input.toAgentId);
    if (!fromAgent || !toAgent) throw new Error("交接员工或接班员工不存在");

    const id = uuid();
    const t = now();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO task_handoffs(
             id, task_id, from_agent_id, from_agent_name, to_agent_id, to_agent_name,
             requested_agent_id, role_id,
             status, summary, artifacts, decisions, blockers, next_steps,
             acceptance_criteria, idempotency_key, message_id, error, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
        )
        .run(
          id,
          input.taskId ?? null,
          input.fromAgentId,
          fromAgent.name,
          input.toAgentId,
          toAgent.name,
          input.requestedAgentId ?? null,
          input.roleId ?? null,
          input.summary.trim(),
          JSON.stringify(input.artifacts ?? []),
          JSON.stringify(input.decisions ?? []),
          JSON.stringify(input.blockers ?? []),
          JSON.stringify(input.nextSteps ?? []),
          JSON.stringify(input.acceptanceCriteria ?? []),
          input.idempotencyKey,
          t,
          t,
        );
      if (input.taskId) {
        this.db
          .prepare(
            `UPDATE tasks SET status = 'in_progress', assignee_agent_id = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(input.toAgentId, t, input.taskId);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return { handoff: this.getTaskHandoff(id)!, created: true };
  }

  getTaskHandoff(id: string): TaskHandoff | null {
    const row = this.db
      .prepare(
        `SELECT h.*, r.name AS role_name
         FROM task_handoffs h
         LEFT JOIN roles r ON r.id = h.role_id
         WHERE h.id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? handoffFromRow(row) : null;
  }

  getTaskHandoffByIdempotencyKey(key: string): TaskHandoff | null {
    const row = this.db
      .prepare("SELECT id FROM task_handoffs WHERE idempotency_key = ?")
      .get(key) as { id: string } | undefined;
    return row ? this.getTaskHandoff(row.id) : null;
  }

  getTaskHandoffByMessageId(messageId: string): TaskHandoff | null {
    const row = this.db
      .prepare("SELECT id FROM task_handoffs WHERE message_id = ?")
      .get(messageId) as { id: string } | undefined;
    return row ? this.getTaskHandoff(row.id) : null;
  }

  listTaskHandoffs(statuses?: TaskHandoffStatus[], limit = 100): TaskHandoff[] {
    const rows = statuses && statuses.length > 0
      ? (this.db
          .prepare(
            `SELECT id FROM task_handoffs
             WHERE status IN (${statuses.map(() => "?").join(", ")})
             ORDER BY created_at ASC LIMIT ?`,
          )
          .all(...statuses, limit) as unknown as Array<{ id: string }>)
      : (this.db
          .prepare("SELECT id FROM task_handoffs ORDER BY created_at DESC LIMIT ?")
          .all(limit) as unknown as Array<{ id: string }>);
    return rows.map((row) => this.getTaskHandoff(row.id)!).filter(Boolean);
  }

  updateTaskHandoff(
    id: string,
    patch: { status?: TaskHandoffStatus; messageId?: string | null; error?: string | null },
  ): TaskHandoff | null {
    const existing = this.getTaskHandoff(id);
    if (!existing) return null;
    this.db
      .prepare(
        `UPDATE task_handoffs SET status = ?, message_id = ?, error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.status ?? existing.status,
        patch.messageId === undefined ? existing.messageId : patch.messageId,
        patch.error === undefined ? existing.error : patch.error,
        now(),
        id,
      );
    return this.getTaskHandoff(id);
  }

  /** 进程可能在消息落库后、交接关联回写前退出；用稳定标记找回消息。 */
  findTaskHandoffMessage(handoffId: string): string | null {
    const row = this.db
      .prepare("SELECT id FROM messages WHERE instr(text, ?) > 0 ORDER BY created_at ASC LIMIT 1")
      .get(`[交接ID:${handoffId}]`) as { id: string } | undefined;
    return row?.id ?? null;
  }

  // ---------- Briefs ----------

  /** 幂等写入简报；idempotencyKey 冲突时返回 null（表示已存在） */
  insertBrief(input: {
    agentId: string;
    kind: "manual" | "auto";
    source: string;
    brief: BriefInput;
    idempotencyKey?: string;
  }): OfficeBrief | null {
    const id = uuid();
    // 简报打上发布者当时的职位标，接任者可按职位追溯历任工作
    const roleId =
      ((this.getAgentById(input.agentId)?.meta as { roleId?: string })?.roleId as string) ?? null;
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO briefs(
           id, agent_id, task_id, kind, source, idempotency_key,
           title, result, progress, decisions, artifacts, blockers, next_steps, role_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.agentId,
        input.brief.task_id ?? null,
        input.kind,
        input.source,
        input.idempotencyKey ?? id,
        input.brief.title,
        input.brief.result,
        input.brief.progress ?? null,
        input.brief.decisions ?? null,
        input.brief.artifacts ?? null,
        input.brief.blockers ?? null,
        input.brief.next_steps ?? null,
        roleId,
        now(),
      );
    if (Number(result.changes) === 0) return null;
    return this.getBrief(id);
  }

  getBrief(id: string): OfficeBrief | null {
    const row = this.db
      .prepare(
        `SELECT b.*, COALESCE(a.name, '已离职成员') AS agent_name FROM briefs b
         LEFT JOIN agents a ON a.id = b.agent_id WHERE b.id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.briefFromRow(row) : null;
  }

  listBriefs(limit = 50): OfficeBrief[] {
    const rows = this.db
      .prepare(
        `SELECT b.*, COALESCE(a.name, '已离职成员') AS agent_name FROM briefs b
         LEFT JOIN agents a ON a.id = b.agent_id
         ORDER BY b.created_at DESC LIMIT ?`,
      )
      .all(limit) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.briefFromRow(r));
  }

  listBriefsByAgent(agentId: string, limit = 5): OfficeBrief[] {
    const rows = this.db
      .prepare(
        `SELECT b.*, COALESCE(a.name, '已离职成员') AS agent_name FROM briefs b
         LEFT JOIN agents a ON a.id = b.agent_id
         WHERE b.agent_id = ? ORDER BY b.created_at DESC LIMIT ?`,
      )
      .all(agentId, limit) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => this.briefFromRow(r));
  }

  private briefFromRow(row: Record<string, unknown>): OfficeBrief {
    return {
      id: row.id as string,
      agentId: row.agent_id as string,
      agentName: row.agent_name as string,
      taskId: (row.task_id as string) ?? null,
      kind: row.kind as "manual" | "auto",
      source: row.source as string,
      title: row.title as string,
      result: row.result as string,
      progress: (row.progress as string) ?? null,
      decisions: (row.decisions as string) ?? null,
      artifacts: (row.artifacts as string) ?? null,
      blockers: (row.blockers as string) ?? null,
      nextSteps: (row.next_steps as string) ?? null,
      createdAt: row.created_at as number,
    };
  }

  // ---------- Events ----------

  insertEvent(input: {
    type: string;
    agentId?: string | null;
    text?: string | null;
    payload?: unknown;
  }): OfficeEvent {
    const id = uuid();
    this.db
      .prepare(
        "INSERT INTO events(id, type, agent_id, text, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        input.type,
        input.agentId ?? null,
        input.text ?? null,
        input.payload === undefined ? null : JSON.stringify(input.payload),
        now(),
      );
    const agent = input.agentId ? this.getAgentById(input.agentId) : null;
    return {
      id,
      type: input.type,
      agentId: input.agentId ?? null,
      agentName: agent?.name ?? null,
      text: input.text ?? null,
      createdAt: now(),
    };
  }

  listEvents(limit = 100): OfficeEvent[] {
    const rows = this.db
      .prepare(
        `SELECT e.id, e.type, e.agent_id, e.text, e.created_at, a.name AS agent_name
         FROM events e LEFT JOIN agents a ON a.id = e.agent_id
         ORDER BY e.created_at DESC LIMIT ?`,
      )
      .all(limit) as unknown as Array<{
      id: string;
      type: string;
      agent_id: string | null;
      text: string | null;
      created_at: number;
      agent_name: string | null;
    }>;
    return rows.reverse().map((r) => ({
      id: r.id,
      type: r.type,
      agentId: r.agent_id,
      agentName: r.agent_name,
      text: r.text,
      createdAt: r.created_at,
    }));
  }

  // ---------- 公共知识库 ----------

  createKbDoc(input: {
    category: string;
    title: string;
    content: string;
    tags?: string[];
    author?: string | null;
    roleId?: string | null;
    sourceType?: KbSourceType;
    origin?: string | null;
    status?: KbStatus;
  }): KbDoc {
    const id = uuid();
    this.db
      .prepare(
        `INSERT INTO kb_docs(id, role_id, category, title, content, tags, author, source_type, origin, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.roleId ?? null,
        input.category.trim(),
        input.title.trim(),
        input.content,
        JSON.stringify(input.tags ?? []),
        input.author ?? null,
        input.sourceType ?? "manual",
        input.origin ?? null,
        input.status ?? "active",
        now(),
        now(),
      );
    return this.getKbDoc(id)!;
  }

  updateKbDoc(
    id: string,
    patch: { category?: string; title?: string; content?: string; tags?: string[] },
  ): KbDoc | null {
    const existing = this.getKbDoc(id);
    if (!existing) return null;
    this.db
      .prepare(
        `UPDATE kb_docs SET category = ?, title = ?, content = ?, tags = ?, updated_at = ? WHERE id = ?`,
      )
      .run(
        patch.category?.trim() || existing.category,
        patch.title?.trim() || existing.title,
        patch.content ?? existing.content,
        JSON.stringify(patch.tags ?? existing.tags),
        now(),
        id,
      );
    return this.getKbDoc(id);
  }

  deleteKbDoc(id: string): boolean {
    if (!this.getKbDoc(id)) return false;
    this.db.prepare("DELETE FROM kb_docs WHERE id = ?").run(id);
    return true;
  }

  getKbDoc(id: string): KbDoc | null {
    const row = this.db.prepare("SELECT * FROM kb_docs WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? kbFromRow(row) : null;
  }

  /** 目录索引：分类 → 文档标题清单（只含生效文档，供快速索引与 MCP 检索） */
  kbCatalog(): Array<{
    category: string;
    docs: Array<{
      id: string;
      roleId: string | null;
      title: string;
      tags: string[];
      sourceType: KbSourceType;
      origin: string | null;
      status: KbStatus;
      updatedAt: number;
    }>;
  }> {
    const rows = this.db
      .prepare(
        `SELECT id, role_id, category, title, tags, source_type, origin, status, updated_at FROM kb_docs
         WHERE status = 'active'
         ORDER BY category ASC, updated_at DESC`,
      )
      .all() as unknown as Array<Record<string, unknown>>;
    const byCategory = new Map<
      string,
      Array<{
        id: string;
        roleId: string | null;
        title: string;
        tags: string[];
        sourceType: KbSourceType;
        origin: string | null;
        status: KbStatus;
        updatedAt: number;
      }>
    >();
    for (const row of rows) {
      const category = row.category as string;
      const list = byCategory.get(category) ?? [];
      list.push({
        id: row.id as string,
        roleId: (row.role_id as string) ?? null,
        title: row.title as string,
        tags: JSON.parse((row.tags as string) ?? "[]"),
        sourceType: ((row.source_type as string) ?? "manual") as KbSourceType,
        origin: (row.origin as string) ?? null,
        status: ((row.status as string) ?? "active") as KbStatus,
        updatedAt: row.updated_at as number,
      });
      byCategory.set(category, list);
    }
    return [...byCategory.entries()].map(([category, docs]) => ({ category, docs }));
  }

  /** 关键词检索：标题/正文/标签/分类 LIKE 匹配（只出生效文档） */
  searchKbDocs(query: string, limit = 20): KbDoc[] {
    const like = `%${query.trim()}%`;
    const rows = this.db
      .prepare(
        `SELECT * FROM kb_docs
         WHERE status = 'active' AND (title LIKE ? OR content LIKE ? OR tags LIKE ? OR category LIKE ?)
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(like, like, like, like, limit) as unknown as Array<Record<string, unknown>>;
    return rows.map(kbFromRow);
  }

  listKbDocs(category?: string, limit = 100, status?: KbStatus): KbDoc[] {
    const rows = category
      ? (this.db
          .prepare(
            `SELECT * FROM kb_docs WHERE category = ? AND status = ?
             ORDER BY updated_at DESC LIMIT ?`,
          )
          .all(category, status ?? "active", limit) as unknown as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            `SELECT * FROM kb_docs WHERE status = ? ORDER BY updated_at DESC LIMIT ?`,
          )
          .all(status ?? "active", limit) as unknown as Array<Record<string, unknown>>);
    return rows.map(kbFromRow);
  }

  /** 某职位成员共同沉淀的知识（新→老；只出生效文档）。 */
  listRoleKbDocs(roleId: string, limit = 20): KbDoc[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM kb_docs WHERE role_id = ? AND status = 'active'
         ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(roleId, limit) as unknown as Array<Record<string, unknown>>;
    return rows.map(kbFromRow);
  }

  /** 按状态列出全部文档（含待审 / 退役；知识库后台管理用） */
  listKbDocsByStatus(status: KbStatus, limit = 200): KbDoc[] {
    const rows = this.db
      .prepare("SELECT * FROM kb_docs WHERE status = ? ORDER BY updated_at DESC LIMIT ?")
      .all(status, limit) as unknown as Array<Record<string, unknown>>;
    return rows.map(kbFromRow);
  }

  /** 切换知识文档生命周期（pending → active / retired，active ↔ retired 等） */
  setKbDocStatus(id: string, status: KbStatus): KbDoc | null {
    const existing = this.getKbDoc(id);
    if (!existing) return null;
    this.db
      .prepare("UPDATE kb_docs SET status = ?, updated_at = ? WHERE id = ?")
      .run(status, now(), id);
    return this.getKbDoc(id);
  }

  // ---------- 模型网关流水 ----------

  insertLlmCall(input: Omit<LlmCall, "id" | "at" | "agentName"> & { at?: number }): string {
    const id = uuid();
    this.db
      .prepare(
        `INSERT INTO llm_calls(id, at, agent_id, channel, provider, model, label, batch, status,
         input_tokens, output_tokens, cache_hit_tokens, cost_usd, ms, error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.at ?? now(),
        input.agentId,
        input.channel,
        input.provider,
        input.model,
        input.label,
        input.batch,
        input.status,
        input.inputTokens,
        input.outputTokens,
        input.cacheHitTokens,
        input.costUsd,
        input.ms,
        input.error,
      );
    if (input.agentId && input.inputTokens + input.outputTokens > 0) {
      this.addTokens(input.agentId, input.inputTokens + input.outputTokens);
    }
    return id;
  }

  listLlmCalls(limit = 50): LlmCall[] {
    const rows = this.db
      .prepare(
        `SELECT c.*, a.name AS agent_name FROM llm_calls c LEFT JOIN agents a ON a.id = c.agent_id
         ORDER BY c.at DESC LIMIT ?`,
      )
      .all(limit) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: r.id as string,
      at: r.at as number,
      agentId: (r.agent_id as string) ?? null,
      agentName: (r.agent_name as string) ?? null,
      channel: r.channel as LlmCall["channel"],
      provider: r.provider as string,
      model: r.model as string,
      label: (r.label as string) ?? null,
      batch: (r.batch as string) ?? null,
      status: r.status as LlmCall["status"],
      inputTokens: r.input_tokens as number,
      outputTokens: r.output_tokens as number,
      cacheHitTokens: r.cache_hit_tokens as number,
      costUsd: r.cost_usd as number,
      ms: r.ms as number,
      error: (r.error as string) ?? null,
    }));
  }

  /** 汇总：since 之后（缺省全部）的调用数 / token / 费用 */
  llmTotals(since = 0): { calls: number; inputTokens: number; outputTokens: number; costUsd: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS calls, COALESCE(SUM(input_tokens),0) AS i,
         COALESCE(SUM(output_tokens),0) AS o, COALESCE(SUM(cost_usd),0) AS c
         FROM llm_calls WHERE at >= ?`,
      )
      .get(since) as { calls: number; i: number; o: number; c: number };
    return { calls: row.calls, inputTokens: row.i, outputTokens: row.o, costUsd: row.c };
  }

  llmByAgent(limit = 10): Array<{
    agentId: string | null;
    agentName: string | null;
    calls: number;
    costUsd: number;
  }> {
    const rows = this.db
      .prepare(
        `SELECT c.agent_id AS agentId, a.name AS agentName, COUNT(*) AS calls,
         COALESCE(SUM(c.cost_usd),0) AS costUsd
         FROM llm_calls c LEFT JOIN agents a ON a.id = c.agent_id
         GROUP BY c.agent_id ORDER BY costUsd DESC LIMIT ?`,
      )
      .all(limit) as unknown as Array<{
      agentId: string | null;
      agentName: string | null;
      calls: number;
      costUsd: number;
    }>;
    return rows;
  }
}

function kbFromRow(row: Record<string, unknown>): KbDoc {
  return {
    id: row.id as string,
    roleId: (row.role_id as string) ?? null,
    category: row.category as string,
    title: row.title as string,
    content: row.content as string,
    tags: JSON.parse((row.tags as string) ?? "[]"),
    author: (row.author as string) ?? null,
    sourceType: ((row.source_type as string) ?? "manual") as KbSourceType,
    origin: (row.origin as string) ?? null,
    status: ((row.status as string) ?? "active") as KbStatus,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  };
}

function handoffFromRow(row: Record<string, unknown>): TaskHandoff {
  return {
    id: row.id as string,
    taskId: (row.task_id as string) ?? null,
    fromAgentId: row.from_agent_id as string,
    fromAgentName: row.from_agent_name as string,
    toAgentId: row.to_agent_id as string,
    toAgentName: row.to_agent_name as string,
    requestedAgentId: (row.requested_agent_id as string) ?? null,
    roleId: (row.role_id as string) ?? null,
    roleName: (row.role_name as string) ?? null,
    status: row.status as TaskHandoffStatus,
    summary: row.summary as string,
    artifacts: JSON.parse((row.artifacts as string) ?? "[]"),
    decisions: JSON.parse((row.decisions as string) ?? "[]"),
    blockers: JSON.parse((row.blockers as string) ?? "[]"),
    nextSteps: JSON.parse((row.next_steps as string) ?? "[]"),
    acceptanceCriteria: JSON.parse((row.acceptance_criteria as string) ?? "[]"),
    idempotencyKey: row.idempotency_key as string,
    messageId: (row.message_id as string) ?? null,
    error: (row.error as string) ?? null,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  };
}
