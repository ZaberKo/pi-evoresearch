import { useCallback, useEffect, useState } from "react";
import {
  canAcceptResearcherInput,
  isResearchStopped,
} from "@evo/domain/research";
import { workerDescription } from "@evo/domain/worker";
import { timelinePosition } from "@evo/domain/population";
import { Notice } from "@/components/ui";
import { Activity } from "@/features/activity/Activity";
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
import { HistoryBar } from "./HistoryBar";
import { BootScreen, Sidebar, Topbar, pages } from "./Shell";
import { useDashboardRoute } from "./useDashboardRoute";
import { useResearchConnection } from "./useResearchConnection";
import "./app.css";

export function App() {
  const connection = useResearchConnection();
  const route = useDashboardRoute();
  const { openPage } = route;
  const openPopulation = useCallback(
    (id: string | null) => openPage("population", id),
    [openPage],
  );
  const openAgent = useCallback(
    (target: string | null) => openPage("agents", target),
    [openPage],
  );
  const [draft, setDraft] = useState("");
  const [mode, setMode] = useState<DeliveryMode>("queue");
  const [movingTimeline, setMovingTimeline] = useState(false);
  const [populationMetrics, setPopulationMetrics] =
    useState<Set<string> | null>(null);
  const {
    snapshot,
    meta,
    connected,
    liveStopped,
    historical,
    historyLoading,
    readonly,
    controlsUnavailable,
    error,
    setError,
    send,
  } = connection;
  const researcherUnavailable =
    controlsUnavailable ||
    Boolean(snapshot && !canAcceptResearcherInput(snapshot.research));
  useEffect(() => {
    if (researcherUnavailable && draft) setDraft("");
  }, [researcherUnavailable, draft]);
  if (!snapshot) return <BootScreen error={error} />;
  const { research } = snapshot;
  const stopped = isResearchStopped(research);
  const viewerOnly = Boolean(meta?.read_only);
  const connectionLabel = connected
    ? liveStopped
      ? "Saved research · read only"
      : viewerOnly
        ? "Read-only viewer"
        : "Connected"
    : "Reconnecting…";
  const page = route.page;
  return (
    <div
      className="app-shell"
      data-recorded={historical || stopped || undefined}
    >
      <Sidebar
        route={route}
        unread={snapshot.messages.some((m) => !m.acknowledged_at)}
        connectionLabel={connectionLabel}
        connected={connected}
        researchId={meta?.research_id ?? research.research_id}
        historical={historical}
      />
      <main
        className={page === "agents" ? "main agents-workspace" : "main"}
        data-page={page}
      >
        <Topbar
          snapshot={snapshot}
          pageTitle={pages.find((p) => p.id === page)!.title}
          readonly={readonly}
          onCommand={(name) => void send(name)}
        />
        <div className={page === "agents" ? "page page-agents" : "page"}>
          <div className="page-notices">
            {error && (
              <Notice tone="danger" role="alert" onDismiss={() => setError("")}>
                {error}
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
              <ResearchStats snapshot={snapshot} historical={historical} />
            </>
          )}
          <div className="workspace-content" aria-busy={historyLoading}>
            {page === "agents" && (
              <Agents
                snapshot={snapshot}
                selected={route.agentTarget}
                onSelect={openAgent}
                readonly={readonly}
                historical={historical}
                navigating={historyLoading || movingTimeline}
              >
                <ResearcherComposer
                  text={draft}
                  onTextChange={setDraft}
                  mode={mode}
                  onModeChange={setMode}
                  readonly={readonly}
                  research={research}
                  viewerOnly={viewerOnly}
                  onSend={send}
                  onError={setError}
                />
              </Agents>
            )}
            {page === "population" && (
              <PopulationPage
                historical={historical}
                refreshForSearch={connection.refreshPopulation}
                selectedMetrics={populationMetrics}
                onMetricsChange={setPopulationMetrics}
                snapshot={snapshot}
                selected={route.selectedWorker}
                readonly={readonly}
                pendingCount={historical ? 0 : connection.pendingCount}
                onDismissPending={connection.clearPending}
                onSelect={openPopulation}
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
                onOpenAgent={openAgent}
              />
            )}
            {page === "results" && (
              <Results snapshot={snapshot} onSelect={openPopulation} />
            )}
            {page === "activity" && (
              <Activity snapshot={snapshot} onOpenAgent={openAgent} />
            )}
            {page === "settings" && (
              <Settings snapshot={snapshot} dashboard={meta?.dashboard} />
            )}
          </div>
        </div>
        <HistoryBar
          onNavigationChange={setMovingTimeline}
          shownSeq={timelinePosition(snapshot)}
          cursor={connection.cursor}
          latest={connection.latest}
          loading={historyLoading}
          historyError={connection.historyError}
          retryable={connection.historyRetryable}
          onSeek={connection.seek}
          onRetry={connection.retryHistory}
          onLive={connection.returnToLive}
        />
      </main>
    </div>
  );
}
