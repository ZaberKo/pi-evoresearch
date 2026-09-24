import { Type } from "typebox";
import {
  createBashToolDefinition,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Role, Research, Worker } from "../protocol/index.js";
import type { Store } from "../store/index.js";
import type { Actor } from "../supervisor/service.js";
import type { ResearchSession } from "../pi/session.js";
import type { AssistantActivity } from "../delegation/activity.js";
import type { ProcessGuard } from "../resources/process-guard.js";
import { guardedBashOperations } from "./shell.js";
import { reference } from "../pi/context.js";

type Rpc = <T>(
  method: string,
  args?: Record<string, unknown>,
  requestId?: string,
) => Promise<T>;
const result = (value: unknown) => ({
  content: [
    {
      type: "text" as const,
      text: typeof value === "string" ? value : JSON.stringify(value),
    },
  ],
  details: value,
});
export function roleTools(context: {
  role: Role;
  research: Research;
  worker?: Worker;
  store: Store;
  actor: Actor & { nonce: string };
  activity: AssistantActivity;
  background?: { hasWork(): boolean };
  handle: () => ResearchSession;
  rpc: Rpc;
  shellGuard?: ProcessGuard;
  cwd: string;
  isClosing: () => boolean;
  onRefresh: () => void;
  onComplete: () => void;
}): ToolDefinition[] {
  const {
    role,
    research,
    worker,
    store,
    actor,
    activity,
    handle,
    rpc,
    shellGuard,
    cwd,
    isClosing,
    onRefresh,
    onComplete,
  } = context;
  const tools: ToolDefinition[] = [];
  if (shellGuard)
    tools.push(
      createBashToolDefinition(cwd, {
        operations: guardedBashOperations(shellGuard, () =>
          handle().session.settingsManager.getShellPath(),
        ),
      }) as unknown as ToolDefinition,
    );
  if (role === "researcher") {
    tools.push({
      name: "launch_worker",
      label: "Launch worker",
      description:
        "Launch an independent Worker/worktree from a completed parent or null for the prepared baseline. Archive the high-level proposal and necessary constraints as assignment.md; the Worker chooses implementation details.",
      parameters: Type.Object({
        // A JSON Schema type array preserves null/string values during Pi's
        // argument conversion; a union can coerce the string "null" to null.
        parent_worker_id: Type.Unsafe<string | null>({
          type: ["string", "null"],
          pattern: "^[a-z2-7]{12}$",
          description:
            'Use JSON null (not the string "null") for baseline, or an existing completed Worker ID. Do not use "baseline" or an empty string.',
        }),
        description: Type.String({
          minLength: 1,
          maxLength: 500,
          description:
            "One brief sentence describing the proposed research direction for lists. Do not include an implementation plan.",
        }),
        assignment: Type.String({
          description:
            "High-level proposal, supporting context and necessary constraints. The Worker investigates and chooses implementation details.",
        }),
      }),
      async execute(callId, input) {
        const args = input as {
          parent_worker_id: string | null;
          assignment: string;
          description: string;
        };
        if (isClosing()) throw new Error("Researcher is closing.");
        const researcher_session_snapshot = reference(handle().manager);
        const accepted = await rpc<{ result: unknown }>(
          "launch",
          { ...args, researcher_session_snapshot },
          "launch:" + handle().manager.getSessionId() + ":" + callId,
        );
        return result(accepted.result);
      },
    });
    tools.push({
      name: "refresh_researcher",
      label: "Refresh Researcher",
      description:
        "Replace this Researcher with a fresh session using a summary of the current conversation, including earlier summaries, without retaining the old dialogue tail. Save `handoff` as researcher_handoff.md and append file references and in-progress Workers from SQLite. Finish or stop your assistants and background tasks first. Workers continue. On success this session ends after the current tool batch; no further reply or cleanup is needed.",
      parameters: Type.Object(
        {
          handoff: Type.String({
            description:
              "Handoff Markdown for your successor: conclusions with Worker IDs and evidence paths, active Workers, open questions and next proposals.",
          }),
        },
        { additionalProperties: false },
      ),
      async execute(callId, input) {
        if (context.background?.hasWork())
          throw new Error(
            "Finish or stop this Researcher's background tasks and receive their final status through completion notifications or bash_job before refreshing.",
          );
        if (activity.count())
          throw new Error(
            "Finish or stop this Researcher’s assistants before refreshing.",
          );
        const { handoff } = input as { handoff: string };
        const response = await rpc<{ result: unknown }>(
          "refresh",
          { handoff },
          "refresh:" + handle().manager.getSessionId() + ":" + callId,
        );
        onRefresh();
        return result(response.result);
      },
    });
  } else if (role === "worker") {
    tools.push({
      name: "request_review",
      label: "Review implementation",
      description:
        "Freeze the current implementation, including uncommitted and new files, and wait for the Reviewer's Markdown feedback as this tool's result. No prior commit or report is required. Finish or stop assistants and background tasks first; address findings before the formal experiment.",
      parameters: Type.Object({}, { additionalProperties: false }),
      async execute(callId) {
        if (context.background?.hasWork())
          throw new Error(
            "Finish or stop background tasks and receive their final status through completion notifications or bash_job before requesting review.",
          );
        if (activity.count())
          throw new Error(
            "Wait for assistants to finish before freezing candidate code.",
          );
        const response = await rpc<{ result: { feedback: string } }>(
          "request_review",
          { worker_id: worker!.worker_id },
          "review:" + handle().manager.getSessionId() + ":" + callId,
        );
        return result(response.result.feedback);
      },
    });
    tools.push({
      name: "complete_worker",
      label: "Complete worker",
      description:
        "Record this Worker's result after result.json and the selected runs' metrics.json are committed. Pass the report Markdown as `report`; the runtime validates result.json against the recorded runs, then writes and commits evo-<worker-id>/report.md and returns the completion record. On error, repair the reported issue and retry; completion is recorded only after success. This never runs an experiment. On success the tool result is saved and the runtime ends this Worker after the current tool batch; no further reply or action is needed.",
      parameters: Type.Object(
        {
          report: Type.String({
            description:
              "Full report.md content: implementation, code version, selected and excluded runs, evidence paths, results, observations and clearly separated follow-up ideas.",
          }),
        },
        { additionalProperties: false },
      ),
      async execute(callId, input) {
        if (context.background?.hasWork())
          throw new Error(
            "Finish or stop background tasks and receive their final status through completion notifications or bash_job before completing the Worker.",
          );
        if (activity.count())
          throw new Error(
            "Wait for assistants to finish before finalizing the Worker.",
          );
        const { report } = input as { report: string };
        const response = await rpc<{ result: unknown }>(
          "complete",
          { session: handle().sessionRef(), report },
          "complete:" + handle().manager.getSessionId() + ":" + callId,
        );
        onComplete();
        return result(response.result);
      },
    });
  }
  return tools;
}
