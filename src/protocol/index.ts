import type { CompactionSettings } from "@earendil-works/pi-coding-agent";

export type Json =
  null | boolean | number | string | Json[] | { [key: string]: Json };
export type Role = "researcher" | "worker" | "reviewer";
export const WORKER_STATUSES = [
  "queued",
  "running",
  "reviewing",
  "evaluating",
  "completed",
  "abandoned",
  "cancelled",
  "cancelling",
  "api_error",
  "failed",
  "interrupted",
] as const;
export type WorkerStatus = (typeof WORKER_STATUSES)[number];
export type ResearchStatus = "running" | "paused" | "stopped";
export type ResearcherStatus =
  "starting" | "running" | "idle" | "api_error" | "failed" | "stopped";
export interface Objective {
  key: string;
  direction: "min" | "max";
  description: string;
}
export interface Observation {
  key: string;
  description: string;
  /** Present for every numeric observation; never used for acceptance or ranking. */
  direction?: "min" | "max";
}
export interface TaskLimits {
  max_concurrent_workers: number | null;
  max_proposals: number | null;
  /** Normalized elapsed seconds; task YAML also accepts duration strings. */
  max_walltime: number | null;
  max_parallel_evaluations: number | null;
  evaluation_timeout_seconds: number | null;
}
export interface TaskSpec {
  path: string;
  raw: string;
  /** Frozen Research spec; prose is never interpreted as executable policy. */
  spec: {
    path: string;
    raw: string;
    metrics_schema: Record<string, unknown>;
    result_schema: Record<string, unknown>;
  };
  hash: string;
  comparison_hash: string;
  repo: string;
  base_branch: string;
  title: string;
  primary: Objective[];
  auxiliary: Observation[];
  limits: TaskLimits;
}
export interface RoleConfig {
  model?: string;
  thinkingLevel?: string;
  compaction?: CompactionSettings;
}
/** Public settings; credentials are never part of a Research or its history. */
export interface DashboardSettings {
  host: string;
  port: number;
  tls: { cert_path: string; key_path: string } | null;
}
/** Attachment-local configuration, retained only in the frontend Pi process. */
export interface DashboardConfig extends DashboardSettings {
  strict_host_check?: boolean;
  basic_auth: { username: string; password: string } | null;
}
export interface FrameworkConfig {
  worktree_gc: { enabled: boolean; keep_last: number };
  dashboard: DashboardSettings;
  llm: {
    /** null disables the per-Research concurrency limit. */
    max_concurrent_requests: number | null;
    request_timeout_seconds: number;
  };
  roles: Record<Role, RoleConfig>;
}
export interface ResolvedConfig {
  effective: FrameworkConfig;
  pi_model_defaults: Pick<RoleConfig, "model" | "thinkingLevel">;
  sources: { path: string; hash: string; scope: "global" | "project" }[];
}
export interface SessionRef {
  file_path: string;
  session_id: string;
  /** Current context branch; it may point behind the end of history. */
  leaf_id: string | null;
  /** Last persisted native entry included in Full History. */
  last_entry_id: string | null;
  branch_hash: string;
}

export function sessionRevision(ref: SessionRef | null | undefined): string {
  return JSON.stringify(
    ref
      ? [
          ref.session_id,
          ref.file_path,
          ref.leaf_id,
          ref.last_entry_id,
          ref.branch_hash,
        ]
      : null,
  );
}

export interface ResearchDocument {
  file_path: string;
  content: string;
}
export interface Baseline {
  commit: string;
  directory: string;
  result: ExperimentResult;
}
export interface RecordedError<Source extends string> {
  source: Source;
  operation: string;
  occurred_at: string;
  message: string;
}
export type ResearchError = RecordedError<"researcher" | "supervisor">;
export type WorkerError = RecordedError<"worker" | "reviewer" | "supervisor">;
export interface Research {
  research_id: string;
  directory: string;
  research_instructions: ResearchDocument;
  research_specification: ResearchDocument;
  baseline: Baseline;
  config: ResolvedConfig;
  status: ResearchStatus;
  /** Retained after stop as part of this research's saved state. */
  pause_reason: "user" | "researcher_error" | null;
  created_at: number;
  state_version: number;
  worker_launches: number;
  /** Successfully initialized explicit refreshes within this Research; starts at zero. */
  researcher_refresh_count: number;
  /** User input supplied at start, when present. */
  startup_input?: string;
  researcher_session: SessionRef | null;
  researcher_status: ResearcherStatus;
  limits: TaskLimits;
  supervisor_url: string | null;
  supervisor_instance_id: string | null;
  supervisor_pid: number | null;
  supervisor_start_identity: string | null;
  last_error: ResearchError | null;
}

export interface Metrics {
  primary: Record<string, number>;
  auxiliary: Record<string, Json>;
}
export type WorkerAssignment = ResearchDocument;
/** Canonical aggregate: numeric means, other auxiliaries as per-run value lists. */
export interface ExperimentResult extends Metrics {
  selected_runs: number[];
}
export interface Worker {
  worker_id: string;
  research_id: string;
  parent_worker_id: string | null;
  parent_commit: string;
  status: WorkerStatus;
  description: string;
  assignment: WorkerAssignment;
  worktree_path: string;
  branch: string;
  experiment_path: string;
  created_at: number;
  finished_at: number | null;
  final_commit: string | null;
  report: ResearchDocument | null;
  /** Validated aggregate and its selected run numbers; null before completion. */
  result: ExperimentResult | null;
  session: SessionRef | null;
  researcher_session_snapshot: SessionRef | null;
  last_error: WorkerError | null;
  /** Present only after the Researcher requests cancellation. */
  cancellation?: { reason: string; requested_at: number };
}
export type ReviewStatus =
  "running" | "api_error" | "completed" | "failed" | "interrupted";
export interface Review {
  status: ReviewStatus;
  finished_at: number | null;
  last_error: WorkerError | null;
  review_id: string;
  reviewer_id: string;
  decision: "approved" | "changes_requested" | null;
  research_id: string;
  worker_id: string;
  reviewed_commit: string;
  /** Final Reviewer response, preserved as free-form Markdown. */
  feedback: string;
  session: SessionRef | null;
  created_at: number;
}
export interface Evaluation {
  evaluation_id: string;
  research_id: string;
  worker_id: string;
  run_number: number;
  output_directory: string;
  /** Commit approved by the Reviewer for this measurement. */
  code_commit: string;
  output_commit: string | null;
  archive_error: string | null;
  command: string;
  status: "starting" | "running" | "succeeded" | "failed" | "unknown";
  created_at: number;
  finished_at: number | null;
  pid: number | null;
  process_start_identity: string | null;
  exit_code: number | null;
  metrics: Metrics | null;
  log_path: string;
  error: string | null;
}
/** Returned by complete_worker once the result is recorded. */
export interface CompletionRecord {
  worker_id: string;
  branch: string;
  worktree_path: string;
  experiment_path: string;
  final_commit: string;
  report_path: string;
  status: "completed" | "abandoned";
  result_path: string | null;
  result: ExperimentResult | null;
}

/** Explicit agent-facing contracts; never spread an internal Worker into a tool response. */
export interface WorkerSummary {
  worker_id: string;
  parent_worker_id: string | null;
  description: string;
  status: WorkerStatus;
  created_at: number;
  finished_at: number | null;
  result: ExperimentResult | null;
}
export interface WorkerList {
  workers: WorkerSummary[];
  total_workers: number;
  next_cursor: string | null;
}
export interface WorkerDetails {
  worker_id: string;
  description: string;
  status: WorkerStatus;
  /** Oldest ancestor Worker first, direct parent last; excludes baseline and self. */
  ancestor_ids: string[];
  parent_commit: string;
  /** Git HEAD observed during this query; null if the worktree is unavailable. */
  current_commit: string | null;
  /** Fixed delivery commit, including the generated result and report. */
  final_commit: string | null;
  branch: string;
  worktree: string | null;
  experiment: string | null;
  /** Git object name after delivery, otherwise a path in the live checkout. */
  assignment: string | null;
  report: string | null;
  result: ExperimentResult | null;
  latest_run: { run_number: number; status: Evaluation["status"] } | null;
  /** Archive lookup for every allocated run, including runs discarded by rollback. */
  runs: Pick<
    Evaluation,
    "run_number" | "status" | "code_commit" | "output_commit" | "archive_error"
  >[];
  cancellation?: Worker["cancellation"];
  /** May describe an already repaired problem; status is authoritative. */
  last_error: WorkerError | null;
}
export interface InboxMessage {
  message_id: string;
  research_id: string;
  role: Role;
  worker_id: string | null;
  kind: string;
  text: string;
  mode: "queue" | "steer";
  created_at: number;
  acknowledged_at: number | null;
  metadata?: Record<string, Json>;
}
/** Paths are arrays so dots, quotes and slashes in experiment keys remain literal. */
export type JsonChange =
  | { operation: "set"; path: string[]; value: Json }
  | { operation: "remove"; path: string[] };
export interface EntityChanges {
  entity_id: string;
  changes: JsonChange[];
}
export interface ResearchEvent {
  research_id: string;
  seq: number;
  type: string;
  created_at: number;
  effects: {
    research?: EntityChanges;
    worker?: EntityChanges;
    review?: EntityChanges;
    evaluation?: EntityChanges;
    message?: EntityChanges;
    /** Published accounting prefix for an attempt that cannot replace role context. */
    usage_session?: SessionRef;
  };
}
export interface ResearchUsage {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
  total_tokens: number;
  /** Cache-read / all input tokens, in [0, 1]; null before any recorded input. */
  cache_hit_rate: number | null;
  incomplete: boolean;
}
export interface PopulationRecords {
  workers: Worker[];
  reviews: Review[];
  evaluations: Evaluation[];
}

export interface ResearchTimelineSegment {
  research_id: string;
  /** Number of recorded events in the preceding segments. */
  after_seq: number;
  started_at: number;
  elapsed_before: number;
  estimated_before?: boolean;
}

export interface PriorResearchTotals {
  elapsed: number;
  estimated: boolean;
  usage: ResearchUsage;
}

export interface Snapshot extends PopulationRecords {
  /** Final totals of preceding research segments. */
  prior?: PriorResearchTotals;
  /** Shared Dashboard history across the stopped ancestors and current research. */
  timeline?: readonly ResearchTimelineSegment[];
  /** Dashboard replay position across the timeline; as_of_seq is always local. */
  timeline_event?: number;
  /** Derived from existing event/run records, not a second persisted clock. */
  timing: {
    recorded_at: number;
    /** For recorded frames written during crash recovery after the last activity. */
    last_activity_at?: number;
    stopped_at: number | null;
    stop_time_estimated: boolean;
  };
  /** This segment's usage, excluding prior. Before stop, recorded frames use published session prefixes. */
  usage?: ResearchUsage | null;
  /** Parsed from the frozen documents for consumers; not stored in researches. */
  task: TaskSpec;
  /** Live-only admission order; omitted from fixed-sequence history. */
  evaluation_queue?: string[];
  research: Research;
  messages: InboxMessage[];
  as_of_seq: number;
  llm: { active: number | null; queued: number | null; limit: number | null };
}
export interface SnapshotResponse extends Snapshot {
  inherited?: PopulationRecords;
}
/** Telemetry for a live snapshot the client already holds at this sequence. */
export interface SnapshotUnchanged extends Pick<
  Snapshot,
  "as_of_seq" | "llm" | "usage" | "evaluation_queue" | "prior"
> {
  unchanged: true;
  research_id: string;
}
export type SnapshotReadResponse = SnapshotResponse | SnapshotUnchanged;
/** MongoDB-style JSON conditions against the public Worker fields. */
export type ListFilters = Record<string, unknown>;
export interface ListSort {
  field: "created_at" | "finished_at" | "primary";
  key?: string;
  direction?: "asc" | "desc";
}
export interface Page<T> {
  items: T[];
  total: number;
  as_of_seq: number;
  next_cursor: string | null;
}
export interface ApiError {
  error: string;
  code: string;
}
export const TERMINAL_WORKERS: ReadonlySet<WorkerStatus> = new Set([
  "completed",
  "abandoned",
  "cancelled",
  "failed",
  "interrupted",
]);
export const NONTERMINAL_WORKER_STATUSES = WORKER_STATUSES.filter(
  (status) => !TERMINAL_WORKERS.has(status),
);

/** Limit serialized model responses, never the evidence saved in Git and SQLite. */
export const MAX_WORKER_OUTPUT_CHARS = 500_000;
export const PROTOCOL_VERSION = 4;

export interface SessionDisplay extends SessionContext {
  response_speed: {
    tokens_per_second: number;
    estimated: boolean;
    streaming: boolean;
  } | null;
}
/** Model and context facts recoverable from a saved native session branch. */
export interface SessionContext {
  model: string | null;
  model_name: string | null;
  thinking_level: string | null;
  context_usage: {
    tokens: number | null;
    contextWindow: number;
    percent: number | null;
  } | null;
}
export interface SessionLogPage {
  /** Selected session branch at the recorded entry boundary, independent of pagination. */
  model: string | null;
  display: SessionContext | null;
  entries: unknown[];
  total: number;
  next_before: number | null;
  path: string | null;
  system_prompt: string | null;
}
