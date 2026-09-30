import clsx from "clsx";
import { useState } from "react";
import { isResearchStopped } from "@evo/domain/research";
import { workerDescription } from "@evo/domain/worker";
import { Button, Notice } from "@/components/ui";
import { Activity } from "@/features/activity/Activity";
import { RecordedHistory } from "@/features/activity/RecordedHistory";
import { Agents } from "@/features/agents/Agents";
import {
  ResearcherComposer,
  type DeliveryMode,
} from "@/features/agents/ResearcherComposer";
import {
  ResearchInstructions,
  ResearchStats,
} from "@/features/overview/ResearchOverview";
import { PopulationPage } from "@/features/population/PopulationPage";
import { Results } from "@/features/results/Results";
import { Settings } from "@/features/settings/Settings";
import { BootScreen, Sidebar, Topbar, pages } from "./Shell";
import { useDashboardRoute } from "./useDashboardRoute";
import { useResearchConnection } from "./useResearchConnection";
import "./app.css";

export function App() {
  const connection = useResearchConnection();
  const route = useDashboardRoute();
  const [draft, setDraft] = useState("");
  const [mode, setMode] = useState<DeliveryMode>("queue");
  const {
    snapshot,
    meta,
    connected,
    historical,
    historyLoading,
    readonly,
    error,
    setError,
    send,
  } = connection;
  if (!snapshot) return <BootScreen error={error} />;
  const { research } = snapshot;
  const stopped = isResearchStopped(research);
  const viewerOnly = Boolean(meta?.read_only);
  const connectionLabel = connected
    ? stopped
      ? "Saved research · read only"
      : viewerOnly
        ? "Read-only viewer"
        : "Supervisor connected"
    : "Reconnecting…";
  const page = route.page;
  return (
    <div className="app-shell">
      <Sidebar
        route={route}
        unread={snapshot.messages.some((m) => !m.acknowledged_at)}
        connectionLabel={connectionLabel}
        connected={connected}
        researchId={research.research_id}
        historical={historical}
      />
      <main className="main">
        <Topbar
          snapshot={snapshot}
          pageTitle={pages.find((p) => p.id === page)!.title}
          readonly={readonly}
          onCommand={(name) => void send(name)}
        />
        <div className="page">
          <div className="page-notices">
            {error && (
              <Notice tone="danger" role="alert" onDismiss={() => setError("")}>
                {error}
              </Notice>
            )}
            {historical && (
              <Notice
                tone="info"
                action={
                  <Button size="sm" onClick={connection.returnToLive}>
                    Return to current state
                  </Button>
                }
              >
                Historical state · sequence {snapshot.as_of_seq}. Controls are
                disabled. Saved state and recorded evidence only; live queues
                and in-flight output are unavailable.
              </Notice>
            )}
            {!connected && (
              <Notice>
                Connection lost. Showing the last verified snapshot; controls
                remain disabled.
              </Notice>
            )}
          </div>
          {page === "agents" && (
            <>
              <ResearchInstructions snapshot={snapshot} />
              <ResearchStats
                snapshot={snapshot}
                historical={historical}
                loading={historyLoading}
              />
            </>
          )}
          <div
            className={clsx(
              "workspace-content",
              historyLoading && "history-loading",
            )}
            aria-busy={historyLoading}
            inert={historyLoading || undefined}
          >
            {page === "agents" && (
              <Agents
                snapshot={snapshot}
                selected={route.agentTarget}
                onSelect={(target) => route.openPage("agents", target)}
                readonly={readonly}
              >
                <ResearcherComposer
                  text={draft}
                  onTextChange={setDraft}
                  mode={mode}
                  onModeChange={setMode}
                  readonly={readonly}
                  stopped={stopped}
                  viewerOnly={viewerOnly}
                  onSend={send}
                  onError={setError}
                />
              </Agents>
            )}
            {page === "population" && (
              <PopulationPage
                snapshot={snapshot}
                selected={route.selectedWorker}
                readonly={readonly}
                pendingCount={connection.pendingCount}
                onDismissPending={connection.clearPending}
                onSelect={(id) => route.openPage("population", id)}
                onContinue={(workerId) => {
                  const worker = snapshot.workers.find(
                    (w) => w.worker_id === workerId,
                  )!;
                  setDraft(
                    "Consider continuing from worker " +
                      worker.worker_id +
                      " (" +
                      workerDescription(worker) +
                      "). ",
                  );
                  route.openPage("agents", "researcher");
                }}
                onOpenAgent={(target) => route.openPage("agents", target)}
              />
            )}
            {page === "results" && (
              <Results
                key={historical ? "history-" + connection.historyKey : "live"}
                snapshot={snapshot}
                onSelect={(id) => route.openPage("population", id)}
              />
            )}
            {page === "activity" && (
              <>
                <RecordedHistory
                  snapshot={snapshot}
                  cursor={connection.cursor}
                  latest={connection.latest}
                  historical={historical}
                  onSeek={connection.seek}
                  onLive={connection.returnToLive}
                />
                <Activity
                  snapshot={snapshot}
                  onOpenAgent={(target) => route.openPage("agents", target)}
                />
              </>
            )}
            {page === "settings" && (
              <Settings snapshot={snapshot} dashboard={meta?.dashboard} />
            )}
          </div>
        </div>
      </main>
    </div>
  );
}
