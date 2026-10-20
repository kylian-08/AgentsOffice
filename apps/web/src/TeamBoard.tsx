// 编队视图（控制层）+ 模型网关视图。
// 编队：拖动成员卡片到另一位成员上 = 编入其麾下；拖到顶部区域 = 回到顶层平级。
// 通信层（@、收件箱、知识库）不受编队影响，平级成员之间照常互通。
import { useEffect, useMemo, useState, type DragEvent } from "react";
import {
  AGENT_KIND_LABELS,
  DRIVE_CAPABILITY_LABELS,
  DRIVE_MODE_LABELS,
  type AgentCard,
  type DriveMode,
  type GatewayStats,
} from "@agent-office/protocol";
import { api } from "./api";

const STATUS_TEXT: Record<string, string> = { online: "在席", busy: "忙碌", offline: "离席", archived: "已归档" };
const MODES: DriveMode[] = ["auto", "human", "paused"];
const DRAG_TYPE = "application/x-office-agent";

const activityOf = (a: AgentCard) => (a.meta as { lastActivity?: string }).lastActivity ?? "";
const worktreeOf = (a: AgentCard) =>
  (a.meta as { worktree?: { branch: string; mergedAt?: number; removed?: boolean } }).worktree;
const verifyOf = (a: AgentCard) =>
  a.meta as { verify?: { command: string }; lastVerify?: { ok: boolean; command: string; tail?: string } };

type Changes = Awaited<ReturnType<typeof api.agentChanges>>;

/** 下级独立 worktree 的改动：文件统计 + 着色补丁，可一键合并到上级工作区 */
function ChangesPanel({ agent, onChanged }: { agent: AgentCard; onChanged: () => void }) {
  const [data, setData] = useState<Changes | null>(null);
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api
      .agentChanges(agent.id)
      .then(setData)
      .catch((e) => setMsg(e instanceof Error ? e.message : String(e)));
  }, [agent.id]);
  const merge = async (mode: "apply" | "threeway") => {
    setBusy(true);
    setMsg("");
    try {
      const r = await api.mergeAgent(agent.id, mode);
      setMsg(`已应用 ${r.files.length} 个文件到 ${r.target}（未提交）`);
      onChanged();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  if (!data) return <div className="team-changes form-hint">{msg || "读取改动…"}</div>;
  return (
    <div className="team-changes">
      <div className="team-changes-head">
        <span>
          {data.files.length} 个文件 · 基于 {data.base.slice(0, 8)}
          {data.merged && " · 已合并过"}
        </span>
        {data.files.length > 0 && (
          <span className="form-actions">
            <button className="ghost-btn" disabled={busy} onClick={() => void merge("apply")}>
              合并到工作区
            </button>
            <button className="link-btn" disabled={busy} onClick={() => void merge("threeway")} title="冲突处留冲突标记">
              三方合并
            </button>
          </span>
        )}
      </div>
      {msg && <div className="form-hint">{msg}</div>}
      {data.patch ? (
        <pre className="team-diff">
          {data.patch.split("\n").map((line, i) => (
            <span
              key={i}
              className={
                line.startsWith("+") && !line.startsWith("+++")
                  ? "add"
                  : line.startsWith("-") && !line.startsWith("---")
                    ? "del"
                    : line.startsWith("@@") || line.startsWith("diff ")
                      ? "hunk"
                      : ""
              }
            >
              {line}
              {"\n"}
            </span>
          ))}
          {data.truncated && "……（补丁过长已截断）"}
        </pre>
      ) : (
        <p className="form-hint">还没有改动。</p>
      )}
    </div>
  );
}
const titleOf = (a: AgentCard) => (a.meta as { title?: string }).title ?? "";

/** 需要人处理：等待权限确认、被自动暂停、人工接管但有积压 */
function needsYou(a: AgentCard): string | null {
  if (activityOf(a).includes("等待人工确认")) return "等你确认权限/菜单";
  if (a.driveMode === "paused") return "已暂停，指令在排队";
  if (a.driveMode === "human" && (a.pendingCount ?? 0) > 0) return `人工接管中，收件箱 ${a.pendingCount} 条`;
  return null;
}

export function TeamBoard({
  agents,
  onChanged,
  rootId,
}: {
  agents: AgentCard[];
  onChanged: () => void;
  /** 只展示这位成员及其编队（指挥台侧栏用），并收起说明与顶层拖放区 */
  rootId?: string;
}) {
  const [error, setError] = useState("");
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [diffOpen, setDiffOpen] = useState<string | null>(null);

  const members = useMemo(
    () => agents.filter((a) => a.status !== "archived" && a.kind !== "supervisor" && a.kind !== "user"),
    [agents],
  );
  const byParent = useMemo(() => {
    const ids = new Set(members.map((a) => a.id));
    const map = new Map<string | null, AgentCard[]>();
    for (const a of members) {
      // 上级已归档/不存在时按顶层展示
      const key = a.parentId && ids.has(a.parentId) ? a.parentId : null;
      map.set(key, [...(map.get(key) ?? []), a]);
    }
    return map;
  }, [members]);
  const scope = useMemo(() => {
    if (!rootId) return members;
    const ids = new Set<string>();
    const walk = (id: string) => {
      ids.add(id);
      for (const c of byParent.get(id) ?? []) walk(c.id);
    };
    walk(rootId);
    return members.filter((a) => ids.has(a.id));
  }, [members, byParent, rootId]);
  const attention = scope.map((a) => ({ a, why: needsYou(a) })).filter((x) => x.why);

  const run = async (fn: () => Promise<unknown>) => {
    setError("");
    try {
      await fn();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const onDrop = (parentId: string | null) => (e: DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDropTarget(null);
    const id = e.dataTransfer.getData(DRAG_TYPE);
    if (!id || id === parentId) return;
    void run(() => api.setAgentParent(id, parentId));
  };
  const onDragOver = (key: string) => (e: DragEvent) => {
    if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
    e.preventDefault();
    e.stopPropagation();
    setDropTarget(key);
  };

  const renderNode = (a: AgentCard, depth: number) => {
    const children = byParent.get(a.id) ?? [];
    const why = needsYou(a);
    const wt = worktreeOf(a);
    const { verify, lastVerify } = verifyOf(a);
    return (
      <li key={a.id} className="team-node">
        <div
          className={`team-card${dropTarget === a.id ? " drop" : ""}${why ? " attention" : ""}`}
          draggable
          onDragStart={(e) => {
            e.dataTransfer.setData(DRAG_TYPE, a.id);
            e.dataTransfer.effectAllowed = "move";
          }}
          onDragOver={onDragOver(a.id)}
          onDragLeave={() => setDropTarget((t) => (t === a.id ? null : t))}
          onDrop={onDrop(a.id)}
          title="拖到另一位成员上编入其麾下；拖到顶部区域回到顶层"
        >
          <div className="team-card-head">
            <span className={`live-status st-${a.status}`}>{STATUS_TEXT[a.status] ?? a.status}</span>
            <strong className="team-name">{a.name}</strong>
            <span className="team-kind">{AGENT_KIND_LABELS[a.kind] ?? a.kind}</span>
            {titleOf(a) && <span className="team-kind">· {titleOf(a)}</span>}
          </div>
          <div className="team-card-meta">
            <span className={`team-cap cap-${a.drive ?? "inbox"}`}>
              {DRIVE_CAPABILITY_LABELS[a.drive ?? "inbox"]}
            </span>
            {(a.pendingCount ?? 0) > 0 && <span className="team-pending">未读 {a.pendingCount}</span>}
            <span className="team-modes" role="group" aria-label="驱动模式">
              {MODES.map((m) => (
                <button
                  key={m}
                  className={(a.driveMode ?? "auto") === m ? "on" : ""}
                  onClick={() => void run(() => api.setAgentMode(a.id, m))}
                >
                  {DRIVE_MODE_LABELS[m]}
                </button>
              ))}
            </span>
            {depth > 0 && (
              <button className="link-btn" onClick={() => void run(() => api.setAgentParent(a.id, null))}>
                移出编队
              </button>
            )}
          </div>
          {(wt || verify) && (
            <div className="team-card-meta">
              {wt && !wt.removed && (
                <button
                  className={`team-branch${wt.mergedAt ? " merged" : ""}`}
                  onClick={() => setDiffOpen((v) => (v === a.id ? null : a.id))}
                  title="独立 worktree 分支；点击查看改动"
                >
                  ⎇ {wt.branch.replace(/^office\//, "")}
                  {wt.mergedAt ? " · 已合并" : ""}
                </button>
              )}
              {verify && (
                <span
                  className={`team-verify ${lastVerify ? (lastVerify.ok ? "ok" : "bad") : ""}`}
                  title={lastVerify?.tail ?? verify.command}
                >
                  {lastVerify ? (lastVerify.ok ? "✓ 验收通过" : "✗ 验收未过") : "⚖ 待验收"} · {verify.command}
                </span>
              )}
            </div>
          )}
          {activityOf(a) && <div className="team-activity">{activityOf(a)}</div>}
          {diffOpen === a.id && wt && !wt.removed && <ChangesPanel agent={a} onChanged={onChanged} />}
        </div>
        {children.length > 0 && <ul className="team-tree">{children.map((c) => renderNode(c, depth + 1))}</ul>}
      </li>
    );
  };

  const roots = rootId ? members.filter((a) => a.id === rootId) : (byParent.get(null) ?? []);
  if (rootId) {
    return (
      <div className="team-compact">
        {error && <div className="form-error">{error}</div>}
        {attention.length > 0 && (
          <ul className="team-attention-list team-attention">
            {attention.map(({ a, why }) => (
              <li key={a.id}>
                <strong>{a.name}</strong> — {why}
              </li>
            ))}
          </ul>
        )}
        <ul className="team-tree team-tree-root">{roots.map((a) => renderNode(a, 0))}</ul>
        {scope.length <= 1 && <p className="form-hint">还没有下级。指挥官需要并行时会用 spawn_agent 自己组队。</p>}
      </div>
    );
  }
  return (
    <div className="team-wrap">
      <section className="panel team-help">
        <div className="panel-head">
          <h3>编队</h3>
          <span className="panel-count">{members.length} 位成员</span>
        </div>
        <p className="form-hint">
          控制层：上级链与老板才能派活、唤醒、切模式；编队成员完成简报会自动向上级汇报。通信层不变：任何人都能 @、读收件箱、共享知识库。
          终端驱动的会话（在「本机终端」里开的 Claude/Codex/Kimi）编入后，空闲时由中枢把指令注入终端。
        </p>
        {error && <div className="form-error">{error}</div>}
      </section>

      {attention.length > 0 && (
        <section className="panel team-attention">
          <div className="panel-head">
            <h3>需要你</h3>
            <span className="panel-count">{attention.length}</span>
          </div>
          <ul className="team-attention-list">
            {attention.map(({ a, why }) => (
              <li key={a.id}>
                <strong>{a.name}</strong> — {why}
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="panel team-panel">
        <div
          className={`team-root-drop${dropTarget === "root" ? " drop" : ""}`}
          onDragOver={onDragOver("root")}
          onDragLeave={() => setDropTarget((t) => (t === "root" ? null : t))}
          onDrop={onDrop(null)}
        >
          拖到这里：回到顶层平级
        </div>
        {roots.length === 0 ? (
          <p className="form-hint">还没有成员。</p>
        ) : (
          <ul className="team-tree team-tree-root">{roots.map((a) => renderNode(a, 0))}</ul>
        )}
      </section>
    </div>
  );
}

const usd = (v: number) => `$${v.toFixed(v >= 1 ? 2 : 4)}`;
const CHANNEL_TEXT: Record<string, string> = { delegate: "批量委派", gateway: "网关代理", worker: "托管工位" };

export function GatewayBoard({ refreshKey }: { refreshKey: number }) {
  const [stats, setStats] = useState<GatewayStats | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    api
      .gatewayStats()
      .then((s) => alive && (setStats(s), setError("")))
      .catch((e) => alive && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
  }, [refreshKey]);

  if (error) return <div className="form-error">{error}</div>;
  if (!stats) return <div className="view-loading">正在读取网关流水…</div>;

  return (
    <div className="gateway-wrap">
      <section className="panel">
        <div className="panel-head">
          <h3>模型网关 · DeepSeek</h3>
          <span className={`live-status ${stats.configured ? "st-online" : ""}`}>
            {stats.configured ? `已配置 · ${stats.model}` : "未配置 API Key"}
          </span>
        </div>
        {!stats.configured && (
          <p className="form-hint">
            在 ~/.agent-office/config.json 的 deepseek.apiKey 填写，或沿用 DeepClaude 的 ~/.deepseek-harness/config.json，或设置
            DEEPSEEK_API_KEY。
          </p>
        )}
        <div className="gateway-totals">
          {(
            [
              ["今日", stats.today],
              ["累计", stats.total],
            ] as const
          ).map(([label, t]) => (
            <div key={label} className="gateway-total">
              <span>{label}</span>
              <strong>{usd(t.costUsd)}</strong>
              <small>
                {t.calls} 次 · 入 {t.inputTokens.toLocaleString()} / 出 {t.outputTokens.toLocaleString()} tokens
              </small>
            </div>
          ))}
        </div>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h3>按工位</h3>
        </div>
        <table className="gateway-table">
          <thead>
            <tr>
              <th>工位</th>
              <th>调用</th>
              <th>费用</th>
            </tr>
          </thead>
          <tbody>
            {stats.byAgent.map((r) => (
              <tr key={r.agentId ?? "none"}>
                <td>{r.agentName ?? "（未归属）"}</td>
                <td>{r.calls}</td>
                <td>{usd(r.costUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <section className="panel gateway-recent">
        <div className="panel-head">
          <h3>最近调用</h3>
        </div>
        <table className="gateway-table">
          <thead>
            <tr>
              <th>时间</th>
              <th>通道</th>
              <th>工位</th>
              <th>说明</th>
              <th>tokens（入/命中/出）</th>
              <th>耗时</th>
              <th>费用</th>
            </tr>
          </thead>
          <tbody>
            {stats.recent.map((c) => (
              <tr key={c.id} className={c.status === "error" ? "err" : ""} title={c.error ?? undefined}>
                <td>{new Date(c.at).toLocaleTimeString()}</td>
                <td>{CHANNEL_TEXT[c.channel] ?? c.channel}</td>
                <td>{c.agentName ?? "—"}</td>
                <td>{c.status === "error" ? `失败：${c.error ?? ""}` : (c.label ?? c.model)}</td>
                <td>
                  {c.inputTokens}/{c.cacheHitTokens}/{c.outputTokens}
                </td>
                <td>{(c.ms / 1000).toFixed(1)}s</td>
                <td>{usd(c.costUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>
    </div>
  );
}
