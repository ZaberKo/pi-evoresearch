import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { inside } from "../util.js";
import type {
  CompletionRecord,
  Evaluation,
  Research,
  ResearchDocument,
  Review,
  SessionRef,
  Worker,
} from "../protocol/index.js";
import { completionPaths, runPaths, workerPaths } from "../worker-paths.js";

export function localPath(root: string, file: string) {
  if (!isAbsolute(file)) return file;
  const path = relative(root, file);
  return isAbsolute(path) ? file : "./" + path.split(sep).join("/");
}
export function absolutePath(root: string, file: string) {
  return file.startsWith("./") ? resolve(root, file) : file;
}

export function sessionsRoot(database: string) {
  return join(dirname(dirname(database)), "sessions");
}
// Custom Pi sessions can live outside the managed directory (e.g. fixture seeds).
export function sessionPath(root: string, file: string) {
  return inside(root, file) ? localPath(root, file) : file;
}
export function metadataPaths(
  key: string,
  value: unknown,
  root: string,
  direction: "store" | "load",
) {
  if (!key.startsWith("researcher_context:")) return value;
  return mapSessionPath("source", value, root, direction);
}
export function mapSessionPath<T>(
  field: "session" | "source",
  value: T,
  root: string,
  direction: "store" | "load",
): T {
  if (!value || typeof value !== "object") return value;
  const ref = (value as Record<string, SessionRef>)[field];
  if (!ref?.file_path) return value;
  const map = direction === "store" ? sessionPath : absolutePath;
  return { ...value, [field]: { ...ref, file_path: map(root, ref.file_path) } };
}

export type StoredSession = Omit<SessionRef, "file_path">;
export type StoredDocument = Pick<ResearchDocument, "content">;
export type StoredResearch = Omit<
  Research,
  "directory" | "researcher_session"
> & {
  project_root: string;
  researcher_session: StoredSession | null;
};
export type StoredWorker = Omit<
  Worker,
  | "worktree_path"
  | "branch"
  | "experiment_path"
  | "assignment"
  | "report"
  | "session"
  | "researcher_session_snapshot"
> & {
  assignment: StoredDocument;
  report: StoredDocument | null;
  session: StoredSession | null;
  researcher_session_snapshot: StoredSession | null;
};
export type StoredReview = Omit<Review, "session"> & {
  session: StoredSession | null;
};
export type StoredEvaluation = Omit<
  Evaluation,
  "output_directory" | "log_path"
>;

export function storedSession(ref: SessionRef | null) {
  if (!ref) return null;
  const { file_path: _, ...boundary } = ref;
  return boundary;
}

export function storedResearch(
  r: Research,
  root = dirname(r.baseline.directory),
): StoredResearch {
  const { directory: _, ...fields } = r;
  const document = (d: ResearchDocument) => ({
    ...d,
    file_path: localPath(root, d.file_path),
  });
  return {
    ...fields,
    project_root: root,
    baseline: {
      ...r.baseline,
      directory: relative(root, r.baseline.directory),
    },
    research_instructions: document(r.research_instructions),
    research_specification: document(r.research_specification),
    config: mapSources(r.config, root, localPath),
    researcher_session: storedSession(r.researcher_session),
  };
}

function mapSources(
  config: Research["config"],
  root: string,
  map: typeof localPath,
) {
  return { ...config, sources: sourcePaths(config.sources, root, map) };
}

export function sourcePaths(
  sources: Research["config"]["sources"],
  root: string,
  map: typeof localPath,
) {
  return sources.map((source) =>
    source.scope === "project"
      ? { ...source, path: map(root, source.path) }
      : source,
  );
}

export class ResearchPaths {
  constructor(
    readonly root: string,
    readonly id: string,
    readonly sessionFile: (id: string) => string,
  ) {}
  get directory() {
    return join(this.root, ".evoresearch", this.id);
  }
  worker(id: string) {
    return workerPaths(this.directory, id);
  }
  session(ref: StoredSession | null): SessionRef | null {
    if (!ref) return null;
    return { file_path: this.sessionFile(ref.session_id), ...ref };
  }
  research(row: StoredResearch): Research {
    const { project_root: _, ...fields } = row;
    const document = (d: ResearchDocument) => ({
      ...d,
      file_path: absolutePath(this.root, d.file_path),
    });
    return {
      ...fields,
      directory: this.directory,
      baseline: {
        ...row.baseline,
        directory: resolve(this.root, row.baseline.directory),
      },
      research_instructions: document(row.research_instructions),
      research_specification: document(row.research_specification),
      config: mapSources(row.config, this.root, absolutePath),
      researcher_session: this.session(row.researcher_session),
    };
  }
  readWorker(w: StoredWorker): Worker {
    const paths = this.worker(w.worker_id);
    return {
      ...w,
      branch: paths.branch,
      worktree_path: paths.worktree_path,
      experiment_path: paths.experiment_path,
      assignment: {
        content: w.assignment.content,
        file_path: paths.assignment,
      },
      report: w.report && {
        content: w.report.content,
        file_path: paths.report,
      },
      session: this.session(w.session),
      researcher_session_snapshot: this.session(w.researcher_session_snapshot),
    };
  }
  evaluation(e: StoredEvaluation): Evaluation {
    return {
      ...e,
      ...runPaths(this.worker(e.worker_id).experiment_path, e.run_number),
    };
  }
  receipt(kind: string, value: unknown, direction: "store" | "load"): unknown {
    const write = direction === "store";
    if (!value) return value;
    switch (kind) {
      case "evaluation_started":
      case "evaluation_finished":
        return write
          ? storedEvaluation(value as Evaluation)
          : this.evaluation(value as StoredEvaluation);
      case "implementation_reviewed":
        return write
          ? storedReview(value as Review)
          : this.review(value as StoredReview);
      case "result_recorded": {
        const record = value as CompletionRecord;
        const { worker_id, final_commit, status, result } = record;
        const data = { worker_id, final_commit, status, result };
        if (write) return data;
        return { ...data, ...this.completionPaths(record) };
      }
      default:
        return value;
    }
  }
  completionPaths(record: Pick<CompletionRecord, "worker_id" | "status">) {
    return completionPaths(this.worker(record.worker_id), record.status);
  }
  review(row: StoredReview): Review {
    return { ...row, session: this.session(row.session) };
  }
}
export function storedReview(row: Review): StoredReview {
  return { ...row, session: storedSession(row.session) };
}

export function storedWorker(w: Worker): StoredWorker {
  const {
    worktree_path: _worktree,
    branch: _branch,
    experiment_path: _experiment,
    ...fields
  } = w;
  return {
    ...fields,
    assignment: { content: w.assignment.content },
    report: w.report && { content: w.report.content },
    session: storedSession(w.session),
    researcher_session_snapshot: storedSession(w.researcher_session_snapshot),
  };
}

export function storedEvaluation(e: Evaluation): StoredEvaluation {
  const { output_directory: _output, log_path: _log, ...fields } = e;
  return fields;
}
