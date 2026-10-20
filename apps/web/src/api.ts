import type {
  AgentCard,
  CommanderRuntime,
  DriveMode,
  GatewayStats,
  KbDoc,
  IntegrationClient,
  LogEntry,
  OfficeBrief,
  OfficeEvent,
  OfficeGroup,
  OfficeHealth,
  OfficeMessage,
  OfficeRole,
  OfficeTask,
  RoleDossier,
} from "@agent-office/protocol";

export interface OfficeState {
  agents: AgentCard[];
  groups: OfficeGroup[];
  roles: OfficeRole[];
  messages: OfficeMessage[];
  tasks: OfficeTask[];
  briefs: OfficeBrief[];
  events: OfficeEvent[];
}

export interface TermLine {
  at: number;
  kind: "cmd" | "out" | "info" | "error" | "final";
  text: string;
}

export interface TerminalPane {
  id: string;
  name: string;
  kind: string;
  status: string;
  lastSeenAt?: number | null;
  lines: TermLine[];
}

export interface ShellTermInfo {
  id: string;
  title: string;
  shell: string;
  cwd: string;
  cols: number;
  rows: number;
  createdAt: number;
  alive: boolean;
  exitCode: number | null;
}

export type Health = Omit<OfficeHealth, "integrations"> & {
  integrations?: OfficeHealth["integrations"];
};

async function json<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error((body as any).error ?? `HTTP ${res.status}`);
  }
  return res.json() as Promise<T>;
}

export const api = {
  state: () => fetch("/api/state").then((r) => json<OfficeState>(r)),
  health: () => fetch("/api/health").then((r) => json<Health>(r)),
  repairIntegration: (client: IntegrationClient) =>
    fetch("/api/integrations/repair", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client }),
    }).then((r) => json<Health>(r)),
  sendMessage: (text: string, channel?: string, images?: string[]) =>
    fetch("/api/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, channel, images }),
    }).then((r) =>
      json<{
        routed: Array<{ name: string; mode: string }>;
        unmatched: boolean;
      }>(r),
    ),
  /** 上传图片（base64），返回 /files/xxx 的 URL */
  uploadImage: async (file: File) => {
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result as string;
        resolve(result.slice(result.indexOf(",") + 1));
      };
      reader.onerror = () => reject(new Error("读取图片失败"));
      reader.readAsDataURL(file);
    });
    return fetch("/api/uploads", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mime: file.type, data }),
    }).then((r) => json<{ ok: boolean; url: string }>(r));
  },
  createGroup: (name: string) =>
    fetch("/api/groups", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    }).then((r) => json<OfficeGroup>(r)),
  deleteGroup: (id: string) =>
    fetch(`/api/groups/${id}`, { method: "DELETE" }).then((r) => json<{ ok: boolean }>(r)),
  createRole: (name: string, description?: string, groupId?: string) =>
    fetch("/api/roles", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, description, groupId }),
    }).then((r) => json<OfficeRole>(r)),
  setRoleDepartment: (id: string, groupId: string) =>
    fetch(`/api/roles/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ groupId }),
    }).then((r) => json<{ ok: boolean; role: OfficeRole }>(r)),
  deleteRole: (id: string) =>
    fetch(`/api/roles/${id}`, { method: "DELETE" }).then((r) => json<{ ok: boolean }>(r)),
  roleDossier: (id: string) =>
    fetch(`/api/roles/${id}/dossier`).then((r) => json<RoleDossier>(r)),
  roleNoteCreate: (roleId: string, input: { title: string; content: string }) =>
    fetch(`/api/roles/${roleId}/notes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    }).then((r) => json<{ ok: boolean; noteId: string }>(r)),
  roleNoteDelete: (roleId: string, noteId: string) =>
    fetch(`/api/roles/${roleId}/notes/${noteId}`, { method: "DELETE" }).then((r) =>
      json<{ ok: boolean }>(r),
    ),
  clearChannel: (channel: string, includeEvents = false) =>
    fetch(`/api/channels/${channel}/messages${includeEvents ? "?events=1" : ""}`, {
      method: "DELETE",
    }).then((r) => json<{ ok: boolean; cleared: number; clearedEvents?: number }>(r)),
  createTask: (
    title: string,
    description: string,
    assignee: string | null,
    acceptanceCriteria?: string,
  ) =>
    fetch("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title, description, assignee, acceptance_criteria: acceptanceCriteria }),
    }).then((r) => json<OfficeTask>(r)),
  updateTask: (
    id: string,
    patch: { status?: string; assignee?: string | null; acceptance_criteria?: string },
  ) =>
    fetch(`/api/tasks/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }).then((r) => json<OfficeTask>(r)),
  /** 任务验收：accept（通过）/ reject（打回，附意见） */
  reviewTask: (id: string, action: "accept" | "reject", note?: string) =>
    fetch(`/api/tasks/${id}/review`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, note }),
    }).then((r) => json<OfficeTask>(r)),
  /** 一键归档全部超期离线员工 */
  archiveAllStale: (idleMs?: number) =>
    fetch("/api/agents/archive-all", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ idle_ms: idleMs }),
    }).then((r) => json<{ ok: boolean; archived: number }>(r)),
  taskTimeline: (id: string) =>
    fetch(`/api/tasks/${id}/timeline`).then((r) =>
      json<{
        task: OfficeTask;
        items: Array<
          | { kind: "message"; at: number; message: OfficeMessage }
          | { kind: "brief"; at: number; brief: OfficeBrief }
          | {
              kind: "handoff";
              at: number;
              handoff: {
                id: string;
                fromAgentName: string;
                toAgentName: string;
                summary: string;
                status: string;
                createdAt: number;
              };
            }
        >;
      }>(r),
    ),
  createManagedAgent: (input: {
    name: string;
    kind: "codex" | "cursor" | "claude" | "kimi" | "qoder" | "kilo" | "deepseek" | "deepseek-code" | "dsh";
    workspace: string;
    sandbox: "read-only" | "workspace-write";
    model?: string;
  }) =>
    fetch("/api/agents/managed", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    }).then((r) => json<AgentCard>(r)),
  updateAgent: (
    id: string,
    patch: {
      name?: string;
      model?: string;
      title?: string;
      groupIds?: string[];
      roleId?: string | null;
      spriteUrl?: string;
    },
  ) =>
    fetch(`/api/agents/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }).then((r) => json<AgentCard>(r)),
  deleteAgent: (id: string) =>
    fetch(`/api/agents/${id}`, { method: "DELETE" }).then((r) => json<{ ok: boolean }>(r)),
  stopAgent: (id: string) =>
    fetch(`/api/agents/${id}/stop`, { method: "POST" }).then((r) => json<{ ok: boolean }>(r)),
  promoteAgent: (id: string) =>
    fetch(`/api/agents/${id}/promote`, { method: "POST" }).then((r) => json<{ ok: boolean }>(r)),
  terminalInput: (id: string, text: string, images?: string[]) =>
    fetch(`/api/agents/${id}/input`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, images }),
    }).then((r) => json<{ ok: boolean }>(r)),
  generateAvatar: (id: string, style?: string) =>
    fetch(`/api/agents/${id}/avatar`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ style }),
    }).then((r) => json<{ ok: boolean; source: "codex" | "identicon" }>(r)),
  terminals: () =>
    fetch("/api/terminals").then((r) => json<{ agents: TerminalPane[] }>(r)),
  history: (id: string, opts: { limit?: number; since?: number } = {}) => {
    const params = new URLSearchParams();
    if (opts.limit) params.set("limit", String(opts.limit));
    if (opts.since) params.set("since", String(opts.since));
    return fetch(`/api/agents/${id}/history?${params}`).then((r) =>
      json<{
        agent: { id: string; name: string; kind: string; status: string };
        lines: Array<{ at: number; kind: string; text: string }>;
      }>(r),
    );
  },
  dispatch: (input: { title: string; description?: string; agents?: string[] }) =>
    fetch("/api/dispatch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    }).then((r) =>
      json<{ assignedTo: string[]; reason: string; task: OfficeTask }>(r),
    ),
  logs: (opts: { limit?: number; since?: number; source?: string } = {}) => {
    const params = new URLSearchParams();
    if (opts.limit) params.set("limit", String(opts.limit));
    if (opts.since) params.set("since", String(opts.since));
    if (opts.source) params.set("source", opts.source);
    return fetch(`/api/logs?${params}`).then((r) => json<{ logs: LogEntry[] }>(r));
  },
  kbCatalog: () =>
    fetch("/api/kb/catalog").then((r) =>
      json<{
        catalog: Array<{
          category: string;
          docs: Array<{
            id: string;
            roleId: string | null;
            title: string;
            tags: string[];
            sourceType?: string;
            origin?: string | null;
            updatedAt: number;
          }>;
        }>;
      }>(r),
    ),
  kbSearch: (q: string) =>
    fetch(`/api/kb/docs?q=${encodeURIComponent(q)}`).then((r) => json<{ docs: KbDoc[] }>(r)),
  kbDoc: (id: string) => fetch(`/api/kb/docs/${id}`).then((r) => json<KbDoc>(r)),
  /** 待审队列（知识策展）：AI 自产知识需人工批准后才对检索可见 */
  kbPending: () => fetch("/api/kb/pending").then((r) => json<{ docs: KbDoc[] }>(r)),
  /** 知识生命周期切换：pending → active（批准）/ active ↔ retired */
  kbSetStatus: (id: string, status: "pending" | "active" | "retired") =>
    fetch(`/api/kb/docs/${id}/status`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status }),
    }).then((r) => json<KbDoc>(r)),
  kbCreate: (input: { category: string; title: string; content: string; tags?: string[] }) =>
    fetch("/api/kb/docs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    }).then((r) => json<KbDoc>(r)),
  kbImport: (input: {
    mode: "paste" | "url" | "file";
    category?: string;
    title?: string;
    content?: string;
    url?: string;
    filename?: string;
    mime?: string;
    data?: string;
    tags?: string[];
  }) =>
    fetch("/api/kb/import", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    }).then((r) => json<KbDoc>(r)),
  kbUpdate: (
    id: string,
    patch: { category?: string; title?: string; content?: string; tags?: string[] },
  ) =>
    fetch(`/api/kb/docs/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    }).then((r) => json<KbDoc>(r)),
  kbDelete: (id: string) =>
    fetch(`/api/kb/docs/${id}`, { method: "DELETE" }).then((r) => json<{ ok: boolean }>(r)),
  shellTerms: () =>
    fetch("/api/shellterms").then((r) => json<{ terminals: ShellTermInfo[] }>(r)),
  fsDirs: (path?: string) =>
    fetch(`/api/fs/dirs${path ? `?path=${encodeURIComponent(path)}` : ""}`).then((r) =>
      json<{
        path: string | null;
        parent: string | null;
        dirs: Array<{ name: string; path: string }>;
        home: string;
      }>(r),
    ),
  shellTermCreate: (input: {
    shell?: string;
    cwd?: string;
    title?: string;
    command?: "codex" | "claude" | "kimi";
  }) =>
    fetch("/api/shellterms", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    }).then((r) => json<ShellTermInfo>(r)),
  /** 编队：把成员挂到某位上级名下（null 回到顶层平级） */
  setAgentParent: (id: string, parentId: string | null) =>
    fetch(`/api/agents/${id}/parent`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ parentId }),
    }).then((r) => json<{ ok: boolean; agent: AgentCard }>(r)),
  setAgentMode: (id: string, mode: DriveMode) =>
    fetch(`/api/agents/${id}/mode`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode }),
    }).then((r) => json<{ ok: boolean; agent: AgentCard }>(r)),
  gatewayStats: () => fetch("/api/gateway/stats").then((r) => json<GatewayStats>(r)),
  /** 指挥台：新建指挥官 */
  createCommander: (input: {
    runtime: CommanderRuntime;
    name?: string;
    workspace?: string;
    model?: string;
    writable?: boolean;
  }) =>
    fetch("/api/commanders", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    }).then((r) => json<{ ok: boolean; agent: AgentCard }>(r)),
  /** 换模型接管历史会话：托管工位原地切换，手工会话新建指挥官继承 */
  takeover: (id: string, input: { runtime: CommanderRuntime; model?: string }) =>
    fetch(`/api/agents/${id}/takeover`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    }).then((r) => json<{ ok: boolean; agent: AgentCard; inPlace: boolean }>(r)),
  /** 编队隔离：下级独立 worktree 相对分叉点的改动 */
  agentChanges: (id: string) =>
    fetch(`/api/agents/${id}/changes`).then((r) =>
      json<{ branch: string; base: string; merged: boolean; files: string[]; stat: string; patch: string; truncated: boolean }>(r),
    ),
  /** 把下级改动应用到上级工作区（只改工作树，不提交） */
  mergeAgent: (id: string, mode: "apply" | "threeway" = "apply") =>
    fetch(`/api/agents/${id}/merge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mode }),
    }).then((r) => json<{ ok: boolean; files: string[]; target: string }>(r)),
  shellTermClose:(id: string) =>
    fetch(`/api/shellterms/${id}`, { method: "DELETE" }).then((r) => json<{ ok: boolean }>(r)),
};

/** 打开某个内嵌终端的双向 WebSocket（同源；开发模式经 vite 代理） */
export function shellTermSocket(id: string): WebSocket {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  return new WebSocket(`${proto}://${location.host}/api/shellterms/${id}/ws`);
}
