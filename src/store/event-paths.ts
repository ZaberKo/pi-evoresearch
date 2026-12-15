import type {
  ResearchEvent,
  Json,
  JsonChange,
  SessionRef,
  Research,
  Worker,
  Evaluation,
  Review,
} from "../protocol/index.js";
import {
  type ResearchPaths,
  type StoredSession,
  type StoredDocument,
  type StoredResearch,
  type StoredWorker,
  type StoredReview,
  type StoredEvaluation,
  storedSession,
  storedReview,
  storedResearch,
  storedWorker,
  storedEvaluation,
  localPath,
  absolutePath,
  sourcePaths,
} from "./paths.js";

export type StoredEffects = Omit<ResearchEvent["effects"], "usage_session"> & {
  usage_session?: StoredSession;
};

// Map a freshly created or decoded event in place. Only transform framework-owned fields. Arbitrary metric objects, commands,
// errors and inbox text are evidence and must never undergo path substitution.
export function mapEffects(
  paths: ResearchPaths,
  effects: ResearchEvent["effects"],
  direction: "store",
): StoredEffects;
export function mapEffects(
  paths: ResearchPaths,
  effects: StoredEffects,
  direction: "load",
): ResearchEvent["effects"];
export function mapEffects(
  paths: ResearchPaths,
  effects: StoredEffects,
  direction: "store" | "load",
) {
  const write = direction === "store";
  const session = (ref: unknown) =>
    write
      ? storedSession(ref as SessionRef | null)
      : paths.session(ref as StoredSession | null);
  if (effects.usage_session)
    effects.usage_session = session(effects.usage_session)!;
  const file = write ? localPath : absolutePath;
  for (const kind of ["research", "worker", "evaluation", "review"] as const) {
    const effect = effects[kind];
    if (!effect) continue;
    const changes: JsonChange[] = [];
    for (const change of effect.changes) {
      const [field, child] = change.path;
      if (change.operation !== "set") {
        changes.push(change);
        continue;
      }
      const value: unknown = change.value;
      let mapped: unknown = value;
      if (!change.path.length) {
        switch (kind) {
          case "research": {
            if (write) {
              const { project_root: _, ...data } = storedResearch(
                value as Research,
                paths.root,
              );
              mapped = data;
            } else mapped = paths.research(value as StoredResearch);
            break;
          }
          case "worker":
            mapped = write
              ? storedWorker(value as Worker)
              : paths.readWorker(value as StoredWorker);
            break;
          case "evaluation":
            mapped = write
              ? storedEvaluation(value as Evaluation)
              : paths.evaluation(value as StoredEvaluation);
            break;
          case "review":
            mapped = write
              ? storedReview(value as Review)
              : paths.review(value as StoredReview);
            break;
        }
      } else if (
        field &&
        [
          "researcher_session",
          "session",
          "researcher_session_snapshot",
        ].includes(field)
      ) {
        if (!child) mapped = session(value);
        // Changing session ID also changes the runtime path. The path itself
        // lives in session_files, so replay must restore both fields together.
        else if (child === "file_path" && write) continue;
        else if (child === "session_id" && !write) {
          changes.push({
            operation: "set",
            path: [field, "file_path"],
            value: paths.sessionFile(value as string),
          });
        }
      } else if (
        kind === "worker" &&
        (field === "report" || field === "assignment") &&
        !child
      ) {
        const document = value as StoredDocument | null;
        mapped =
          document &&
          (write
            ? { content: document.content }
            : {
                content: document.content,
                file_path: paths.worker(effect.entity_id)[field],
              });
      } else if (
        (kind === "research" && field === "directory") ||
        (kind === "worker" &&
          (field === "worktree_path" ||
            field === "experiment_path" ||
            field === "branch" ||
            ((field === "assignment" || field === "report") &&
              child === "file_path"))) ||
        (kind === "evaluation" &&
          (field === "output_directory" || field === "log_path"))
      ) {
        continue;
      } else if (
        kind === "research" &&
        field === "config" &&
        child === "sources" &&
        change.path.length === 2
      ) {
        mapped = sourcePaths(
          value as Research["config"]["sources"],
          paths.root,
          file,
        );
      } else if (
        kind === "research" &&
        ((field === "baseline" && child === "directory") ||
          ((field === "research_instructions" ||
            field === "research_specification") &&
            child === "file_path"))
      ) {
        mapped = file(paths.root, value as string);
      }
      changes.push({ ...change, value: mapped as Json });
    }
    effect.changes = changes;
  }
  return effects;
}
