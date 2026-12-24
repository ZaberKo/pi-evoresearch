import { join } from "node:path";
import { fauxAssistantMessage, type ToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { renderJob } from "../background/render.js";
import { recordedSessionContext } from "../pi/session-display.js";
import { reference } from "../pi/session-records.js";
import type {
  Evaluation,
  Research,
  ResearchStatus,
  Review,
  Worker,
} from "../protocol/index.js";
import { reviewerFeedback } from "../roles/review.js";
import { workerToolOutput } from "../roles/worker-output.js";
import {
  RemoteSession,
  type RemoteSessionSnapshot,
  type RoleProcessRequest,
} from "../runner/process-session.js";
import { id } from "../util.js";
import { completionPaths } from "../worker-paths.js";
import type {
  FixtureInterval,
  RecordFixtureEvent,
} from "./fixture-timeline.js";

function transcript(
  directory: string,
  name: string,
  systemPrompt: string,
  cwd = directory,
) {
  const manager = SessionManager.create(cwd, join(directory, "sessions", name));
  manager.appendModelChange("demo", "research-model");
  manager.appendThinkingLevelChange("high");
  manager.appendCustomEntry("evoresearch.system_prompt", systemPrompt);
  manager.appendCustomEntry("evoresearch.session_display", {
    model: "demo/research-model",
    model_name: "Demo research model",
    contextWindow: 128_000,
  });
  return manager;
}

function user(manager: SessionManager, content: string) {
  return manager.appendMessage({
    role: "user",
    content,
    timestamp: Date.now(),
  });
}

function reply(
  manager: SessionManager,
  content: Parameters<typeof fauxAssistantMessage>[0],
  options?: Parameters<typeof fauxAssistantMessage>[1],
) {
  const message = fauxAssistantMessage(content, options);
  return manager.appendMessage({
    ...message,
    provider: "demo",
    model: "research-model",
    usage: {
      ...message.usage,
      input: 4_200,
      output: 180,
      cacheRead: 9_600,
      totalTokens: 13_980,
    },
  });
}

function callTool(
  manager: SessionManager,
  name: string,
  arguments_: ToolCall["arguments"],
) {
  const call: ToolCall = {
    type: "toolCall",
    id: id(),
    name,
    arguments: arguments_,
  };
  reply(manager, [call], { stopReason: "toolUse" });
  return call;
}

function finishTool(
  manager: SessionManager,
  call: ToolCall,
  text: string,
  isError = false,
) {
  manager.appendMessage({
    role: "toolResult",
    toolCallId: call.id,
    toolName: call.name,
    content: [{ type: "text", text }],
    isError,
    timestamp: Date.now(),
  });
}

function readWithTool(manager: SessionManager, path: string, content: string) {
  finishTool(manager, callTool(manager, "read", { path }), content);
}

function conversationSnapshot(
  manager: SessionManager,
  systemPrompt: string,
  responds = true,
): RemoteSessionSnapshot {
  const entries = manager.getBranch();
  const last = entries.at(-1);
  const pending =
    last?.type === "message" && last.message.role === "assistant"
      ? last.message.content.flatMap((part) =>
          part.type === "toolCall" ? [part.id] : [],
        )
      : [];
  return {
    entries,
    cwd: manager.getCwd(),
    path: manager.getSessionFile() ?? null,
    system_prompt: systemPrompt,
    display: {
      ...recordedSessionContext(entries)!,
      response_speed: responds
        ? { tokens_per_second: 84.3, estimated: false, streaming: false }
        : null,
    },
    compacting: false,
    commands: [],
    pending_tool_calls: pending,
  };
}

/** Respond to the normal live snapshot request without a role process. */
function liveSession(snapshot: RemoteSessionSnapshot) {
  const session = new RemoteSession(id(), {
    connected: true,
    send(message) {
      const request = message as RoleProcessRequest;
      if (request.type === "session_snapshot")
        queueMicrotask(() =>
          session.receive({
            type: "session_snapshot",
            id: request.id,
            sequence: 0,
            snapshot,
          }),
        );
      return true;
    },
  });
  session.receive({ type: "session_ready" });
  session.receive({
    type: "session_status",
    display: snapshot.display,
    compacting: false,
  });
  return session;
}

type Conversation = { targets: string[]; snapshot: RemoteSessionSnapshot };

export function fixtureLiveSessions(
  conversations: Conversation[],
  status: ResearchStatus,
) {
  const live = new Map<string, RemoteSession>();
  if (status === "stopped") return live;
  for (const { targets, snapshot } of conversations) {
    const session = liveSession(
      status === "running"
        ? snapshot
        : {
            ...snapshot,
            display: { ...snapshot.display, response_speed: null },
          },
    );
    for (const target of targets) live.set(target, session);
  }
  return live;
}

export function seedFixtureReview(
  worker: Worker,
  options: {
    directory: string;
    workerSession: SessionManager;
    codeCommit: string;
    implementation: string;
    check: string;
    decision: Review["decision"];
    feedback: string;
    previousFeedback?: string;
    compact?: boolean;
    time: FixtureInterval;
    record: RecordFixtureEvent;
  },
) {
  const researchId = worker.research_id;
  const {
    directory,
    workerSession,
    codeCommit,
    implementation,
    check,
    decision,
    feedback,
    time,
    record,
  } = options;
  if (options.previousFeedback)
    reply(
      workerSession,
      "I’m addressing the Reviewer’s finding before committing the next revision.\n\n> " +
        options.previousFeedback,
    );
  const write = callTool(workerSession, "write", {
    path: "model.json",
    content: implementation,
  });
  finishTool(workerSession, write, "Successfully wrote model.json.");
  const ready = reply(
    workerSession,
    `The implementation is committed as \`${codeCommit.slice(0, 12)}\`. I’ll ask the Reviewer to check the change before running the formal benchmark.`,
  );
  if (options.compact)
    workerSession.appendCompaction(
      `The Worker inspected the parent model and prepared the implementation for “${worker.description}”. The review should verify this check. ${check}`,
      ready,
      3_815,
    );
  const request = callTool(workerSession, "request_review", {});
  worker.session = reference(workerSession);
  const reviewerPrompt =
    "Check the proposed implementation against the fixed evaluation rules.";
  const reviewId = id();
  const manager = transcript(
    directory,
    reviewId,
    reviewerPrompt,
    worker.worktree_path,
  );
  user(
    manager,
    `Review the implementation for ${worker.description}.\n\nImplementation commit \`${codeCommit}\`\n\n${check}`,
  );
  reply(manager, [
    {
      type: "thinking",
      thinking:
        "I’ll compare the frozen implementation and assignment, then check whether the proposed measurements still use the fixed validation inputs.",
    },
    {
      type: "text",
      text: "I’ll inspect the model configuration and the assignment before deciding.",
    },
  ]);
  readWithTool(manager, "model.json", implementation);
  readWithTool(manager, worker.assignment.file_path, worker.assignment.content);
  reply(
    manager,
    decision
      ? `I’ll review the proposal against this check.\n\n> ${check}`
      : feedback,
  );
  const review: Review = {
    review_id: reviewId,
    reviewer_id: id(),
    research_id: researchId,
    worker_id: worker.worker_id,
    reviewed_commit: codeCommit,
    status: "running",
    decision: null,
    feedback: "",
    session: reference(manager),
    created_at: time.start,
    finished_at: null,
    last_error: null,
  };
  worker.status = "reviewing";
  record({ at: time.start, type: "review_started", worker, review });
  if (time.end !== null && decision) {
    const decisionTool =
      decision === "approved" ? "approve_review" : "request_changes";
    finishTool(
      manager,
      callTool(manager, decisionTool, {}),
      `Decision recorded: ${decision}. Now provide your final Markdown feedback.`,
    );
    reply(manager, feedback);
    review.status = "completed";
    review.decision = decision;
    review.feedback = feedback;
    review.finished_at = time.end;
    review.session = reference(manager);
    finishTool(workerSession, request, reviewerFeedback(review));
    worker.session = reference(workerSession);
    worker.status = "running";
    record({ at: time.end, type: "implementation_reviewed", worker, review });
    return { review };
  }
  return {
    review,
    conversation: {
      targets: ["review:" + reviewId, "reviewer:" + worker.worker_id],
      snapshot: conversationSnapshot(manager, reviewerPrompt),
    } satisfies Conversation,
  };
}

export function seedResearcherSession(research: Research) {
  const { directory } = research;
  const researcherPrompt =
    "Plan experiments against the prepared baseline and compare accuracy, latency and memory.";
  const researcher = transcript(directory, "researcher", researcherPrompt);
  for (let note = 1; note <= 55; note++) {
    user(
      researcher,
      `Planning note ${note}: what should we check before comparing proposals?`,
    );
    reply(
      researcher,
      "Keep the validation split fixed and compare accuracy, latency and memory. Store measurements with each proposal.",
    );
  }
  const remaining = user(
    researcher,
    "Compare the remaining latency and memory trade-offs.",
  );
  researcher.appendCompaction(
    "Planning established a fixed validation split and three objectives: accuracy, latency and memory. Compare the remaining Workers with the measured baseline.",
    remaining,
    49_135,
  );
  reply(researcher, [
    {
      type: "thinking",
      thinking:
        "The proposals must use the fixed validation split and the same three objectives.",
    },
    {
      type: "text",
      text: "I will compare the Workers' measurements with the baseline once evaluation completes.",
    },
  ]);
  return {
    session: reference(researcher),
    conversation: {
      targets: ["researcher"],
      snapshot: conversationSnapshot(researcher, researcherPrompt),
    } satisfies Conversation,
  };
}

const workerPrompt =
  "Implement the assigned change and use the prepared evaluation.";

export function seedWorkerSession(
  directory: string,
  worker: Worker,
  parentModel: string,
  check: string,
) {
  const manager = transcript(
    directory,
    worker.worker_id,
    workerPrompt,
    worker.worktree_path,
  );
  user(manager, worker.assignment.content);
  reply(manager, [
    {
      type: "thinking",
      thinking:
        "Read the assignment and keep the parent's evaluation interface fixed.",
    },
  ]);
  readWithTool(manager, worker.assignment.file_path, worker.assignment.content);
  readWithTool(manager, "model.json", parentModel);
  reply(
    manager,
    `I prepared the implementation plan.\n\n- Keep the parent model available for comparison.\n- ${check}`,
  );
  return manager;
}

export function startWorkerRun(
  manager: SessionManager,
  worker: Worker,
  evaluation: Evaluation,
) {
  reply(
    manager,
    evaluation.run_number === 1
      ? "The Reviewer approved this commit. I’ll run the fixed validation benchmark and save the execution log."
      : `I’ll run the same benchmark for repeat ${evaluation.run_number} on the approved commit.`,
  );
  const call = callTool(manager, "background_bash", {
    command: evaluation.command,
    description: `Evaluate ${worker.description}`,
    evaluation: true,
    wait: null,
  });
  worker.session = reference(manager);
  return call;
}

export function finishWorkerRun(
  manager: SessionManager,
  worker: Worker,
  call: ToolCall,
  evaluation: Evaluation,
) {
  if (evaluation.status !== "failed" && evaluation.status !== "succeeded")
    throw new Error(`Unfinished demo run ${evaluation.evaluation_id}`);
  const text = renderJob(
    {
      job_id: "job_" + id(),
      session_id: manager.getSessionId(),
      command: evaluation.command,
      description: `Evaluate ${worker.description}`,
      cwd: worker.worktree_path,
      status: evaluation.status,
      created_at: new Date(evaluation.created_at).toISOString(),
      formal: true,
      background: false,
      log: evaluation.log_path,
      exit_code: evaluation.exit_code,
      error: evaluation.error ?? undefined,
      evaluation: {
        evaluation_id: evaluation.evaluation_id,
        run_number: evaluation.run_number,
        directory: evaluation.output_directory,
        code_commit: evaluation.code_commit,
        output_commit: evaluation.output_commit,
        archive_error: evaluation.archive_error,
      },
    },
    false,
    { receipt: true },
  );
  finishTool(manager, call, text, evaluation.status === "failed");
  if (evaluation.metrics)
    readWithTool(
      manager,
      join(evaluation.output_directory, "metrics.json"),
      JSON.stringify(evaluation.metrics, null, 2),
    );
  worker.session = reference(manager);
}

export function finishWorkerSession(
  manager: SessionManager,
  worker: Worker,
  note: string,
) {
  if (worker.status === "completed" || worker.status === "abandoned") {
    if (!worker.report || !worker.final_commit)
      throw new Error(`Missing completion evidence for ${worker.worker_id}`);
    reply(
      manager,
      worker.status === "completed"
        ? `I recorded the final comparison against the baseline.\n\n${note}`
        : note,
    );
    const completion = callTool(manager, "complete_worker", {
      status: worker.status,
      report: worker.report.content,
    });
    const output = workerToolOutput({
      worker_id: worker.worker_id,
      ...completionPaths(worker, worker.status),
      final_commit: worker.final_commit,
      status: worker.status,
      result: worker.result,
    });
    finishTool(manager, completion, output.content[0]!.text);
  } else if (worker.status === "api_error" || worker.status === "failed") {
    if (worker.status === "api_error")
      reply(
        manager,
        "The formal experiment succeeded. I’ll compare the saved metrics before submitting the report.",
      );
    manager.appendMessage({
      ...fauxAssistantMessage(""),
      provider: "demo",
      model: "research-model",
      stopReason: "error",
      errorMessage: worker.last_error!.message,
    });
  } else if (worker.status === "interrupted" || worker.status === "cancelled") {
    reply(
      manager,
      "The exploratory check is still in progress. I have no formal measurement to submit yet.",
    );
    manager.appendMessage({
      ...fauxAssistantMessage(""),
      provider: "demo",
      model: "research-model",
      stopReason: "aborted",
    });
  } else if (worker.status === "running") reply(manager, note);
  return reference(manager);
}

export function workerConversation(manager: SessionManager, worker: Worker) {
  return {
    targets: [worker.worker_id],
    snapshot: conversationSnapshot(
      manager,
      workerPrompt,
      worker.status === "running",
    ),
  };
}
