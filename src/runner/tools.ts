import { Type } from "typebox";
import {
  createBashToolDefinition,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type {
  Role,
  Research,
  Worker,
  DispatchSource,
} from "../protocol/index.js";
import type { Store } from "../store/index.js";
import type { Actor } from "../supervisor/service.js";
import type { ResearchSession } from "../pi/session.js";
import type { AssistantActivity } from "../delegation/activity.js";
import type { ProcessGuard } from "../resources/process-guard.js";
import { researchBash, guardedBashOperations } from "./shell.js";
import { closedReference } from "./lifecycle.js";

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
  if (shellGuard && role !== "worker")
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
        "Accept assignment Markdown text (proposal and execution instructions), archive it as assignment.md, and create an independent Worker/worktree from a completed parent or null for the original code.",
      parameters: Type.Object({
        parent_worker_id: Type.Union([Type.String(), Type.Null()]),
        assignment: Type.String(),
      }),
      async execute(callId, input) {
        const args = input as {
          parent_worker_id: string | null;
          assignment: string;
        };
        if (isClosing()) throw new Error("Researcher is closing.");
        const source: DispatchSource = {
          session: closedReference(handle().manager),
          state_seq: store.getResearch(research.research_id).state_seq,
          assignment_hash: "",
          config: research.config.effective,
        };
        const accepted = await rpc<{ result: unknown }>(
          "launch",
          { ...args, source },
          "launch:" + handle().manager.getSessionId() + ":" + callId,
        );
        return result(accepted.result);
      },
    });
    tools.push({
      name: "refresh_researcher",
      label: "Refresh Researcher",
      description:
        "Rebuild Researcher from a saved handoff Markdown and current research facts; Workers continue. This is not compact.",
      parameters: Type.Object({ handoff_path: Type.String() }),
      async execute(callId, input) {
        if (activity.count())
          throw new Error(
            "Finish or stop this Researcher’s assistants before refreshing.",
          );
        const args = input as { handoff_path: string };
        const response = await rpc<{ result: unknown }>(
          "refresh",
          args,
          "refresh:" + handle().manager.getSessionId() + ":" + callId,
        );
        onRefresh();
        return result(response.result);
      },
    });
  } else if (role === "worker") {
    tools.push(
      researchBash(store, research.research_id, worker!, actor, {
        guard: shellGuard,
        get shellPath() {
          return handle().session.settingsManager.getShellPath();
        },
      }) as unknown as ToolDefinition,
    );
    tools.push({
      name: "request_review",
      label: "Review implementation",
      description:
        "Review the implemented worktree before committing and running a full experiment. Fix review findings first; no report is required.",
      parameters: Type.Object({}, { additionalProperties: false }),
      async execute(callId) {
        if (activity.count())
          throw new Error(
            "Wait for assistants to finish before freezing candidate code.",
          );
        const response = await rpc<{ result: unknown }>(
          "request_review",
          { worker_id: worker!.worker_id },
          "review:" + handle().manager.getSessionId() + ":" + callId,
        );
        return result(response.result);
      },
    });
    tools.push({
      name: "complete_worker",
      label: "Complete worker",
      description:
        "After successful runs, write and commit report.md and result.json in your record directory. Validate all final-code successful runs and their mean; invalid results return an error to repair. This never runs an experiment.",
      parameters: Type.Object({}, { additionalProperties: false }),
      async execute(callId, input) {
        if (activity.count())
          throw new Error(
            "Wait for assistants to finish before finalizing the Worker.",
          );
        const response = await rpc<{ result: string }>(
          "complete",
          { session: handle().sessionRef() },
          "complete:" + handle().manager.getSessionId() + ":" + callId,
        );
        onComplete();
        return result(response.result);
      },
    });
  }
  return tools;
}
