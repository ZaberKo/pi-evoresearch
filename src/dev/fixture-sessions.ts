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

function transcript(directory: string, name: string, systemPrompt: string) {
  const manager = SessionManager.create(
    directory,
    join(directory, "sessions", name),
  );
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
  const manager = transcript(directory, reviewId, reviewerPrompt);
  user(manager, `Review the implementation for ${worker.description}.`);
  reply(manager, feedback);
  const review: Review = {
    review_id: reviewId,
    reviewer_id: id(),
    research_id: researchId,
    worker_id: worker.worker_id,
    reviewed_commit: codeCommit,
    status: decision ? "completed" : "running",
    decision,
    feedback: decision ? feedback : "",
    session: reference(manager),
    created_at: createdAt,
    finished_at: decision ? createdAt + 2_000 : null,
    last_error: null,
  };
  store.mutate(researchId, "review_changed", (m) =>
    store.saveReview(m, review),
  );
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
  for (let trial = 1; trial <= 55; trial++) {
    user(researcher, `What did trial ${trial} tell us about recovery?`);
    reply(
      researcher,
      `Trial ${trial} used the same validation split. The comparison is recorded with its assignment.`,
    );
  }
  const remaining = user(
    researcher,
    "Compare the remaining latency and memory trade-offs.",
  );
  researcher.appendCompaction(
    "Earlier trials kept the validation split fixed. Compare the remaining Workers with the measured baseline.",
    remaining,
    49_135,
  );
  reply(researcher, [
    {
      type: "thinking",
      thinking: "The evaluation was fixed across the completed trials.",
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
  const manager = transcript(directory, worker.worker_id, workerPrompt);
  user(manager, worker.assignment.content);
  reply(
    manager,
    "I prepared the implementation and am continuing the assigned work.",
  );
  return manager;
}

export function finishWorkerSession(
  manager: SessionManager,
  status: "completed" | "failed",
) {
  reply(
    manager,
    status === "completed"
      ? "I recorded the final comparison against the baseline."
      : "The experiment ran, but I could not finish the result report.",
  );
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
