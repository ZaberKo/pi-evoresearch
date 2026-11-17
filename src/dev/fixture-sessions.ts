import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { recordedSessionContext } from "../pi/session-display.js";
import { reference } from "../pi/session-records.js";
import type {
  Research,
  ResearchStatus,
  Review,
  Worker,
} from "../protocol/index.js";
import {
  RemoteSession,
  type RemoteSessionSnapshot,
  type RoleProcessRequest,
} from "../runner/process-session.js";
import type { Store } from "../store/index.js";
import { id } from "../util.js";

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
) {
  const message = fauxAssistantMessage(content);
  manager.appendMessage({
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

function conversationSnapshot(
  manager: SessionManager,
  systemPrompt: string,
  responds = true,
): RemoteSessionSnapshot {
  const entries = manager.getBranch();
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
    pending_tool_calls: [],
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
  store: Store,
  worker: Worker,
  options: {
    directory: string;
    codeCommit: string;
    decision: Review["decision"];
    feedback: string;
    createdAt: number;
  },
): Conversation | undefined {
  const researchId = worker.research_id;
  const { directory, codeCommit, decision, feedback, createdAt } = options;
  const reviewerPrompt =
    "Check the proposed implementation against the fixed evaluation rules.";
  const reviewId = id();
  const manager = transcript(
    directory,
    reviewId,
    reviewerPrompt,
    worker.worktree_path,
  );
  user(manager, `Review the implementation for ${worker.description}.`);
  reply(
    manager,
    decision
      ? "I am checking the proposed implementation and its evaluation rules."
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
    created_at: createdAt,
    finished_at: null,
    last_error: null,
  };
  store.mutate(researchId, "review_started", (m) =>
    store.saveReview(m, review),
  );
  if (decision) {
    reply(manager, feedback);
    review.status = "completed";
    review.decision = decision;
    review.feedback = feedback;
    review.finished_at = createdAt + 2_000;
    review.session = reference(manager);
    store.mutate(researchId, "implementation_reviewed", (m) => {
      store.saveReview(m, review);
      worker.status = "running";
      store.saveWorker(m, worker);
    });
  }
  if (!decision)
    return {
      targets: ["review:" + reviewId, "reviewer:" + worker.worker_id],
      snapshot: conversationSnapshot(manager, reviewerPrompt),
    };
}

export function seedResearcherSession(store: Store, research: Research) {
  const { directory, research_id: researchId } = research;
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
  store.mutate(researchId, "session_updated", (m) => {
    m.research.researcher_session = reference(researcher);
    m.research.researcher_status = "running";
  });
  return {
    targets: ["researcher"],
    snapshot: conversationSnapshot(researcher, researcherPrompt),
  };
}

const workerPrompt =
  "Implement the assigned change and use the prepared evaluation.";

export function seedWorkerSession(directory: string, worker: Worker) {
  const manager = transcript(
    directory,
    worker.worker_id,
    workerPrompt,
    worker.worktree_path,
  );
  user(manager, worker.assignment.content);
  const callId = id();
  reply(manager, [
    {
      type: "thinking",
      thinking:
        "Read the assignment and keep the parent's evaluation interface fixed.",
    },
    {
      type: "toolCall",
      id: callId,
      name: "read",
      arguments: { path: worker.assignment.file_path },
    },
  ]);
  manager.appendMessage({
    role: "toolResult",
    toolCallId: callId,
    toolName: "read",
    content: [{ type: "text", text: worker.assignment.content }],
    isError: false,
    timestamp: Date.now(),
  });
  reply(
    manager,
    "I prepared the implementation plan and am continuing the assigned work.",
  );
  return manager;
}

export function finishWorkerSession(manager: SessionManager, worker: Worker) {
  reply(
    manager,
    worker.status === "completed"
      ? "I recorded the final comparison against the baseline."
      : (worker.last_error?.message ??
          worker.cancellation?.reason ??
          "This direction is unsuitable for the prepared evaluation, so I am abandoning the proposal."),
  );
  return reference(manager);
}

export function recordWorkerActivity(manager: SessionManager, worker: Worker) {
  if (worker.status === "api_error") {
    reply(
      manager,
      "The formal experiment succeeded and its metrics are saved in run-1. I will inspect the measurements before submitting the final report.",
    );
    manager.appendMessage({
      ...fauxAssistantMessage(""),
      provider: "demo",
      model: "research-model",
      stopReason: "error",
      errorMessage: worker.last_error!.message,
    });
  } else {
    reply(
      manager,
      worker.status === "reviewing"
        ? "I fixed the padding-mask issue from the first review and requested a second review."
        : worker.status === "evaluating"
          ? "The Reviewer approved this implementation. The formal experiment is running."
          : "I am implementing grouped projection kernels and have not requested a review yet.",
    );
  }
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
