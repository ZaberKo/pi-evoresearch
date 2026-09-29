import { researcherSubmission } from "./researcher-submission";
import { tokenCount } from "../../src/ui/session-format.js";
import { useDashboardRoute, type Tab } from "./useDashboardRoute";
import { Agents } from "./Agents";
import { isResearchStopped } from "../../src/domain/research.js";
import { MarkdownDocument } from "./MarkdownDocument";
import { workerDescription } from "../../src/domain/worker.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Background,
  Controls,
  Handle,
  MiniMap,
  Position,
  ReactFlow,
  type NodeProps,
  type Node,
  type Edge,
} from "@xyflow/react";
import type { Snapshot, Worker, Baseline } from "../../src/protocol";
import { api, authenticate, command, ApiFailure } from "./api";
import {
  ancestors,
  countDescendants,
  display,
  duration,
  frontier,
  resultPoints,
  hasSnapshot,
  terminal,
  treePositions,
  validWorkers,
  compactNumber,
} from "./model";
import { Results } from "./Charts";
import { MetricChart } from "./MetricChart";
type Meta = {
  read_only?: boolean;
  research_id: string;
  instance_id: string;
  protocol_version: number;
  dashboard: { bind_ip: string; configured_port: number; address: string };
};
type CandidateData = {
  worker?: Worker;
  waitingForEvaluation?: boolean;
  baseline?: Baseline;
  selected: boolean;
  pf: boolean;
  collapsed: boolean;
  descendantCount: number;
  collapseEnabled: boolean;
  toggle: () => void;
};
type CandidateNode = Node<CandidateData, "candidate">;
const labels: Record<string, string> = {
  queued: "Queued",
  running: "Working",
  reviewing: "Reviewing",
  evaluating: "Running experiment",
  completed: "Completed",
  abandoned: "Abandoned",
  cancelled: "Cancelled",
  cancelling: "Cancelling",
  failed: "Failed",
  interrupted: "Interrupted",
};
function Candidate({ data }: NodeProps<CandidateNode>) {
  const w = data.worker;
  const branchAction = `${data.collapsed ? "Show" : "Hide"} ${data.descendantCount} descendant ${data.descendantCount === 1 ? "Worker" : "Workers"}`;
  return (
    <div
      className={
        "candidate " +
        (data.selected ? "selected " : "") +
        (w?.status ?? "baseline")
      }
    >
      <Handle type="target" position={Position.Left} />
      <div className="candidate-top">
        <span className={"status-dot " + (w?.status ?? "baseline")} />
        <span>
          {w
            ? data.waitingForEvaluation
              ? "Waiting for experiment"
              : labels[w.status]
            : "Prepared baseline"}
        </span>
        {data.pf && <span className="pf-tag">PF</span>}
        {data.descendantCount > 0 && data.collapseEnabled && (
          <button
            type="button"
            className="branch-toggle nodrag nopan"
            aria-label={`${branchAction} of ${w?.worker_id ?? "baseline"}`}
            aria-expanded={!data.collapsed}
            title={branchAction}
            onClick={(e) => {
              e.stopPropagation();
              data.toggle();
            }}
          >
            <svg viewBox="0 0 16 16" aria-hidden="true">
              <path d={data.collapsed ? "m6 4 4 4-4 4" : "m4 6 4 4 4-4"} />
            </svg>
            <span>{data.descendantCount}</span>
          </button>
        )}
      </div>
      <strong>{workerDescription(w) ?? "Baseline"}</strong>
      <code title={w?.worker_id ?? data.baseline?.commit}>
        {w?.worker_id ?? data.baseline?.commit?.slice(0, 12) ?? "base commit"}
      </code>
      <div className="candidate-bottom">
        {(w?.result ?? data.baseline?.result) ? (
          <span>
            {Object.entries((w?.result ?? data.baseline!.result).primary)
              .slice(0, 2)
              .map(([k, v]) => k + " " + compactNumber(v))
              .join(" · ")}
          </span>
        ) : (
          <span>
            {w ? "Not measured" : "Starting point for independent branches"}
          </span>
        )}
      </div>
      <Handle type="source" position={Position.Right} />
    </div>
  );
}
const nodeTypes = { candidate: Candidate };
export function App() {
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [latest, setLatest] = useState(0);
  const [cursor, setCursor] = useState<number | null>(null);
  const [connected, setConnected] = useState(false);
  const [error, setError] = useState("");
  const { tab, agentTarget, selected, openPage } = useDashboardRoute();
  const setTab = (page: Tab) => openPage(page);
  const setSelected = (id: string | null) => openPage("tree", id);
  const setAgentTarget = (target: string | null) => openPage("agents", target);
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState("");
  const [mode, setMode] = useState<"queue" | "steer">("queue");
  const [historyKey, setHistoryKey] = useState(0);
  const liveRef = useRef(true),
    metaRef = useRef<Meta | null>(null),
    seqRef = useRef(0),
    mounted = useRef(false),
    reloadRef = useRef<() => Promise<void>>(async () => {});
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [pendingCount, setPendingCount] = useState(0);
  const knownWorkers = useRef(0);
  useEffect(() => {
    mounted.current = true;
    let source: EventSource | undefined;
    let reconnect: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false,
      refreshing = false,
      dirty = false;
    const report = (e: unknown) => {
      if (!cancelled) {
        setError(e instanceof Error ? e.message : String(e));
        setConnected(false);
      }
    };
    const retry = () => {
      source?.close();
      clearTimeout(reconnect);
      if (!cancelled) reconnect = setTimeout(() => void connect(), 2000);
    };
    const recover = (error: unknown) => {
      report(error);
      source?.close();
      // Retry transport and temporary server failures. Identity/protocol/authentication
      // errors require a fresh connection from Pi rather than an endless retry loop.
      if (
        error instanceof TypeError ||
        (error instanceof ApiFailure &&
          (error.status >= 500 || error.status === 408 || error.status === 429))
      )
        retry();
    };
    const fetchLatest = async () => {
      if (refreshing) {
        dirty = true;
        return;
      }
      refreshing = true;
      try {
        do {
          dirty = false;
          const next = await api<Snapshot>("/api/snapshot");
          if (!hasSnapshot(next))
            throw new Error("Invalid snapshot from server");
          if (
            metaRef.current &&
            next.research.research_id !== metaRef.current.research_id
          )
            throw new Error("Research identity changed; reconnect from Pi.");
          if (cancelled) return;
          seqRef.current = next.as_of_seq;
          setLatest(next.as_of_seq);
          if (liveRef.current) {
            setSnapshot(next);
            if (
              knownWorkers.current > 0 &&
              next.workers.length > knownWorkers.current
            )
              setPendingCount(
                (n) => n + next.workers.length - knownWorkers.current,
              );
            knownWorkers.current = next.workers.length;
          }
        } while (dirty && !cancelled);
      } finally {
        refreshing = false;
      }
    };
    reloadRef.current = fetchLatest;
    const connect = async () => {
      try {
        await authenticate();
        if (cancelled) return;
        const meta = await api<Meta>("/api/meta");
        if (meta.protocol_version !== 1)
          throw new Error("Dashboard and Supervisor protocol versions differ.");
        const expected = new URLSearchParams(location.search).get("research");
        if (expected && expected !== meta.research_id)
          throw new Error("This address belongs to a different research.");
        if (
          metaRef.current &&
          (metaRef.current.research_id !== meta.research_id ||
            metaRef.current.instance_id !== meta.instance_id)
        )
          throw new Error(
            "Supervisor instance changed. Reopen the dashboard from Pi.",
          );
        metaRef.current = meta;
        await fetchLatest();
        if (cancelled) return;
        source = new EventSource("/api/events?after=" + seqRef.current, {
          withCredentials: true,
        });
        const receive = (event: MessageEvent) => {
          try {
            const value = JSON.parse(event.data) as {
              research_id: string;
              seq: number;
            };
            if (value.research_id !== meta.research_id)
              throw new Error("Unexpected research change");
            if (!Number.isSafeInteger(value.seq) || value.seq < 1)
              throw new Error("Invalid research change sequence");
            if (value.seq <= seqRef.current) return;
            void fetchLatest().catch(recover);
          } catch (e) {
            report(e);
            source?.close();
          }
        };
        source.addEventListener("runtime", (event) => {
          try {
            const value = JSON.parse((event as MessageEvent).data) as {
              research_id: string;
              llm: Snapshot["llm"];
              evaluation_queue: string[];
              usage: Snapshot["usage"];
            };
            if (value.research_id !== meta.research_id)
              throw new Error("Unexpected runtime research");
            if (!cancelled && liveRef.current)
              setSnapshot((current) =>
                current
                  ? {
                      ...current,
                      llm: value.llm,
                      usage: value.usage,
                      evaluation_queue: value.evaluation_queue,
                    }
                  : current,
              );
          } catch (e) {
            report(e);
          }
        });
        source.addEventListener("change", receive as EventListener);
        source.onopen = () => {
          if (!cancelled) {
            setConnected(true);
            setError("");
          }
        };
        source.onerror = () => {
          source?.close();
          if (!cancelled) {
            setConnected(false);
            retry();
          }
        };
      } catch (e) {
        recover(e);
      }
    };
    void connect();
    return () => {
      cancelled = true;
      mounted.current = false;
      source?.close();
      clearTimeout(reconnect);
    };
  }, []);
  useEffect(() => {
    liveRef.current = cursor === null;
    if (cursor === null) {
      setHistoryLoading(false);
      if (metaRef.current)
        void reloadRef.current().catch((e) => setError(String(e)));
      return;
    }
    const controller = new AbortController();
    void api<Snapshot>("/api/snapshot?as_of=" + cursor, {
      signal: controller.signal,
    })
      .then((next) => {
        if (!hasSnapshot(next)) throw new Error("Invalid history snapshot");
        setSnapshot(next);
        setHistoryLoading(false);
      })
      .catch((e) => {
        if (e.name !== "AbortError") {
          setError(e.message);
          setHistoryLoading(false);
        }
      });
    return () => controller.abort();
  }, [cursor]);
  const send = useCallback(
    async (name: string, fields: Record<string, unknown> = {}) => {
      if (
        !connected ||
        !liveRef.current ||
        busy ||
        metaRef.current?.read_only ||
        (snapshot && isResearchStopped(snapshot.research))
      )
        return false;
      setBusy(true);
      try {
        await command(name, fields);
        await reloadRef.current();
        setError("");
        return true;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return false;
      } finally {
        if (mounted.current) setBusy(false);
      }
    },
    [connected, busy, snapshot],
  );
  const select = (id: string) => setSelected(id);
  const seek = (value: number) => {
    liveRef.current = false;
    if (cursor === null) setHistoryKey((k) => k + 1);
    setHistoryLoading(true);
    setCursor(Math.max(1, value));
  };
  if (!snapshot)
    return (
      <div className="boot">
        <div className="brand-mark">e</div>
        <p className="eyebrow">EVORESEARCH</p>
        <h1>
          {error
            ? "Connection needs attention"
            : "Opening your research workspace"}
        </h1>
        <p>{error || "Reading the persisted research state…"}</p>
        {error && <button onClick={() => location.reload()}>Reconnect</button>}
      </div>
    );
  const { research, workers } = snapshot;
  const historical = cursor !== null;
  const readonly =
    historical ||
    historyLoading ||
    !connected ||
    busy ||
    !!metaRef.current?.read_only ||
    isResearchStopped(research);
  const worker = workers.find((w) => w.worker_id === selected);
  const active = workers.filter((w) => !terminal.has(w.status)).length;
  const running = snapshot.evaluations.filter(
    (e) => e.status === "running" || e.status === "starting",
  ).length;
  const finished = validWorkers(workers, snapshot.task.primary).length;
  const latestTime = historical
    ? Math.max(
        research.created_at,
        ...workers.flatMap((w) => [w.created_at, w.finished_at ?? 0]),
        ...snapshot.evaluations.map((e) => e.ended_at ?? e.created_at),
      )
    : now;
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a
          className="brand"
          href="#"
          onClick={(e) => {
            e.preventDefault();
            setTab("agents");
          }}
        >
          <span className="brand-mark">e</span>
          <span>
            evo<span className="brand-light">research</span>
          </span>
        </a>
        <p className="nav-caption">RESEARCH WORKSPACE</p>
        <nav>
          {(
            [
              ["agents", "✦", "Agents"],
              ["tree", "⌘", "Population"],
              ["results", "↗", "Results"],
              ["activity", "◉", "Activity"],
              ["settings", "⚙", "Settings"],
            ] as const
          ).map(([id, icon, title]) => (
            <button
              key={id}
              className={tab === id ? "active" : ""}
              onClick={() => setTab(id)}
            >
              <span aria-hidden>{icon}</span>
              {title}
              {id === "agents" &&
                snapshot.messages.some((m) => !m.acknowledged_at) && <i />}
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <span className={"connection-dot " + (connected ? "online" : "")} />
          <span>
            {connected
              ? isResearchStopped(research)
                ? "Saved research · read only"
                : metaRef.current?.read_only
                  ? "Read-only viewer"
                  : "Supervisor connected"
              : "Reconnecting…"}
          </span>
          <code title={research.research_id}>{research.research_id}</code>
          <p>
            Local workspace · {historical ? "historical state" : "live state"}
          </p>
        </div>
      </aside>
      <main>
        <header className="topbar">
          <div>
            <div className="breadcrumbs">
              Workspace <span>/</span> Research
            </div>
            <h1>{snapshot.task.title}</h1>
          </div>
          <div className="run-controls">
            <span className={"research-status " + research.status}>
              {research.status}
              {research.pause_reason === "budget" ? " · budget reached" : ""}
            </span>
            <button
              disabled={readonly}
              title={
                readonly
                  ? "Controls are unavailable in this view"
                  : research.researcher_status === "failed"
                    ? "Rebuild the failed Researcher; existing Workers are not restarted"
                    : research.status === "running"
                      ? "Pause new proposals. Accepted and queued Workers continue; Researcher conversations remain active."
                      : "Allow new proposals again. Existing Workers are not restarted."
              }
              onClick={() =>
                void send(
                  research.researcher_status === "failed" ||
                    research.status !== "running"
                    ? "resume"
                    : "pause",
                )
              }
            >
              {research.researcher_status === "failed"
                ? "↻ Retry Researcher"
                : research.status === "running"
                  ? "Ⅱ Pause"
                  : "▷ Resume"}
            </button>
          </div>
        </header>
        {tab === "agents" && (
          <details className="research-instructions">
            <summary>Research instructions · {snapshot.task.path}</summary>
            <MarkdownDocument
              content={research.research_instructions.content}
            />
          </details>
        )}
        {error && (
          <div className="notice danger" role="alert">
            {error}
            <button onClick={() => setError("")} aria-label="Dismiss error">
              ×
            </button>
          </div>
        )}
        {historical && (
          <div className="notice">
            Historical state · sequence {snapshot.as_of_seq}. Controls are
            disabled. Saved state and recorded evidence only; live queues and
            in-flight output are unavailable.
            <button onClick={() => setCursor(null)}>
              Return to current state
            </button>
          </div>
        )}
        {!connected && (
          <div className="notice">
            Connection lost. Showing the last verified snapshot; controls remain
            disabled.
          </div>
        )}
        {tab === "agents" && (
          <div
            className={"stats " + (historyLoading ? "history-loading" : "")}
            aria-busy={historyLoading}
          >
            <Stat
              label="LLM REQUESTS"
              value={
                historical || snapshot.llm.active === null
                  ? "—"
                  : snapshot.llm.active + " / " + snapshot.llm.limit
              }
              detail={
                historical
                  ? "Historical occupancy unavailable"
                  : snapshot.llm.queued === null
                    ? "Queue occupancy unknown"
                    : snapshot.llm.queued + " waiting"
              }
            />
            <Stat
              label="ACTIVE WORKERS"
              value={
                String(active) +
                (research.limits.max_concurrent_workers
                  ? " / " + research.limits.max_concurrent_workers
                  : "")
              }
              detail={
                research.limits.max_concurrent_workers
                  ? "Concurrent capacity"
                  : "No worker limit"
              }
            />
            <Stat
              label="EXPERIMENTS"
              value={String(running)}
              detail="Currently executing"
            />
            <Stat
              label="COMPLETED WORKERS"
              value={String(finished)}
              detail={
                workers.filter((w) => w.status === "failed").length + " failed"
              }
            />
            <Stat
              label="TOTAL TOKENS"
              value={
                snapshot.usage ? tokenCount(snapshot.usage.total_tokens) : "—"
              }
              detail={
                snapshot.usage
                  ? `(cache hit ${snapshot.usage.cache_hit_rate === null ? "—" : (snapshot.usage.cache_hit_rate * 100).toFixed(1) + "%"})${snapshot.usage.incomplete ? " · partial records" : ""}`
                  : "Usage unavailable at this historical position"
              }
            />
            <Stat
              label="RESEARCH TIME"
              value={
                historical ? "—" : duration(latestTime - research.created_at)
              }
              detail={
                research.limits.max_walltime
                  ? duration(research.limits.max_walltime * 1000) + " budget"
                  : "No time limit"
              }
            />
          </div>
        )}
        <div
          className={
            "workspace-content " + (historyLoading ? "history-loading" : "")
          }
          aria-busy={historyLoading}
          inert={historyLoading || undefined}
          style={historyLoading ? { visibility: "hidden" } : undefined}
        >
          {tab === "tree" && (
            <>
              <div className="section-heading">
                <div>
                  <p className="eyebrow">EVOLUTION, ONE PROPOSAL AT A TIME</p>
                  <h2>Population</h2>
                </div>
                {pendingCount > 0 && (
                  <button onClick={() => setPendingCount(0)}>
                    {pendingCount} new candidates · dismiss
                  </button>
                )}
              </div>
              <div
                className={
                  "population-layout " +
                  (worker || selected === "baseline" ? "with-detail" : "")
                }
              >
                <Population
                  snapshot={snapshot}
                  selected={selected}
                  onSelect={select}
                />
                {selected === "baseline" && (
                  <BaselineDetail
                    snapshot={snapshot}
                    onClose={() => setSelected(null)}
                  />
                )}
                {worker && (
                  <Detail
                    worker={worker}
                    snapshot={snapshot}
                    onClose={() => setSelected(null)}
                    onContinue={() => {
                      setText(
                        "Consider continuing from worker " +
                          worker.worker_id +
                          " (" +
                          workerDescription(worker) +
                          "). ",
                      );
                      openPage("agents", "researcher");
                    }}
                    readonly={readonly}
                    onOpenAgent={(target) => {
                      openPage("agents", target);
                    }}
                  />
                )}
              </div>
            </>
          )}
          {tab === "results" && (
            <>
              <Results
                key={historical ? "history-" + historyKey : "live"}
                snapshot={snapshot}
                onSelect={(id) => {
                  openPage("tree", id);
                }}
              />
            </>
          )}
          {tab === "activity" && (
            <>
              <details
                className="recorded-history"
                open={historical || undefined}
              >
                <summary>Recorded history</summary>
                <p className="muted">
                  Browse saved database states and recorded evidence. Live
                  request occupancy, evaluation queues and in-flight output are
                  not replayed.
                </p>
                <div className="recorded-history-controls">
                  <button
                    className={!historical ? "live active" : "live"}
                    onClick={() => {
                      setCursor(null);
                    }}
                  >
                    <span />
                    Live
                  </button>
                  <button
                    aria-label="Previous event"
                    disabled={(cursor ?? latest) <= 1}
                    onClick={() => seek(Math.max(1, (cursor ?? latest) - 1))}
                  >
                    ‹
                  </button>
                  <input
                    aria-label="History event sequence"
                    type="range"
                    min={1}
                    max={latest}
                    value={cursor ?? latest}
                    onChange={(e) => seek(Number(e.target.value))}
                  />
                  <button
                    aria-label="Next event"
                    disabled={(cursor ?? latest) >= latest}
                    onClick={() =>
                      seek(Math.min(latest, (cursor ?? latest) + 1))
                    }
                  >
                    ›
                  </button>
                  <span className="timeline-label">
                    Event {snapshot.as_of_seq} <span>/ {latest}</span>
                  </span>
                </div>
              </details>
              <Activity
                snapshot={snapshot}
                onOpenAgent={(target) => {
                  openPage("agents", target);
                }}
              />
            </>
          )}
          {tab === "agents" && (
            <Agents
              snapshot={snapshot}
              selected={agentTarget}
              onSelect={setAgentTarget}
              readonly={readonly}
            >
              <form
                className="composer"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (!text.trim() || readonly) return;
                  try {
                    const submission = researcherSubmission(text, mode);
                    void send(submission.command, submission.args).then(
                      (ok) => {
                        if (ok) setText("");
                      },
                    );
                  } catch (error) {
                    setError(
                      error instanceof Error ? error.message : String(error),
                    );
                  }
                }}
              >
                <label htmlFor="research-message">Message Researcher</label>
                <textarea
                  id="research-message"
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder={
                    isResearchStopped(research)
                      ? "Research stopped · message input unavailable"
                      : metaRef.current?.read_only
                        ? "Read-only viewer · message input unavailable"
                        : "Message Researcher, or /compact [instructions]…"
                  }
                  disabled={readonly}
                />
                <div>
                  <span className="muted">
                    {isResearchStopped(research)
                      ? "This research is stopped."
                      : metaRef.current?.read_only
                        ? "Saved research is open for read-only inspection."
                        : mode === "queue"
                          ? "Delivered after current work."
                          : "Delivered at the next supported tool boundary."}
                  </span>
                  <select
                    aria-label="Message delivery"
                    disabled={readonly}
                    value={mode}
                    onChange={(e) =>
                      setMode(e.target.value as "queue" | "steer")
                    }
                  >
                    <option value="queue">Queue</option>
                    <option value="steer">Steer</option>
                  </select>
                  <button
                    className="primary"
                    disabled={readonly || !text.trim()}
                  >
                    Send message ↗
                  </button>
                </div>
              </form>
            </Agents>
          )}
          {tab === "settings" && (
            <Settings
              snapshot={snapshot}
              dashboard={metaRef.current?.dashboard}
            />
          )}
        </div>
      </main>
    </div>
  );
}
function Stat({
  label,
  value,
  detail,
}: {
  label: string;
  value: string;
  detail: string;
}) {
  return (
    <div className="stat">
      <p>{label}</p>
      <strong>{value}</strong>
      <span>{detail}</span>
    </div>
  );
}
function Population({
  snapshot,
  selected,
  onSelect,
}: {
  snapshot: Snapshot;
  selected: string | null;
  onSelect: (id: string) => void;
}) {
  const [search, setSearch] = useState(""),
    [filter, setFilter] = useState("all"),
    [collapsed, setCollapsed] = useState(new Set<string>());
  const workers = snapshot.workers;
  const pf = new Set(
    frontier(resultPoints(snapshot), snapshot.task.primary).map(
      (point) => point.id,
    ),
  );
  const highlighted = selected
    ? ancestors(selected, workers)
    : new Set<string>();
  const visible = useMemo(() => {
    const matched = workers.filter(
      (w) =>
        (!search ||
          [w.worker_id, workerDescription(w), w.assignment.content].some((v) =>
            v.toLowerCase().includes(search.toLowerCase()),
          )) &&
        (filter === "all" ||
          (filter === "active" && !terminal.has(w.status)) ||
          (filter === "frontier" && pf.has(w.worker_id))),
    );
    const ids = new Set<string>(["baseline"]);
    for (const w of matched)
      for (const id of ancestors(w.worker_id, workers)) ids.add(id);
    if (!search && filter === "all")
      for (const w of workers) {
        let parent = w.parent_worker_id ?? "baseline";
        const seen = new Set<string>();
        while (parent && !seen.has(parent)) {
          seen.add(parent);
          if (collapsed.has(parent)) {
            ids.delete(w.worker_id);
            break;
          }
          const ancestor = workers.find((p) => p.worker_id === parent);
          parent = ancestor ? (ancestor.parent_worker_id ?? "baseline") : "";
        }
      }
    return ids;
  }, [workers, search, filter, collapsed]);
  const positions = treePositions(workers);
  const nodes: CandidateNode[] = [
    {
      id: "baseline",
      type: "candidate",
      position: positions.get("baseline")!,
      data: {
        baseline: snapshot.research.baseline,
        selected: selected === "baseline",
        pf: pf.has("baseline"),
        collapsed: collapsed.has("baseline"),
        descendantCount: workers.length,
        collapseEnabled: !search && filter === "all",
        toggle: () =>
          setCollapsed((v) => {
            const n = new Set(v);
            n.has("baseline") ? n.delete("baseline") : n.add("baseline");
            return n;
          }),
      },
    },
    ...workers
      .filter((w) => visible.has(w.worker_id))
      .map((w) => ({
        id: w.worker_id,
        type: "candidate" as const,
        position: positions.get(w.worker_id) ?? { x: 300, y: 0 },
        data: {
          worker: w,
          waitingForEvaluation: snapshot.evaluation_queue?.includes(
            w.worker_id,
          ),
          selected: selected === w.worker_id,
          pf: pf.has(w.worker_id),
          collapsed: collapsed.has(w.worker_id),
          descendantCount: countDescendants(w.worker_id, workers),
          collapseEnabled: !search && filter === "all",
          toggle: () =>
            setCollapsed((v) => {
              const n = new Set(v);
              n.has(w.worker_id) ? n.delete(w.worker_id) : n.add(w.worker_id);
              return n;
            }),
        },
      })),
  ];
  const edges: Edge[] = workers
    .filter((w) => visible.has(w.worker_id))
    .map((w) => ({
      id: "edge-" + w.worker_id,
      source: w.parent_worker_id ?? "baseline",
      target: w.worker_id,
      style: {
        stroke: highlighted.has(w.worker_id) ? "#70e5bb" : "#3b4b4f",
        strokeWidth: highlighted.has(w.worker_id) ? 2 : 1.5,
      },
    }));
  return (
    <section className="population-panel">
      <div className="population-toolbar">
        <label className="search">
          <span>⌕</span>
          <input
            aria-label="Search candidates"
            placeholder="Search proposals or worker IDs…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <select
          aria-label="Filter population"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        >
          <option value="all">All candidates</option>
          <option value="active">Active branches</option>
          <option value="frontier">Frontier branches</option>
        </select>
      </div>
      <div className="tree-canvas">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          onNodeClick={(_, node) => onSelect(node.id)}
          nodesDraggable={false}
          nodesConnectable={false}
          fitView
          minZoom={0.2}
          maxZoom={1.6}
          proOptions={{ hideAttribution: true }}
        >
          <Background color="#33403e" gap={22} size={1} />
          <Controls showInteractive={false} />
          <MiniMap
            nodeColor={(n) => (n.id === selected ? "#70e5bb" : "#344441")}
            maskColor="#101719aa"
          />
        </ReactFlow>
      </div>
      <div className="mobile-worker-list">
        <button onClick={() => onSelect("baseline")}>
          <strong>Baseline</strong>
          <code>{snapshot.task.base_branch}</code>
        </button>
        {workers
          .filter((w) => visible.has(w.worker_id))
          .map((w) => (
            <button key={w.worker_id} onClick={() => onSelect(w.worker_id)}>
              <strong>{workerDescription(w)}</strong>
              <code>{w.worker_id}</code>
              <span>
                {snapshot.evaluation_queue?.includes(w.worker_id)
                  ? "Waiting for experiment"
                  : labels[w.status]}
              </span>
            </button>
          ))}
      </div>
      <div className="tree-legend">
        <span>
          <i /> Code inheritance
        </span>
        <span>
          {workers.length} Workers + baseline · {pf.size} frontier
        </span>
      </div>
    </section>
  );
}
function MetricDirection({ direction }: { direction?: "min" | "max" }) {
  return direction ? (
    <small className="metric-direction">
      {direction === "min" ? "↓ minimize" : "↑ maximize"}
    </small>
  ) : null;
}

function BaselineDetail({
  snapshot,
  onClose,
}: {
  snapshot: Snapshot;
  onClose: () => void;
}) {
  const baseline = snapshot.research.baseline;
  return (
    <aside className="detail">
      <div className="detail-header">
        <p className="eyebrow">BASELINE DETAILS</p>
        <button onClick={onClose} aria-label="Close details">
          ×
        </button>
        <h2>Baseline</h2>
        <code>{snapshot.task.base_branch}</code>
        <p className="muted">
          Measured during preparation. Does not consume a Worker or proposal.
        </p>
      </div>
      <div className="detail-body">
        <MetricChart
          snapshot={snapshot}
          mode="radar"
          point={resultPoints(snapshot)[0]!}
        />
        <h3>Primary objectives</h3>
        <dl>
          {snapshot.task.primary.map((objective) => (
            <div key={objective.key}>
              <dt>
                {objective.key}{" "}
                <MetricDirection direction={objective.direction} />
              </dt>
              <dd>{display(baseline.result.primary[objective.key])}</dd>
            </div>
          ))}
        </dl>
        <h3>Auxiliary observables</h3>
        <dl>
          {snapshot.task.auxiliary.map((observation) => (
            <div key={observation.key}>
              <dt>
                {observation.key}{" "}
                <MetricDirection direction={observation.direction} />
              </dt>
              <dd>
                <pre>
                  {display(
                    Object.hasOwn(baseline.result.auxiliary, observation.key)
                      ? baseline.result.auxiliary[observation.key]
                      : undefined,
                  )}
                </pre>
              </dd>
            </div>
          ))}
        </dl>
        <h3>Recorded evidence</h3>
        <p>
          Commit: <code>{baseline.commit}</code>
        </p>
        <p>
          Runs:{" "}
          {baseline.result.selected_runs.map((n) => "run-" + n).join(", ")}
        </p>
        <p>
          Directory: <code>{baseline.directory}</code>
        </p>
      </div>
    </aside>
  );
}
function Detail({
  worker,
  snapshot,
  onClose,
  onContinue,
  readonly,
  onOpenAgent,
}: {
  worker: Worker;
  snapshot: Snapshot;
  onClose: () => void;
  onContinue: () => void;
  readonly: boolean;
  onOpenAgent: (target: string) => void;
}) {
  const [section, setSection] = useState("metrics");
  const [selectedRun, setSelectedRun] = useState<string | null>(null);
  const evaluations = snapshot.evaluations.filter(
    (e) => e.worker_id === worker.worker_id,
  );
  const currentRun =
    evaluations.find((e) => e.evaluation_id === selectedRun) ??
    evaluations.at(-1);
  const objectives = snapshot.task.primary;
  useEffect(() => {
    setSection("metrics");
    setSelectedRun(null);
  }, [worker.worker_id]);
  return (
    <aside className="detail">
      <div className="detail-header">
        <p className="eyebrow">CANDIDATE DETAILS</p>
        <button onClick={onClose} aria-label="Close details">
          ×
        </button>
        <h2>{workerDescription(worker)}</h2>
        <code>{worker.worker_id}</code>
        <span className="pill">
          {snapshot.evaluation_queue?.includes(worker.worker_id)
            ? "Waiting for experiment"
            : labels[worker.status]}
        </span>
      </div>
      <div className="detail-tabs">
        {["metrics", "assignment", "report", "result", "runs"]
          .filter((tab) => tab !== "result" || worker.result !== null)
          .map((t) => (
            <button
              key={t}
              className={section === t ? "active" : ""}
              onClick={() => setSection(t)}
            >
              {t}
            </button>
          ))}
      </div>
      <div className="detail-body">
        <dl className="identity">
          <dt>Code parent</dt>
          <dd>{worker.parent_worker_id ?? "Baseline"}</dd>
          <dt>Parent commit</dt>
          <dd>
            <code>{worker.parent_commit}</code>
          </dd>
          <dt>Current evidence</dt>
          <dd>
            <code>
              {worker.final_commit ??
                worker.candidate_commit ??
                "Not committed"}
            </code>
          </dd>
        </dl>
        {worker.cancellation && (
          <div className="notice">
            Cancellation requested by Researcher: {worker.cancellation.reason}
          </div>
        )}
        {worker.last_error?.message && (
          <div className="notice danger">{worker.last_error?.message}</div>
        )}
        {section === "metrics" && (
          <>
            {worker.result ? (
              <>
                <MetricChart
                  key={worker.worker_id}
                  snapshot={snapshot}
                  mode="radar"
                  worker={worker}
                />
                <h3>Primary objectives</h3>
                <div className="metric-values">
                  {objectives.map((o) => (
                    <div key={o.key}>
                      <span>
                        {o.key}
                        <MetricDirection direction={o.direction} />
                      </span>
                      <strong>{display(worker.result!.primary[o.key])}</strong>
                    </div>
                  ))}
                </div>
                <h3>Auxiliary observables</h3>
                <div className="metric-values auxiliary-values">
                  {Object.entries(worker.result.auxiliary)
                    .filter(
                      ([, value]) =>
                        typeof value === "number" && Number.isFinite(value),
                    )
                    .map(([key, value]) => (
                      <div key={key}>
                        <span>
                          {key}{" "}
                          <MetricDirection
                            direction={
                              snapshot.task.auxiliary.find((o) => o.key === key)
                                ?.direction
                            }
                          />
                        </span>
                        <strong>{display(value)}</strong>
                      </div>
                    ))}
                </div>
                {Object.entries(worker.result.auxiliary)
                  .filter(
                    ([, value]) =>
                      typeof value !== "number" || !Number.isFinite(value),
                  )
                  .map(([key, value]) => (
                    <details key={key} open={typeof value !== "object"}>
                      <summary>{key}</summary>
                      <pre>{display(value)}</pre>
                    </details>
                  ))}
              </>
            ) : (
              <div className="empty compact">
                Not measured
                <span>Implementation review is not an experiment result.</span>
              </div>
            )}
          </>
        )}
        {["assignment", "report", "result"].includes(section) && (
          <Artifact
            key={worker.worker_id + ":" + section + ":" + snapshot.as_of_seq}
            workerId={worker.worker_id}
            kind={section}
            seq={snapshot.as_of_seq}
          />
        )}
        {section === "runs" && (
          <>
            {evaluations.map((e) => (
              <article className="review" key={e.evaluation_id}>
                <h3>run-{String(e.run_number)}</h3>
                <span className="pill">{e.status}</span>
                <code>Code: {e.candidate_commit}</code>
                <pre>{e.command}</pre>
                <p className="muted">{e.output_directory}</p>
                {e.error && <p>{e.error}</p>}
                <button
                  aria-pressed={currentRun?.evaluation_id === e.evaluation_id}
                  onClick={() => setSelectedRun(e.evaluation_id)}
                >
                  View run-{String(e.run_number)} log
                </button>
              </article>
            ))}
            {currentRun ? (
              <>
                <h3>run-{String(currentRun.run_number)} execution log</h3>
                <Artifact
                  key={currentRun.evaluation_id + ":" + snapshot.as_of_seq}
                  workerId={worker.worker_id}
                  kind="log"
                  seq={snapshot.as_of_seq}
                  evaluationId={currentRun.evaluation_id}
                />
              </>
            ) : (
              <p className="muted">No execution at this point.</p>
            )}
          </>
        )}
      </div>
      <div className="detail-footer">
        <button onClick={() => onOpenAgent(worker.worker_id)}>
          View Worker conversation ↗
        </button>
        <button onClick={() => onOpenAgent("reviewer:" + worker.worker_id)}>
          View Reviewer history ↗
        </button>
        <button className="primary" disabled={readonly} onClick={onContinue}>
          Suggest continuing from here ↗
        </button>
        <span>Researcher decides the next assignment.</span>
      </div>
    </aside>
  );
}
function Artifact({
  workerId,
  kind,
  seq,
  evaluationId,
}: {
  workerId: string;
  kind: string;
  seq: number;
  evaluationId?: string;
}) {
  const [value, setValue] = useState<string | null>(null),
    [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setValue(null);
    setError("");
    void api<{ text: string }>(
      "/api/artifact?worker=" +
        encodeURIComponent(workerId) +
        "&kind=" +
        kind +
        "&as_of=" +
        seq +
        (evaluationId
          ? "&evaluation_id=" + encodeURIComponent(evaluationId)
          : ""),
      { signal: controller.signal },
    )
      .then((v) => setValue(v.text))
      .catch((e) => {
        if (e.name !== "AbortError") setError(e.message);
      });
    return () => controller.abort();
  }, [workerId, kind, seq, evaluationId]);
  return error ? (
    <p className="muted">{error}</p>
  ) : value === null ? (
    <p className="muted">Loading recorded artifact…</p>
  ) : kind === "assignment" || kind === "report" ? (
    <MarkdownDocument content={value || "No content recorded at this point."} />
  ) : (
    <pre className="artifact">
      {value || "No content recorded at this point."}
    </pre>
  );
}
function Activity({
  snapshot,
  onOpenAgent,
}: {
  snapshot: Snapshot;
  onOpenAgent: (target: string) => void;
}) {
  const reviewing = snapshot.workers.filter((w) => w.status === "reviewing");
  return (
    <section>
      <div className="section-heading">
        <div>
          <p className="eyebrow">EXECUTION</p>
          <h2>Activity</h2>
        </div>
        <span className="muted">
          Shell execution does not occupy an LLM request slot.
        </span>
      </div>
      <p className="muted">
        Current research only. Active Workers appear alongside its saved
        experiment and review records. Ordinary assistants appear in their
        owning role’s conversation.
      </p>
      <div className="activity-grid">
        <section className="chart-card">
          <h3>Active Workers</h3>
          {snapshot.workers
            .filter((w) => !terminal.has(w.status))
            .map((w) => (
              <div className="activity-row" key={w.worker_id}>
                <span className={"status-dot " + w.status} />
                <div>
                  <strong>{workerDescription(w)}</strong>
                  <code>{w.worker_id}</code>
                </div>
                <span>
                  {snapshot.evaluation_queue?.includes(w.worker_id)
                    ? "Waiting for experiment"
                    : labels[w.status]}
                </span>
              </div>
            ))}
          {!snapshot.workers.some((w) => !terminal.has(w.status)) && (
            <p className="muted">No active workers.</p>
          )}
        </section>
        <section className="chart-card">
          <h3>Experiment executions</h3>
          {[...snapshot.evaluations].reverse().map((e) => (
            <details className="review" key={e.evaluation_id}>
              <summary>
                Worker {e.worker_id} · run-
                {String(e.run_number)} · {e.status}
              </summary>
              <p className="muted">
                {new Date(e.created_at).toLocaleString()} · full experiment
              </p>
              <code>Execution {e.evaluation_id}</code>
              <code>Candidate {e.candidate_commit}</code>
              <pre>{e.command}</pre>
              <p className="muted">{e.output_directory}</p>
              {e.error && <p>{e.error}</p>}
            </details>
          ))}
          {!snapshot.evaluations.length && (
            <p className="muted">No experiments started.</p>
          )}
        </section>
        <section className="chart-card">
          <h3>Implementation reviews</h3>
          <p className="muted">
            Review history for Workers in this research; these are not previous
            research runs.
          </p>
          {reviewing
            .filter(
              (w) =>
                !snapshot.reviews.some(
                  (r) => r.worker_id === w.worker_id && r.status === "running",
                ),
            )
            .map((w) => (
              <div className="activity-row" key={"active:" + w.worker_id}>
                <div>
                  <strong>Reviewer · in progress</strong>
                  <code>Worker {w.worker_id}</code>
                  <code>Candidate {w.candidate_commit ?? "not recorded"}</code>
                </div>
                <button onClick={() => onOpenAgent(`reviewer:${w.worker_id}`)}>
                  View Reviewer ↗
                </button>
              </div>
            ))}
          {[...snapshot.reviews].reverse().map((r) => (
            <details className="review" key={r.review_id}>
              <summary>
                Worker {r.worker_id} · {r.status} ·{" "}
                {new Date(r.created_at).toLocaleString()}
              </summary>
              <p>
                {
                  snapshot.workers.find((w) => w.worker_id === r.worker_id)
                    ?.description
                }
              </p>
              <p className="muted">{new Date(r.created_at).toLocaleString()}</p>
              <code>
                Reviewer {r.reviewer_id} · {r.decision ?? "pending"}
              </code>
              <code>Candidate {r.candidate_commit}</code>
              <button onClick={() => onOpenAgent(`review:${r.review_id}`)}>
                View Reviewer conversation and feedback ↗
              </button>
            </details>
          ))}
          {!reviewing.length && !snapshot.reviews.length && (
            <p className="muted">No implementation reviews recorded.</p>
          )}
        </section>
      </div>
    </section>
  );
}
function Settings({
  snapshot,
  dashboard,
}: {
  snapshot: Snapshot;
  dashboard?: Meta["dashboard"];
}) {
  const { research } = snapshot;
  return (
    <section>
      <div className="section-heading">
        <div>
          <p className="eyebrow">TASK & FRAMEWORK</p>
          <h2>Run settings</h2>
        </div>
        <span className="muted">
          Framework configuration is fixed for this research.
        </span>
      </div>
      <div className="activity-grid">
        <section className="chart-card">
          <h3>Task limits</h3>
          <p className="muted">
            Optional limits use OR. Worker capacity waits for a slot; total
            budgets pause new proposals.
          </p>
          <dl className="settings-list">
            <dt>Active workers</dt>
            <dd>{research.limits.max_concurrent_workers ?? "Unlimited"}</dd>
            <dt>Parallel evaluations</dt>
            <dd>
              {research.limits.max_parallel_evaluations ??
                research.limits.max_concurrent_workers ??
                "Unlimited"}
              {research.limits.max_parallel_evaluations === null
                ? " (from Worker limit)"
                : ""}
            </dd>
            <dt>Worker launches</dt>
            <dd>
              {research.worker_launches +
                " / " +
                (research.limits.max_proposals ?? "Unlimited")}
            </dd>
            <dt>Wall-time budget</dt>
            <dd>
              {research.limits.max_walltime
                ? duration(research.limits.max_walltime * 1000)
                : "Unlimited"}
            </dd>
            <dt>Researcher refreshes</dt>
            <dd>{research.researcher_refresh_count}</dd>
            <dt>Task file</dt>
            <dd>
              <code>{snapshot.task.path}</code>
            </dd>
            <dt>Repository</dt>
            <dd>
              <code>{snapshot.task.repo}</code>
            </dd>
            <dt>Baseline branch</dt>
            <dd>
              <code>{snapshot.task.base_branch}</code>
            </dd>
          </dl>
        </section>
        <section className="chart-card">
          <h3>LLM scheduling</h3>
          <dl className="settings-list">
            <dt>Research request limit</dt>
            <dd>{research.config.effective.llm.max_concurrent_requests}</dd>
            <dt>Request timeout</dt>
            <dd>{research.config.effective.llm.request_timeout_seconds}s</dd>
          </dl>
          <h3>Pi defaults captured at research start</h3>
          <dl className="settings-list model-settings captured-model">
            <dt>Model</dt>
            <dd>
              <code>
                {research.config.pi_model_defaults.model ??
                  "No default model recorded"}
              </code>
            </dd>
            <dt>Thinking level</dt>
            <dd>
              {research.config.pi_model_defaults.thinkingLevel ??
                "No preference recorded"}
            </dd>
          </dl>
          <h3>Configured model preferences</h3>
          {Object.entries(research.config.effective.roles).map(
            ([role, config]) => (
              <div className="model-row" key={role}>
                <strong>{role}</strong>
                <dl className="settings-list model-settings">
                  <dt>Model</dt>
                  <dd>
                    <code>
                      {config.model ??
                        research.config.pi_model_defaults.model ??
                        "No model recorded"}
                    </code>
                    {!config.model && (
                      <small>Inherited from captured Pi defaults</small>
                    )}
                  </dd>
                  <dt>Thinking level</dt>
                  <dd>
                    {config.thinkingLevel ??
                      research.config.pi_model_defaults.thinkingLevel ??
                      "No preference recorded"}
                    {!config.thinkingLevel && (
                      <small>Inherited from captured Pi defaults</small>
                    )}
                  </dd>
                </dl>
              </div>
            ),
          )}
        </section>
        <section className="chart-card">
          <h3>Compaction overrides</h3>
          <p className="muted">
            Each role inherits Pi settings. Empty overrides keep Pi's
            configuration, including per-model settings.
          </p>
          {Object.entries(research.config.effective.roles).map(
            ([role, config]) => (
              <div className="model-row" key={role}>
                <strong>{role}</strong>
                <pre>{JSON.stringify(config.compaction ?? {}, null, 2)}</pre>
                {role === "worker" && (
                  <p className="muted">
                    Parent-session summary budget:{" "}
                    {config.inheritance_summary_tokens} tokens
                  </p>
                )}
              </div>
            ),
          )}
          <p className="muted">
            Researcher keeps its research-specific summary for compact and
            refresh. Worker and Reviewer use native Pi compact after
            initialization.
          </p>
        </section>
        <section className="chart-card">
          <h3>Dashboard</h3>
          <p className="muted">
            Current server binding. Omitted settings use the built-in defaults.
          </p>
          <dl className="settings-list">
            <dt>Bind IP</dt>
            <dd>{dashboard?.bind_ip ?? "Unavailable"}</dd>
            <dt>Configured port</dt>
            <dd>
              {dashboard?.configured_port === 0
                ? "Automatic"
                : (dashboard?.configured_port ?? "Unavailable")}
            </dd>
            <dt>Current address</dt>
            <dd>
              <code>{dashboard?.address ?? "Unavailable"}</code>
            </dd>
          </dl>
        </section>
        <section className="chart-card">
          <h3>Configuration sources</h3>
          <p className="muted">
            Files used at research start. This research keeps its saved
            configuration.
          </p>
          {!research.config.sources.length && (
            <p className="muted">
              No configuration files recorded. Built-in defaults were used.
            </p>
          )}
          {research.config.sources.map((s) => (
            <div className="model-row" key={s.path}>
              <strong>{s.scope}</strong>
              <code>{s.path}</code>
              <details className="config-fingerprint">
                <summary>Recorded file fingerprint · SHA-256</summary>
                <code>{s.hash}</code>
              </details>
            </div>
          ))}
        </section>
      </div>
    </section>
  );
}
