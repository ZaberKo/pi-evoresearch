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
import { Card, SectionHeading } from "@/components/ui";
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
  const roles = Object.entries(research.config.effective.roles);
  return (
    <section>
      <SectionHeading
        eyebrow="Task & framework"
        title="Run settings"
        description="Research settings were captured at start. Dashboard settings describe the current server."
      />
      <div className="settings-grid">
        <SettingsCard
          icon={Gauge}
          title="Task limits"
          description="Worker capacity limits new launches; proposal and time budgets pause new proposals."
        >
          <Rows
            rows={[
              [
                "Active workers",
                research.limits.max_concurrent_workers ?? "Unlimited",
              ],
              [
                "Parallel evaluations",
                <>
                  {research.limits.max_parallel_evaluations ??
                    research.limits.max_concurrent_workers ??
                    "Unlimited"}
                  {research.limits.max_parallel_evaluations === null && (
                    <small> (from Worker limit)</small>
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
        </SettingsCard>
        <SettingsCard icon={Cpu} title="LLM scheduling">
          <Rows
            rows={[
              [
                "Research request limit",
                research.config.effective.llm.max_concurrent_requests ??
                  "Unlimited",
              ],
              [
                "Request timeout",
                research.config.effective.llm.request_timeout_seconds + "s",
              ],
            ]}
          />
          <h4 className="settings-subheading">
            Pi defaults captured at research start
          </h4>
          <Rows
            className="model-settings captured-model"
            rows={[
              [
                "Model",
                <code>{defaults.model ?? "No default model recorded"}</code>,
              ],
              [
                "Thinking level",
                defaults.thinkingLevel ?? "No preference recorded",
              ],
            ]}
          />
          <h4 className="settings-subheading">Configured model preferences</h4>
          {roles.map(([role, config]) => (
            <div className="model-row" key={role}>
              <strong>{role}</strong>
              <Rows
                className="model-settings"
                rows={[
                  [
                    "Model",
                    <>
                      <code>
                        {config.model ?? defaults.model ?? "No model recorded"}
                      </code>
                      {!config.model && (
                        <small>Inherited from captured Pi defaults</small>
                      )}
                    </>,
                  ],
                  [
                    "Thinking level",
                    <>
                      {config.thinkingLevel ??
                        defaults.thinkingLevel ??
                        "No preference recorded"}
                      {!config.thinkingLevel && (
                        <small>Inherited from captured Pi defaults</small>
                      )}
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
          description="Each role inherits Pi settings. Empty overrides keep Pi's configuration, including per-model settings."
        >
          {roles.map(([role, config]) => (
            <div className="model-row" key={role}>
              <strong>{role}</strong>
              <JsonCode
                text={JSON.stringify(config.compaction ?? {}, null, 2)}
              />
              {role === "worker" && (
                <p className="muted">
                  Parent-session summary budget:{" "}
                  {config.inheritance_summary_tokens} tokens
                </p>
              )}
            </div>
          ))}
          <p className="muted settings-footnote">
            Researcher keeps its research-specific summary for compact and
            refresh. Worker and Reviewer use native Pi compact after
            initialization.
          </p>
        </SettingsCard>
        <SettingsCard
          icon={MonitorCog}
          title="Dashboard"
          description="Settings read when Pi attached. Detach and attach again to apply file changes."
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
                dashboard?.basic_auth
                  ? "Enabled · token also required"
                  : "Disabled",
              ],
            ]}
          />
        </SettingsCard>
        <SettingsCard
          icon={FileCog}
          title="Configuration sources"
          description="Files and fingerprints captured at research start. Dashboard file changes do not overwrite this snapshot."
        >
          {!research.config.sources.length && (
            <p className="muted">
              No configuration files recorded. Built-in defaults were used.
            </p>
          )}
          {research.config.sources.map((s) => (
            <div className="model-row" key={s.path}>
              <strong>{s.scope}</strong>
              <code className="source-path">{s.path}</code>
              <details className="config-fingerprint disclosure">
                <summary>Recorded file fingerprint · SHA-256</summary>
                <code>{s.hash}</code>
              </details>
            </div>
          ))}
        </SettingsCard>
      </div>
    </section>
  );
}
