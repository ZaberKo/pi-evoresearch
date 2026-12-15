import {
  Cpu,
  FileCog,
  Gauge,
  Layers,
  MonitorCog,
  type LucideIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import type { Snapshot } from "@evo/protocol";
import { JsonCode } from "@/components/JsonCode";
import { Card, DisclosureSummary, SectionHeading } from "@/components/ui";
import { duration } from "@/lib/model";
import type { Meta } from "@/app/useResearchConnection";
import "./settings.css";

function Rows({
  className,
  rows,
}: {
  className?: string;
  rows: [label: string, value: ReactNode][];
}) {
  return (
    <dl className={`kv settings-list ${className ?? ""}`}>
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

function SettingsCard({
  icon,
  title,
  description,
  children,
}: {
  icon: LucideIcon;
  title: string;
  description?: string;
  children: ReactNode;
}) {
  return (
    <Card
      className="chart-card settings-card"
      icon={icon}
      title={title}
      description={description}
    >
      {children}
    </Card>
  );
}

export function Settings({
  snapshot,
  dashboard,
}: {
  snapshot: Snapshot;
  dashboard?: Meta["dashboard"];
}) {
  const { research } = snapshot;
  const defaults = research.config.pi_model_defaults;
  const retention = research.config.effective.worktree_gc;
  const roles = Object.entries(research.config.effective.roles);
  return (
    <section>
      <SectionHeading
        eyebrow="Configuration"
        title="Settings"
        description="Captured when this research started. Dashboard shows the current server."
      />
      <div className="settings-grid">
        <SettingsCard
          icon={Gauge}
          title="Task limits"
          description="From the task file. Limits apply when launching new Workers."
        >
          <Rows
            rows={[
              [
                "Concurrent Workers",
                research.limits.max_concurrent_workers ?? "Unlimited",
              ],
              [
                "Parallel experiments",
                <>
                  {research.limits.max_parallel_evaluations ??
                    research.limits.max_concurrent_workers ??
                    "Unlimited"}
                  {research.limits.max_parallel_evaluations === null && (
                    <small>Same as Worker limit</small>
                  )}
                </>,
              ],
              [
                "Worker launches",
                research.worker_launches +
                  " / " +
                  (research.limits.max_proposals ?? "Unlimited"),
              ],
              [
                "Wall-time budget",
                research.limits.max_walltime
                  ? duration(research.limits.max_walltime * 1000)
                  : "Unlimited",
              ],
              ["Researcher refreshes", research.researcher_refresh_count],
              ["Task file", <code>{snapshot.task.path}</code>],
              ["Repository", <code>{snapshot.task.repo}</code>],
              ["Baseline branch", <code>{snapshot.task.base_branch}</code>],
            ]}
          />
          <h4 className="settings-subheading">Worker worktrees</h4>
          <Rows
            rows={
              retention?.enabled
                ? [["Keep most recent", retention.keep_last]]
                : [["Automatic cleanup", "Disabled"]]
            }
          />
          {retention?.enabled && (
            <p className="muted settings-footnote">
              Only finished Workers with clean worktrees count toward this
              limit.
            </p>
          )}
        </SettingsCard>
        <SettingsCard icon={Cpu} title="LLM scheduling">
          <Rows
            rows={[
              [
                "Concurrent requests",
                research.config.effective.llm.max_concurrent_requests ??
                  "Unlimited",
              ],
              [
                "Request timeout",
                research.config.effective.llm.request_timeout_seconds + "s",
              ],
            ]}
          />
          <h4 className="settings-subheading">Pi defaults</h4>
          <Rows
            className="model-settings captured-model"
            rows={[
              [
                "Model",
                defaults.model ? <code>{defaults.model}</code> : "Not set",
              ],
              ["Thinking level", defaults.thinkingLevel ?? "Not set"],
            ]}
          />
          <h4 className="settings-subheading">Per role</h4>
          {roles.map(([role, config]) => (
            <div className="model-row" key={role}>
              <strong>{role}</strong>
              <Rows
                className="model-settings"
                rows={[
                  [
                    "Model",
                    <>
                      {config.model || defaults.model ? (
                        <code>{config.model ?? defaults.model}</code>
                      ) : (
                        "Not set"
                      )}
                      {!config.model && <small>From Pi defaults</small>}
                    </>,
                  ],
                  [
                    "Thinking level",
                    <>
                      {config.thinkingLevel ??
                        defaults.thinkingLevel ??
                        "Not set"}
                      {!config.thinkingLevel && <small>From Pi defaults</small>}
                    </>,
                  ],
                ]}
              />
            </div>
          ))}
        </SettingsCard>
        <SettingsCard
          icon={Layers}
          title="Compaction overrides"
          description="Empty means the role uses Pi’s own compaction settings."
        >
          {roles.map(([role, config]) => (
            <div className="model-row" key={role}>
              <strong>{role}</strong>
              <JsonCode
                text={JSON.stringify(config.compaction ?? {}, null, 2)}
              />
            </div>
          ))}
          <p className="muted settings-footnote">
            The Researcher compacts and refreshes with a research-specific
            summary. Workers and Reviewers use Pi’s standard compaction. Summary
            length is capped by each model’s output limit.
          </p>
        </SettingsCard>
        <SettingsCard
          icon={MonitorCog}
          title="Dashboard"
          description="Read when Pi attached. Reattach to apply config changes."
        >
          <Rows
            rows={[
              ["Bind host", dashboard?.bind_host ?? "Unavailable"],
              [
                "Configured port",
                dashboard?.configured_port === 0
                  ? "Automatic"
                  : (dashboard?.configured_port ?? "Unavailable"),
              ],
              [
                "Current address",
                <code>{dashboard?.address ?? "Unavailable"}</code>,
              ],
              [
                "TLS certificate",
                dashboard?.tls === "configured"
                  ? "Configured"
                  : dashboard?.tls === "self-signed"
                    ? "Automatic self-signed"
                    : "Unavailable",
              ],
              [
                "Basic authentication",
                dashboard?.basic_auth ? "Enabled, with token" : "Disabled",
              ],
            ]}
          />
        </SettingsCard>
        <SettingsCard
          icon={FileCog}
          title="Configuration sources"
          description="Config files read when the research started."
        >
          {!research.config.sources.length && (
            <p className="muted">No config files. Built-in defaults apply.</p>
          )}
          {research.config.sources.map((s) => (
            <div className="model-row" key={s.path}>
              <strong>{s.scope}</strong>
              <code className="source-path">{s.path}</code>
              <details className="config-fingerprint disclosure">
                <DisclosureSummary>SHA-256</DisclosureSummary>
                <code>{s.hash}</code>
              </details>
            </div>
          ))}
        </SettingsCard>
      </div>
    </section>
  );
}
