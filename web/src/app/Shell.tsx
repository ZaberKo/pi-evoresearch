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

export function BrandMark() {
  return (
    <span className="brand-mark" aria-hidden>
      <svg
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      >
        <path d="M6 18 12 12l6-6M12 12l6 5" />
        <circle cx="6" cy="18" r="2.2" fill="currentColor" stroke="none" />
        <circle cx="12" cy="12" r="2.2" fill="currentColor" stroke="none" />
        <circle cx="18" cy="6" r="2.2" fill="currentColor" stroke="none" />
        <circle cx="18" cy="17" r="2.2" fill="currentColor" stroke="none" />
      </svg>
    </span>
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
  const rebuilding = ["starting", "refresh_pending"].includes(
    research.researcher_status,
  );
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
              {research.pause_reason === "budget" ? " · budget reached" : ""}
              {research.pause_reason === "researcher_failed"
                ? " · Researcher failed"
                : ""}
            </>
          }
        />
        <Button
          disabled={readonly}
          icon={running || rebuilding ? Pause : failed ? RotateCcw : Play}
          title={
            readonly
              ? "Controls are unavailable in this view"
              : !running && rebuilding
                ? "Keep research paused after initialization. Researcher rebuilding and accepted Workers continue."
                : failed
                  ? "Rebuild the Researcher and resume research after initialization; failed Workers are not restarted"
                  : running
                    ? "Pause new proposals. Accepted and queued Workers continue; Researcher conversations remain active."
                    : "Allow new proposals again. Existing Workers are not restarted."
          }
          onClick={() => onCommand(running || rebuilding ? "pause" : "resume")}
        >
          {running ? "Pause" : rebuilding ? "Keep paused" : "Resume"}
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
        {error
          ? "Connection needs attention"
          : "Opening your research workspace"}
      </h1>
      <p>{error || "Reading the persisted research state…"}</p>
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
