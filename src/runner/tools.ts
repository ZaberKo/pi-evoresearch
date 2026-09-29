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
  onRefresh: () => void;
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
  if (role === "researcher") {
    tools.push({
      name: "launch_worker",
      label: "Launch worker",
      description:
        'Launch an independent Worker/worktree. parent_worker_id is required: pass JSON null (or the string "null") for the prepared baseline, or an existing completed Worker ID to inherit its code. The tool saves your assignment as assignment.md. Describe the proposal and necessary constraints; the Worker chooses implementation details.',
      parameters: Type.Object({
        // Preserve the provider's input through validation; normalize only the
        // exact baseline sentinel when sending the launch request below.
        parent_worker_id: Type.Unsafe<string | null>({
          type: ["string", "null"],
          description:
            'Required. Pass JSON null for baseline; the exact string "null" is also accepted. Otherwise supply an existing completed Worker ID from this Research.',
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
      label: "Refresh Researcher",
      description:
        "Continue the research in a fresh conversation using a summary, your handoff and current unfinished Workers. Finish or stop your assistants and background tasks and receive their results first; make this your final action. The tool replaces researcher_handoff.md with `handoff`; Workers keep running. On success this conversation ends with no further reply or cleanup needed. The full previous dialogue is not carried over.",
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
        'Review the current committed implementation and assignment. Finish assistants and background tasks first. Returns Reviewer ID, commit, decision and Markdown feedback. Omit reviewer_id or pass null (also accepts the string "null") for a new Reviewer; supply this Worker\'s saved Reviewer ID to continue its conversation. Only an approved commit can run a formal experiment.',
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
            "Wait for assistants to finish before freezing candidate code.",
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
          `Reviewer: ${review.reviewer_id}\nCommit: ${review.candidate_commit}\nDecision: ${review.decision}\n\n${review.feedback}`,
        );
      },
    });
    tools.push({
      name: "complete_worker",
      label: "Complete worker",
      description:
        "Submit a measured result with status completed, or a reasoned decision not to continue with status abandoned. Finish other work and commit implementation and available evidence first, using Git LFS for large files. completed requires result.json matching your recorded formal runs; abandoned does not require result.json or a formal run. Pass the Markdown report as `report`; the tool writes and commits evo-<worker-id>/report.md and sends your outcome to the Researcher. Make this your final action. If it fails, repair the reported issue and retry; on success your work ends with no further reply or cleanup needed.",
      parameters: Type.Object(
        {
          status: Type.Union([
            Type.Literal("completed"),
            Type.Literal("abandoned"),
          ]),
          report: Type.String({
            description:
              "Report Markdown: findings and evidence paths; for completed, measured results and selected/excluded runs; for abandoned, the reason to stop, evidence so far and what remains untested. Distinguish observations from suggestions.",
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
        label:
          decision === "approved"
            ? "Approve implementation"
            : "Request changes",
        description:
          "Record this review's decision. Finish inspection and background checks first, then end with your findings as ordinary Markdown. This decision applies only to the commit under review.",
        parameters: Type.Object({}, { additionalProperties: false }),
        async execute() {
          if (activity.count() || context.background?.hasWork())
            throw new Error(
              "Finish assistants and background checks before deciding the review.",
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
