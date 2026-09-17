export type Json =
  | null
  | boolean
  | number
  | string
  | Json[]
  | { [key: string]: Json };
export type Role = "researcher" | "worker" | "reviewer";
export const WORKER_STATUSES = [
  "queued",
  "running",
  "reviewing",
  "evaluating",
  "completed",
  "failed",
  "needs_decision",
] as const;
export type WorkerStatus = (typeof WORKER_STATUSES)[number];
export type ResearchStatus = "running" | "pausing" | "paused";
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
  max_workers: number | null;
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
  goal: string;
  primary: Objective[];
  auxiliary: Observation[];
  limits: TaskLimits;
}
export interface RoleConfig {
  model?: string;
  thinking?: string;
}
export interface FrameworkConfig {
  llm: { max_concurrent_requests: number; request_timeout_seconds: number };
  roles: Record<Role, RoleConfig>;
  context: {
    researcher: {
      compact_at: number;
      summary_tokens: number;
      keep_recent_tokens: number;
    };
    worker_inheritance: { summary_tokens: number };
  };
}
export interface ResolvedConfig {
  effective: FrameworkConfig;
  global_limit: number;
  research_limit: number | null;
  sources: { path: string; hash: string; scope: "global" | "project" }[];
}
export interface SessionRef {
  path: string;
  session_id: string;
  leaf_id: string | null;
  branch_hash: string;
}
export interface DispatchSource {
  session: SessionRef | null;
  state_seq: number;
  assignment_hash: string;
  config: FrameworkConfig;
}
export interface Baseline {
  branch: string;
  commit: string;
  directory: string;
  report_path: string;
  metrics: Metrics;
  selected_runs: number[];
}
export interface Research {
  research_id: string;
  directory: string;
  task: TaskSpec;
  baseline: Baseline;
  config: ResolvedConfig;
  status: ResearchStatus;
  pause_reason: "user" | "budget" | null;
  created_at: number;
  state_seq: number;
  accepted_proposals: number;
  researcher_epoch: number;
  researcher_session: SessionRef | null;
  researcher_status: string;
  limits: TaskLimits;
  address: string | null;
  instance_id: string | null;
  owner_pid: number | null;
  owner_start: string | null;
  last_error: string | null;
  /** Last attached Pi model/thinking; kept separate from explicit role choices. */
  launch_defaults?: RoleConfig;
  role_models?: Record<
    string,
    {
      role: Role;
      worker_id?: string;
      epoch: number;
      model: string | null;
      thinking: string | null;
    }
  >;
}
export interface Metrics {
  primary: Record<string, number>;
  auxiliary: Record<string, Json>;
}
export interface Worker {
  worker_id: string;
  research_id: string;
  parent_worker_id: string | null;
  parent_commit: string;
  status: WorkerStatus;
  assignment: string;
  assignment_hash: string;
  assignment_title: string;
  worktree: string;
  branch: string;
  record_directory: string;
  created_at: number;
  completed_at: number | null;
  completed_seq: number | null;
  final_commit: string | null;
  candidate_commit: string | null;
  /** Code approved by the latest review; null while review is pending or unsuccessful. */
  code_hash: string | null;
  report_path: string | null;
  metrics: Metrics | null;
  session: SessionRef | null;
  source: DispatchSource;
  error: string | null;
  runner_token: string;
}
export interface Review {
  review_id: string;
  research_id: string;
  worker_id: string;
  candidate_commit: string;
  code_hash: string;
  verdict: "pass" | "repair_required" | "needs_decision";
  /** Reviewer's Markdown findings following the verdict line. */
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
  candidate_commit: string;
  code_hash: string;
  command: string;
  status: "starting" | "running" | "succeeded" | "failed" | "unknown";
  created_at: number;
  ended_at: number | null;
  pid: number | null;
  process_start: string | null;
  exit_code: number | null;
  metrics: Metrics | null;
  log_path: string;
  error: string | null;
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
export interface ResearchEvent {
  research_id: string;
  seq: number;
  type: string;
  created_at: number;
  effects: {
    research?: Partial<Research>;
    worker?: Worker;
    review?: Review;
    evaluation?: Evaluation;
    message?: InboxMessage;
  };
}
export interface Snapshot {
  /** Live-only admission order; omitted from fixed-sequence history. */
  evaluation_queue?: string[];
  research: Research;
  workers: Worker[];
  reviews: Review[];
  evaluations: Evaluation[];
  messages: InboxMessage[];
  as_of_seq: number;
  llm: { active: number | null; queued: number | null; limit: number };
}
export interface ListFilters {
  status?: WorkerStatus[];
  parent_worker_id?: string | null;
  ancestor_worker_id?: string;
  text?: string;
  primary?: {
    key: string;
    op: "lt" | "lte" | "eq" | "gte" | "gt";
    value: number;
  }[];
}
export interface ListSort {
  field: "created_at" | "completed_at" | "primary";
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
  "failed",
  "needs_decision",
]);
export const PROTOCOL_VERSION = 1;

export interface SessionLogPage {
  entries: unknown[];
  total: number;
  next_before: number | null;
  path: string | null;
  system_prompt: string | null;
}
