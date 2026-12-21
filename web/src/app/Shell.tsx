import {
  Activity,
  ChartLine,
  ChevronRight,
  FlaskConical,
  GitFork,
  Moon,
  Network,
  Pause,
  Play,
  RotateCcw,
  Settings2,
  Sun,
  type LucideIcon,
} from "lucide-react";
import { Link } from "react-router-dom";
import clsx from "clsx";
import type { Snapshot } from "@evo/protocol";
import { Button, IconButton, StatusBadge, StatusDot } from "@/components/ui";
import { useTheme } from "@/theme/theme";
import type { Page, useDashboardRoute } from "./useDashboardRoute";

export const pages: readonly {
  id: Page;
  title: string;
  icon: LucideIcon;
}[] = [
  { id: "agents", title: "Agents", icon: Network },
  { id: "population", title: "Population", icon: GitFork },
  { id: "results", title: "Results", icon: ChartLine },
  { id: "activity", title: "Activity", icon: Activity },
  { id: "settings", title: "Settings", icon: Settings2 },
];

/**
 * Pythagoras tree on the Kepler triangle: the green lineage and the grey
 * branches grown from it. Construction and usage: docs/cn/brand.md.
 */
export function BrandMark() {
  return (
    <svg className="brand-mark" viewBox="0 0 48 48" aria-hidden>
      <path
        className="brand-mark-branches"
        d="M15.8 32.61L21.3 25.62L14.31 20.12L8.81 27.11ZM8.81 27.11L7.51 21.77L2.17 23.07L3.47 28.41ZM7.51 21.77L14.31 20.12L12.66 13.33L5.86 14.98ZM28.29 16.73L35.09 15.08L33.43 8.28L26.64 9.93ZM26.64 9.93L28.43 6L24.5 4.21L22.71 8.14ZM28.43 6L33.43 8.28L35.72 3.28L30.71 1Z"
      />
      <path
        className="brand-mark-lineage"
        d="M15.8 47L30.19 47L30.19 32.61L15.8 32.61ZM21.3 25.62L30.19 32.61L37.18 23.72L28.29 16.73ZM35.09 15.08L37.18 23.72L45.83 21.62L43.73 12.98Z"
      />
    </svg>
  );
}

export function Sidebar({
  route,
  unread,
  connectionLabel,
  connected,
  researchId,
  historical,
}: {
  route: ReturnType<typeof useDashboardRoute>;
  unread: boolean;
  connectionLabel: string;
  connected: boolean;
  researchId: string;
  historical: boolean;
}) {
  const [theme, setTheme] = useTheme();
  const next = theme === "dark" ? "light" : "dark";
  return (
    <aside className="sidebar">
      <Link className="brand" to={route.hrefFor("agents")}>
        <BrandMark />
        <span>
          evo<span className="brand-light">research</span>
        </span>
      </Link>
      <p className="nav-caption">Research workspace</p>
      <nav aria-label="Dashboard pages">
        {pages.map(({ id, title, icon: Icon }) => (
          <Link
            key={id}
            to={route.hrefFor(id)}
            className={clsx("nav-link", route.page === id && "active")}
            aria-current={route.page === id ? "page" : undefined}
            title={title}
          >
            <Icon aria-hidden />
            <span className="nav-label">{title}</span>
            {id === "agents" && unread && (
              <i className="nav-unread" aria-label="Pending messages" />
            )}
          </Link>
        ))}
      </nav>
      <div className="sidebar-bottom">
        <div className="connection-card">
          <span className="connection-card-label">Research ID</span>
          <code className="connection-research-id" title={researchId}>
            {researchId}
          </code>
          <div className="connection-card-meta">
            <span className="connection-status">
              <StatusDot status={connected ? "completed" : "waiting"} />
              <span>{connectionLabel}</span>
            </span>
            {historical && <span className="connection-history">History</span>}
          </div>
        </div>
        <div className="sidebar-footer">
          <span>Theme</span>
          <IconButton
            icon={theme === "dark" ? Sun : Moon}
            size="sm"
            label={`Switch to ${next} theme`}
            onClick={() => setTheme(next)}
          />
        </div>
      </div>
    </aside>
  );
}

export function Topbar({
  snapshot,
  pageTitle,
  readonly,
  onCommand,
}: {
  snapshot: Snapshot;
  pageTitle: string;
  readonly: boolean;
  onCommand: (name: "pause" | "resume") => void;
}) {
  const { research } = snapshot;
  const failed = research.researcher_status === "failed";
  const running = research.status === "running";
  const status = research.status;
  return (
    <header className="topbar">
      <div>
        <div className="breadcrumbs">
          <FlaskConical aria-hidden />
          Research
          <ChevronRight aria-hidden />
          <strong>{pageTitle}</strong>
        </div>
        <h1 title={snapshot.task.title}>{snapshot.task.title}</h1>
      </div>
      <div className="run-controls">
        <StatusBadge
          large
          status={status}
          className="research-status"
          label={
            <>
              {status}
              {research.pause_reason === "researcher_error"
                ? " · Researcher error"
                : ""}
            </>
          }
        />
        <Button
          disabled={readonly}
          icon={running ? Pause : failed ? RotateCcw : Play}
          title={
            readonly
              ? "Unavailable in this view"
              : failed
                ? "Restart the Researcher from its saved conversation and resume all Agents"
                : running
                  ? "Stop new model requests. Running requests, tools and experiments still finish."
                  : "Resume all Agents and retry failed API requests."
          }
          onClick={() => onCommand(running ? "pause" : "resume")}
        >
          {running ? "Pause" : "Resume"}
        </Button>
      </div>
    </header>
  );
}

export function BootScreen({ error }: { error: string }) {
  return (
    <div className="boot">
      <BrandMark />
      <p className="eyebrow">EvoResearch</p>
      <h1>
        {error ? "Can’t reach the research" : "Opening your research workspace"}
      </h1>
      <p>{error || "Loading research state…"}</p>
      {error ? (
        <Button
          variant="primary"
          icon={RotateCcw}
          onClick={() => location.reload()}
        >
          Reconnect
        </Button>
      ) : (
        <span
          className="boot-spinner"
          role="progressbar"
          aria-label="Loading"
        />
      )}
    </div>
  );
}
