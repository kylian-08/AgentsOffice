import type { DatabaseSync } from "node:sqlite";
import { now } from "../util.js";

interface Migration {
  version: number;
  name: string;
  /** 该迁移是否已对当前库生效——老库可能已手工具备该结构，只打标不再重复执行 */
  detect: (db: DatabaseSync) => boolean;
  up: (db: DatabaseSync) => void;
}

/** 演进列是否已存在（PRAGMA table_info） */
function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return cols.some((c) => c.name === column);
}

function hasIndex(db: DatabaseSync, index: string): boolean {
  const row = db
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'index' AND name = ?")
    .get(index) as { found: number } | undefined;
  return Boolean(row);
}

function hasTable(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { found: number } | undefined;
  return Boolean(row);
}

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "messages.from_name 消息发送者名字快照",
    detect: (db) => hasColumn(db, "messages", "from_name"),
    up: (db) => {
      db.exec("ALTER TABLE messages ADD COLUMN from_name TEXT");
    },
  },
  {
    version: 2,
    name: "messages.channel 消息频道",
    detect: (db) => hasColumn(db, "messages", "channel"),
    up: (db) => {
      db.exec("ALTER TABLE messages ADD COLUMN channel TEXT NOT NULL DEFAULT 'hall'");
    },
  },
  {
    version: 3,
    name: "messages.images 消息附图",
    detect: (db) => hasColumn(db, "messages", "images"),
    up: (db) => {
      db.exec("ALTER TABLE messages ADD COLUMN images TEXT NOT NULL DEFAULT '[]'");
    },
  },
  {
    version: 4,
    name: "agents.group_id 单组 → group_members 多对多",
    detect: (db) => {
      if (!hasColumn(db, "agents", "group_id")) return true;
      const row = db
        .prepare("SELECT COUNT(*) AS cnt FROM agents WHERE group_id IS NOT NULL")
        .get() as { cnt: number };
      return row.cnt === 0;
    },
    up: (db) => {
      db.exec(
        `INSERT OR IGNORE INTO group_members(group_id, agent_id)
         SELECT group_id, id FROM agents WHERE group_id IS NOT NULL`,
      );
      db.exec("UPDATE agents SET group_id = NULL WHERE group_id IS NOT NULL");
    },
  },
  {
    version: 5,
    name: "briefs.role_id 简报职位标",
    detect: (db) => hasColumn(db, "briefs", "role_id"),
    up: (db) => {
      db.exec("ALTER TABLE briefs ADD COLUMN role_id TEXT");
    },
  },
  {
    version: 6,
    name: "kb_docs.role_id 职位共享知识",
    detect: (db) => hasColumn(db, "kb_docs", "role_id") && hasIndex(db, "idx_kb_role"),
    up: (db) => {
      if (!hasColumn(db, "kb_docs", "role_id")) {
        db.exec("ALTER TABLE kb_docs ADD COLUMN role_id TEXT");
      }
      db.exec("CREATE INDEX IF NOT EXISTS idx_kb_role ON kb_docs(role_id, updated_at DESC)");
    },
  },
  {
    version: 7,
    name: "task_handoffs 自动唤醒交接",
    detect: (db) =>
      hasTable(db, "task_handoffs") &&
      hasIndex(db, "idx_task_handoffs_status") &&
      hasIndex(db, "idx_task_handoffs_task"),
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS task_handoffs(
        id TEXT PRIMARY KEY,
        task_id TEXT,
        from_agent_id TEXT NOT NULL,
        from_agent_name TEXT NOT NULL,
        to_agent_id TEXT NOT NULL,
        to_agent_name TEXT NOT NULL,
        requested_agent_id TEXT,
        role_id TEXT,
        status TEXT NOT NULL DEFAULT 'queued',
        summary TEXT NOT NULL,
        artifacts TEXT NOT NULL DEFAULT '[]',
        decisions TEXT NOT NULL DEFAULT '[]',
        blockers TEXT NOT NULL DEFAULT '[]',
        next_steps TEXT NOT NULL DEFAULT '[]',
        acceptance_criteria TEXT NOT NULL DEFAULT '[]',
        idempotency_key TEXT NOT NULL UNIQUE,
        message_id TEXT,
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );`);
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_task_handoffs_status ON task_handoffs(status, updated_at)",
      );
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_task_handoffs_task ON task_handoffs(task_id, created_at DESC)",
      );
    },
  },
  {
    version: 8,
    name: "messages/briefs.task_id 任务时间线索引",
    detect: (db) => hasIndex(db, "idx_messages_task") && hasIndex(db, "idx_briefs_task"),
    up: (db) => {
      db.exec("CREATE INDEX IF NOT EXISTS idx_messages_task ON messages(task_id, created_at)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_briefs_task ON briefs(task_id, created_at)");
    },
  },
  {
    version: 9,
    name: "roles.group_id 职位隶属部门",
    detect: (db) => {
      if (!hasColumn(db, "roles", "group_id")) return false;
      const nulls = db
        .prepare("SELECT COUNT(*) AS cnt FROM roles WHERE group_id IS NULL OR group_id = ''")
        .get() as { cnt: number };
      const dept = db
        .prepare("SELECT 1 AS found FROM groups WHERE name = ? COLLATE NOCASE")
        .get("综合部") as { found: number } | undefined;
      return nulls.cnt === 0 && Boolean(dept);
    },
    up: (db) => {
      if (!hasColumn(db, "roles", "group_id")) {
        db.exec("ALTER TABLE roles ADD COLUMN group_id TEXT");
      }
      // 确保默认部门「综合部」存在，并把无部门职位归入
      let dept = db
        .prepare("SELECT id FROM groups WHERE name = ? COLLATE NOCASE")
        .get("综合部") as { id: string } | undefined;
      if (!dept) {
        const id = `dept-default-${now()}`;
        db.prepare("INSERT INTO groups(id, name, created_at) VALUES (?, ?, ?)").run(
          id,
          "综合部",
          now(),
        );
        dept = { id };
      }
      db.prepare("UPDATE roles SET group_id = ? WHERE group_id IS NULL OR group_id = ''").run(
        dept.id,
      );
    },
  },
  {
    version: 10,
    name: "kb_docs.source_type/origin 文档收录来源",
    detect: (db) =>
      hasColumn(db, "kb_docs", "source_type") && hasColumn(db, "kb_docs", "origin"),
    up: (db) => {
      if (!hasColumn(db, "kb_docs", "source_type")) {
        db.exec("ALTER TABLE kb_docs ADD COLUMN source_type TEXT NOT NULL DEFAULT 'manual'");
      }
      if (!hasColumn(db, "kb_docs", "origin")) {
        db.exec("ALTER TABLE kb_docs ADD COLUMN origin TEXT");
      }
    },
  },
  {
    version: 11,
    name: "tasks.acceptance_criteria 任务验收标准",
    detect: (db) => hasColumn(db, "tasks", "acceptance_criteria"),
    up: (db) => {
      db.exec("ALTER TABLE tasks ADD COLUMN acceptance_criteria TEXT");
    },
  },
  {
    version: 12,
    name: "kb_docs.status 知识生命周期（待审/生效/退役）",
    detect: (db) => hasColumn(db, "kb_docs", "status"),
    up: (db) => {
      db.exec("ALTER TABLE kb_docs ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
    },
  },
  {
    version: 13,
    name: "agents.parent_id/drive_mode 指挥层级与驱动模式",
    detect: (db) =>
      hasColumn(db, "agents", "parent_id") &&
      hasColumn(db, "agents", "drive_mode") &&
      hasIndex(db, "idx_agents_parent"),
    up: (db) => {
      if (!hasColumn(db, "agents", "parent_id")) {
        db.exec("ALTER TABLE agents ADD COLUMN parent_id TEXT");
      }
      if (!hasColumn(db, "agents", "drive_mode")) {
        db.exec("ALTER TABLE agents ADD COLUMN drive_mode TEXT NOT NULL DEFAULT 'auto'");
      }
      db.exec("CREATE INDEX IF NOT EXISTS idx_agents_parent ON agents(parent_id)");
    },
  },
  {
    version: 14,
    name: "llm_calls 模型网关调用流水",
    detect: (db) => hasTable(db, "llm_calls") && hasIndex(db, "idx_llm_calls_at"),
    up: (db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS llm_calls(
        id TEXT PRIMARY KEY,
        at INTEGER NOT NULL,
        agent_id TEXT,
        channel TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        label TEXT,
        batch TEXT,
        status TEXT NOT NULL,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_hit_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        ms INTEGER NOT NULL DEFAULT 0,
        error TEXT
      );`);
      db.exec("CREATE INDEX IF NOT EXISTS idx_llm_calls_at ON llm_calls(at DESC)");
      db.exec("CREATE INDEX IF NOT EXISTS idx_llm_calls_agent ON llm_calls(agent_id, at DESC)");
    },
  },
];

function recordApplied(db: DatabaseSync, migration: Migration): void {
  db.prepare("INSERT INTO schema_migrations(version, name, applied_at) VALUES (?, ?, ?)").run(
    migration.version,
    migration.name,
    now(),
  );
}

/**
 * 版本化数据库迁移：把老库"捕获 ALTER 异常判断列存在"的隐式迁移
 * 换成显式的版本表——缺哪个迁移跑哪个，老库已具备的结构只打标不重复执行。
 * 每个迁移在事务内执行，失败即回滚并抛错（错误信息带版本与名称，可诊断）。
 * 依赖基础表已存在（store 构造函数先 exec SCHEMA 再调用本函数）。
 * 返回本次实际应用（含打标）的迁移数；重复调用对已应用版本是空操作。
 */
export function applyMigrations(db: DatabaseSync, migrations: Migration[] = MIGRATIONS): number {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations(
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at INTEGER NOT NULL
  );`);
  const applied = new Set(
    (db.prepare("SELECT version FROM schema_migrations").all() as Array<{ version: number }>).map(
      (r) => r.version,
    ),
  );
  let count = 0;
  for (const migration of migrations) {
    if (applied.has(migration.version)) continue;
    // 老库已具备该结构：只打标，避免重复 ALTER 报错
    if (migration.detect(db)) {
      recordApplied(db, migration);
      count += 1;
      continue;
    }
    db.exec("BEGIN");
    try {
      migration.up(db);
      recordApplied(db, migration);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw new Error(
        `数据库迁移 v${migration.version}（${migration.name}）失败：${(error as Error).message}`,
      );
    }
    count += 1;
  }
  return count;
}
