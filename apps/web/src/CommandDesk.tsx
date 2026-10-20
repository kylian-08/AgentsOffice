// 指挥台（首页）：老板只跟一位指挥官对话，右侧实时看它的编队。
// 指挥官可选运行时与模型；任何历史会话都能换另一个模型接管（历史由办公室保存，跨 CLI 带入）。
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  AGENT_KIND_LABELS,
  COMMANDER_RUNTIME_LABELS,
  COMMANDER_RUNTIMES,
  type AgentCard,
  type CommanderRuntime,
} from "@agent-office/protocol";
import { api, type OfficeState } from "./api";
import { TeamBoard } from "./TeamBoard";

const SELECTED_KEY = "office.commander";

/** 每种运行时的模型建议；dsh 与 DeepSeek 驱动的 Claude 由各自配置决定模型 */
const MODEL_HINTS: Record<CommanderRuntime, { placeholder: string; options: string[]; locked?: string }> = {
  claude: { placeholder: "留空用 Claude Code 默认模型", options: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"] },
  codex: { placeholder: "留空用 Codex 默认模型", options: [] },
  dsh: { placeholder: "", options: [], locked: "dsh 使用其 profile 的默认模型" },
  "deepseek-code": { placeholder: "", options: [], locked: "由办公室 DeepSeek 配置决定（模型网关）" },
};

const meta = (a: AgentCard) =>
  a.meta as { commander?: boolean; modelChoice?: string; model?: string; provider?: string; lastActivity?: string };

function runtimeOf(a: AgentCard): CommanderRuntime | null {
  if (a.kind === "claude-managed") return meta(a).provider === "deepseek" ? "deepseek-code" : "claude";
  if (a.kind === "codex-managed") return "codex";
  if (a.kind === "dsh-managed") return "dsh";
  return null;
}

function runtimeText(a: AgentCard): string {
  const rt = runtimeOf(a);
  const label = rt ? COMMANDER_RUNTIME_LABELS[rt] : (AGENT_KIND_LABELS[a.kind] ?? a.kind);
  const model = meta(a).modelChoice || meta(a).model;
  return model ? `${label} · ${model}` : label;
}

const readSelected = () => {
  try {
    return localStorage.getItem(SELECTED_KEY);
  } catch {
    return null;
  }
};
const saveSelected = (id: string) => {
  try {
    localStorage.setItem(SELECTED_KEY, id);
  } catch {
    /* 隐私模式等：只是记不住选择 */
  }
};

/** 运行时 + 模型选择（新建指挥官与接管共用） */
function RuntimePicker({
  runtime,
  model,
  onRuntime,
  onModel,
}: {
  runtime: CommanderRuntime;
  model: string;
  onRuntime: (r: CommanderRuntime) => void;
  onModel: (m: string) => void;
}) {
  const hint = MODEL_HINTS[runtime];
  return (
    <div className="desk-picker">
      <select value={runtime} onChange={(e) => onRuntime(e.target.value as CommanderRuntime)} aria-label="运行时">
        {COMMANDER_RUNTIMES.map((r) => (
          <option key={r} value={r}>
            {COMMANDER_RUNTIME_LABELS[r]}
          </option>
        ))}
      </select>
      {hint.locked ? (
        <span className="form-hint">{hint.locked}</span>
      ) : (
        <>
          <input
            list={`models-${runtime}`}
            placeholder={hint.placeholder}
            value={model}
            onChange={(e) => onModel(e.target.value)}
            aria-label="模型"
          />
          <datalist id={`models-${runtime}`}>
            {hint.options.map((m) => (
              <option key={m} value={m} />
            ))}
          </datalist>
        </>
      )}
    </div>
  );
}

function CommanderSetup({
  agents,
  onCreated,
  onCancel,
}: {
  agents: AgentCard[];
  onCreated: (id: string) => void;
  onCancel?: () => void;
}) {
  const [runtime, setRuntime] = useState<CommanderRuntime>("claude");
  const [model, setModel] = useState("");
  const [workspace, setWorkspace] = useState("");
  const [writable, setWritable] = useState(true);
  const [sourceId, setSourceId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // 可接管的历史会话：除老板/主管/已归档外的所有成员，最近活跃的在前
  const sources = useMemo(
    () =>
      agents
        .filter((a) => a.kind !== "user" && a.kind !== "supervisor" && a.status !== "archived")
        .sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0)),
    [agents],
  );

  const run = async (fn: () => Promise<{ agent: AgentCard }>) => {
    setBusy(true);
    setError("");
    try {
      const r = await fn();
      onCreated(r.agent.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const chosenModel = MODEL_HINTS[runtime].locked ? undefined : model.trim() || undefined;

  return (
    <div className="desk-setup panel">
      <h2>选一位指挥官</h2>
      <p className="form-hint">
        你只跟指挥官对话；它简单的事自己做，复杂的事用 spawn_agent 组建编队（Codex / Claude / DSH / DeepSeek…），下级做完自动向它汇报。
      </p>
      <RuntimePicker runtime={runtime} model={model} onRuntime={setRuntime} onModel={setModel} />
      <input placeholder="工作目录（可选，如 D:\projects\app）" value={workspace} onChange={(e) => setWorkspace(e.target.value)} />
      <label className="desk-check">
        <input type="checkbox" checked={writable} onChange={(e) => setWritable(e.target.checked)} />
        可写工作区（关闭则只读，只能派生只读下级）
      </label>
      <div className="form-actions">
        <button
          className="primary-btn sm"
          disabled={busy}
          onClick={() =>
            void run(() =>
              api.createCommander({ runtime, model: chosenModel, workspace: workspace.trim() || undefined, writable }),
            )
          }
        >
          {busy ? "创建中…" : "创建指挥官"}
        </button>
        {onCancel && (
          <button className="ghost-btn" onClick={onCancel}>
            取消
          </button>
        )}
      </div>

      <h3 className="desk-sub">或：让它接管一段历史会话</h3>
      <p className="form-hint">
        选任意成员（包括你手动开的 Claude / Codex / Cursor 会话），用上面选的运行时与模型接着干——它的对话记录会带入第一轮。
      </p>
      <div className="desk-picker">
        <select value={sourceId} onChange={(e) => setSourceId(e.target.value)} aria-label="历史会话">
          <option value="">选择要接管的会话…</option>
          {sources.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}（{AGENT_KIND_LABELS[a.kind] ?? a.kind}）
            </option>
          ))}
        </select>
        <button
          className="ghost-btn"
          disabled={busy || !sourceId}
          onClick={() => void run(() => api.takeover(sourceId, { runtime, model: chosenModel }))}
        >
          接管
        </button>
      </div>
      {error && <div className="form-error">{error}</div>}
    </div>
  );
}

interface ChatItem {
  key: string;
  at: number;
  role: "boss" | "agent" | "tool" | "error";
  text: string;
}

function useChat(commander: AgentCard | null, state: OfficeState, bossName: string): ChatItem[] {
  const [lines, setLines] = useState<Array<{ at: number; kind: string; text: string }>>([]);
  const id = commander?.id;
  const busy = commander?.status === "busy";
  const tick = state.events.length;

  useEffect(() => {
    if (!id) return;
    let alive = true;
    const load = () =>
      api
        .history(id, { limit: 400 })
        .then((r) => alive && setLines(r.lines))
        .catch(() => {});
    void load();
    // 执行中历史逐行落库，事件流不一定每行都推，轮询补齐
    const timer = busy ? setInterval(load, 1500) : null;
    return () => {
      alive = false;
      if (timer) clearInterval(timer);
    };
  }, [id, busy, tick]);

  return useMemo(() => {
    if (!commander) return [];
    const mention = `@${commander.name}`;
    const items: ChatItem[] = state.messages
      .filter((m) => m.fromName === bossName && m.text.includes(mention))
      .map((m) => ({ key: m.id, at: m.createdAt, role: "boss", text: m.text.replace(mention, "").trim() }));
    lines.forEach((l, i) => {
      if (l.kind === "cmd") return; // 老板的话用原消息展示，不用截断过的终端回显
      const role = l.kind === "out" || l.kind === "final" ? "agent" : l.kind === "error" ? "error" : "tool";
      const prev = items.at(-1);
      // 连续的回复行合成一个气泡
      if (role === "agent" && prev?.role === "agent" && prev.key.startsWith("h-") && l.at - prev.at < 60_000) {
        if (!prev.text.endsWith(l.text)) prev.text += `\n\n${l.text}`;
        prev.at = l.at;
        return;
      }
      items.push({ key: `h-${i}`, at: l.at, role, text: l.text });
    });
    return items.sort((a, b) => a.at - b.at);
  }, [commander, lines, state.messages, bossName]);
}

export function CommandDesk({ state, onChanged }: { state: OfficeState; onChanged: () => void }) {
  const bossName = useMemo(() => state.agents.find((a) => a.kind === "user")?.name ?? "老板", [state.agents]);
  const commanders = useMemo(
    () => state.agents.filter((a) => meta(a).commander && a.status !== "archived"),
    [state.agents],
  );
  const [selectedId, setSelectedId] = useState<string | null>(readSelected);
  const [creating, setCreating] = useState(false);
  const [takeoverOpen, setTakeoverOpen] = useState(false);
  const [tkRuntime, setTkRuntime] = useState<CommanderRuntime>("dsh");
  const [tkModel, setTkModel] = useState("");
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const listRef = useRef<HTMLDivElement>(null);

  const commander = commanders.find((a) => a.id === selectedId) ?? commanders[0] ?? null;
  const chat = useChat(commander, state, bossName);
  const busy = commander?.status === "busy";

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight });
  }, [chat.length, chat.at(-1)?.text]);

  const select = (id: string) => {
    setSelectedId(id);
    saveSelected(id);
    setCreating(false);
    onChanged();
  };

  if (!commander || creating) {
    return (
      <div className="desk-empty">
        <CommanderSetup
          agents={state.agents}
          onCreated={select}
          onCancel={commander ? () => setCreating(false) : undefined}
        />
      </div>
    );
  }

  const send = async () => {
    const text = draft.trim();
    if (!text) return;
    setSending(true);
    setError("");
    try {
      await api.sendMessage(`@${commander.name} ${text}`);
      setDraft("");
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };
  const doTakeover = async () => {
    setError("");
    try {
      const r = await api.takeover(commander.id, {
        runtime: tkRuntime,
        model: MODEL_HINTS[tkRuntime].locked ? undefined : tkModel.trim() || undefined,
      });
      setTakeoverOpen(false);
      select(r.agent.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  return (
    <div className="desk">
      <section className="desk-main panel">
        <header className="desk-head">
          <select value={commander.id} onChange={(e) => select(e.target.value)} aria-label="指挥官">
            {commanders.map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
          <span className={`live-status st-${commander.status}`}>{busy ? "执行中" : "待命"}</span>
          <span className="desk-runtime" title={commander.workspace ?? undefined}>
            {runtimeText(commander)}
          </span>
          <span className="desk-head-actions">
            <button className="ghost-btn" onClick={() => setTakeoverOpen((v) => !v)} disabled={busy}>
              换模型接管
            </button>
            <button className="ghost-btn" onClick={() => setCreating(true)}>
              ＋ 新指挥官
            </button>
          </span>
        </header>
        {takeoverOpen && (
          <div className="desk-takeover">
            <RuntimePicker runtime={tkRuntime} model={tkModel} onRuntime={setTkRuntime} onModel={setTkModel} />
            <button className="primary-btn sm" onClick={() => void doTakeover()}>
              接管
            </button>
            <span className="form-hint">工号与历史不变，换成新运行时后下一轮自动带上之前的对话。</span>
          </div>
        )}

        <div className="desk-chat" ref={listRef}>
          {chat.length === 0 && (
            <p className="form-hint desk-welcome">
              告诉 {commander.name} 你的目标，例如：「派两个 DSH 下级分别补单元测试和 README，做完汇总给我」。
            </p>
          )}
          {chat.map((item) =>
            item.role === "tool" ? (
              <div key={item.key} className="desk-tool">
                {item.text}
              </div>
            ) : (
              <div key={item.key} className={`desk-bubble ${item.role}`}>
                {item.text}
              </div>
            ),
          )}
          {busy && meta(commander).lastActivity && <div className="desk-tool live">{meta(commander).lastActivity}</div>}
        </div>

        {error && <div className="form-error">{error}</div>}
        <div className="desk-composer">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKey}
            placeholder={busy ? "执行中，新指令会排队到下一轮…" : `对 ${commander.name} 说…（Enter 发送，Shift+Enter 换行）`}
            rows={3}
          />
          <div className="desk-composer-actions">
            {busy && (
              <button className="ghost-btn" onClick={() => void api.stopAgent(commander.id).then(onChanged)}>
                停止
              </button>
            )}
            <button className="primary-btn sm" disabled={sending || !draft.trim()} onClick={() => void send()}>
              发送
            </button>
          </div>
        </div>
      </section>

      <aside className="desk-side panel">
        <div className="panel-head">
          <h3>编队</h3>
        </div>
        <TeamBoard agents={state.agents} onChanged={onChanged} rootId={commander.id} />
      </aside>
    </div>
  );
}
