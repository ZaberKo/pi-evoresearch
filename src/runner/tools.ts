import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Role, Worker, Review } from "../protocol/index.js";
import type { ResearchSession } from "../pi/session.js";
import type { AssistantActivity } from "../delegation/activity.js";
import type { ProcessGuard } from "../resources/process-guard.js";
import { managedBashTool } from "./shell.js";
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
  worker?: Worker;
  activity: AssistantActivity;
  background?: { hasWork(): boolean };
  handle: () => ResearchSession;
  rpc: Rpc;
  shellGuard?: ProcessGuard;
  cwd: string;
  isClosing: () => boolean;
  onRefresh: (requestId: string) => void;
  onComplete: () => void;
  onReviewDecision?: (decision: "approved" | "changes_requested") => void;
}): ToolDefinition[] {
  const {
    role,
    worker,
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
      managedBashTool(cwd, shellGuard, () => handle().session.settingsManager),
    );
  // Pi prepares parallel calls before executing them. A state transition must
  // serialize its batch so later calls are guarded against the updated state.
  if (role === "researcher") {
    tools.push({
      name: "launch_worker",
      executionMode: "sequential",
      label: "Launch worker",
      description:
        "Start a new Worker in its own worktree and branch. parent_worker_id is required: JSON null for the prepared baseline, or the ID of a completed Worker whose final code the new Worker inherits. The assignment is saved as the Worker's assignment.md. Describe the research direction, supporting evidence and necessary constraints; the Worker chooses implementation details. Returns the new worker_id; a paused, budget-exhausted or capacity-full rejection creates no Worker.",
      parameters: Type.Object({
        // Preserve the provider's input through validation; normalize only the
        // exact baseline sentinel when sending the launch request below.
        parent_worker_id: Type.Unsafe<string | null>({
          type: ["string", "null"],
          description:
            "Required. JSON null for the baseline, or the ID of a completed Worker in this Research.",
        }),
        description: Type.String({
          minLength: 1,
          maxLength: 500,
          description:
            "One brief sentence describing the proposed research direction for lists. Do not include an implementation plan.",
        }),
        assignment: Type.String({
          description:
            "Proposal Markdown: the idea to investigate, why it is worth trying, relevant evidence and necessary constraints. The Worker investigates the code and chooses implementation details.",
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
          {
            ...args,
            parent_worker_id:
              args.parent_worker_id === "null" ? null : args.parent_worker_id,
            researcher_session_snapshot,
          },
          "launch:" + handle().manager.getSessionId() + ":" + callId,
        );
        return result(accepted.result);
      },
    });
    tools.push({
      name: "stop_worker",
      executionMode: "sequential",
      label: "Stop Worker",
      description:
        "Cancel one Worker's remaining work when it is no longer worth pursuing. Provide the evidence or coordination reason. This stops its review and managed tasks, preserves its files and history, and sends a notification after shutdown. Already recorded completions are preserved. Cancellation is final; to revisit the direction, launch a new Worker.",
      parameters: Type.Object(
        {
          worker_id: Type.String(),
          reason: Type.String({ minLength: 1, maxLength: 8000 }),
        },
        { additionalProperties: false },
      ),
      async execute(callId, input) {
        const args = input as { worker_id: string; reason: string };
        return result(
          await rpc(
            "stop_worker",
            args,
            "stop-worker:" + handle().manager.getSessionId() + ":" + callId,
          ),
        );
      },
    });
    tools.push({
      name: "refresh_researcher",
      executionMode: "sequential",
      exposure: "model-only",
      label: "Refresh Researcher",
      description:
        "Continue the research from a summary, your handoff and current unfinished Workers. Finish or stop your subagents and background tasks and receive their results first; make this your final action. The tool replaces researcher_handoff.md with `handoff`; Workers keep running. On success this turn ends with no further reply or cleanup needed. The next turn starts from the summary without retaining recent dialogue in context.",
      parameters: Type.Object(
        {
          handoff: Type.String({
            description:
              "Research handoff Markdown: conclusions with Worker IDs and supporting file paths, active Workers, open questions and next proposals.",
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
            "Finish or stop this Researcher's subagents before refreshing.",
          );
        const { handoff } = input as { handoff: string };
        const requestId =
          "refresh:" + handle().manager.getSessionId() + ":" + callId;
        const response = await rpc<{ result: unknown }>(
          "refresh",
          { handoff },
          requestId,
        );
        onRefresh(requestId);
        return result(response.result);
      },
    });
  } else if (role === "worker") {
    tools.push({
      name: "request_review",
      executionMode: "sequential",
      label: "Review implementation",
      description:
        "Review the current committed implementation before formal experiments. Commit the implementation and assignment, leave the worktree clean apart from ignored caches and build output, and finish subagents and background tasks first. Blocks while the Reviewer inspects the frozen code, then returns its ID, commit, decision and Markdown feedback. Omit reviewer_id for a new Reviewer or pass a previous ID to continue that Reviewer. A still-approved commit and its automatic run-output commits need no repeat review.",
      parameters: Type.Object(
        {
          reviewer_id: Type.Optional(
            Type.Unsafe<string | null>({ type: ["string", "null"] }),
          ),
        },
        { additionalProperties: false },
      ),
      async execute(callId, input) {
        if (context.background?.hasWork())
          throw new Error(
            "Finish or stop background tasks and receive their final status through completion notifications or bash_job before requesting review.",
          );
        if (activity.count())
          throw new Error(
            "Wait for subagents to finish before requesting review.",
          );
        const response = await rpc<{ result: Review }>(
          "request_review",
          {
            worker_id: worker!.worker_id,
            reviewer_id:
              (input as { reviewer_id?: string | null }).reviewer_id ?? null,
          },
          "review:" + handle().manager.getSessionId() + ":" + callId,
        );
        const review = response.result;
        return result(
          `Reviewer: ${review.reviewer_id}\nCommit: ${review.reviewed_commit}\nDecision: ${review.decision}\n\n${review.feedback}`,
        );
      },
    });
    tools.push({
      name: "complete_worker",
      executionMode: "sequential",
      exposure: "model-only",
      label: "Complete worker",
      description:
        "Close this Worker with status completed for measured results or abandoned for a reasoned decision not to continue. First finish subagents and background tasks and commit any remaining implementation changes and leave the worktree clean. Run outputs are committed automatically when worktree checks pass, including failed experiments; resolve reported worktree changes before continuing. completed requires at least one successful formal run of the final implementation; abandoned needs no formal run. Supply your findings and supporting file paths as Markdown in report. The tool saves and commits your report in evo-<worker-id>/, adds the aggregate of successful final-implementation runs retained on the current branch for completed, and sends your outcome to the Researcher. If a precondition is unmet, address the reported issue before retrying. On success your work ends.",
      parameters: Type.Object(
        {
          status: Type.Union([
            Type.Literal("completed"),
            Type.Literal("abandoned"),
          ]),
          report: Type.String({
            description:
              "Report Markdown: findings and supporting file paths; for completed, measured results and selected/excluded runs; for abandoned, the reason to stop, observations so far and what remains untested. Distinguish observations from suggestions.",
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
            "Wait for subagents to finish before completing the Worker.",
          );
        const { status, report } = input as {
          status: "completed" | "abandoned";
          report: string;
        };
        const response = await rpc<{ result: unknown }>(
          "complete",
          { session: handle().sessionRef(), status, report },
          "complete:" + handle().manager.getSessionId() + ":" + callId,
        );
        onComplete();
        return result(response.result);
      },
    });
  } else if (role === "reviewer") {
    for (const [name, decision] of [
      ["approve_review", "approved"],
      ["request_changes", "changes_requested"],
    ] as const) {
      tools.push({
        name,
        executionMode: "sequential",
        exposure: "model-only",
        label:
          decision === "approved"
            ? "Approve implementation"
            : "Request changes",
        description:
          (decision === "approved"
            ? "Approve the commit under review: it meets the review criteria and may run formal experiments."
            : "Request changes to the commit under review: it does not meet the review criteria, or an essential check remains unresolved.") +
          " Call once, after finishing inspection, subagents and background checks, then end with your findings as ordinary Markdown for the Worker. Applies only to the commit under review.",
        parameters: Type.Object({}, { additionalProperties: false }),
        async execute() {
          if (activity.count() || context.background?.hasWork())
            throw new Error(
              "Finish subagents and background checks before deciding the review.",
            );
          if (!context.onReviewDecision)
            throw new Error("Review decision handler unavailable");
          context.onReviewDecision(decision);
          return result(
            `Decision recorded: ${decision}. Now provide your final Markdown feedback.`,
          );
        },
      });
    }
  }
  return tools;
}
