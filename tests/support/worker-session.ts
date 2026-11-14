import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { initializeWorkerContext, reference } from "../../src/pi/context.js";

/** Real native parent/child files for history, context and client rendering tests. */
export async function workerSession(root: string) {
  const parent = SessionManager.create(root, join(root, "parent"));
  parent.appendMessage({
    role: "user",
    content: "PARENT_RAW_TASK",
    timestamp: Date.now(),
  });
  parent.appendMessage(fauxAssistantMessage("PARENT_RAW_REPLY"));
  const child = SessionManager.create(root, join(root, "child"));
  await initializeWorkerContext({
    manager: child,
    source: reference(parent),
    cwd: root,
    summarize: async () => "INITIAL_WORKER_SUMMARY",
  });
  child.appendMessage({
    role: "user",
    content: "FIRST_WORKER_TASK",
    timestamp: Date.now(),
  });
  child.appendMessage(fauxAssistantMessage("FIRST_WORKER_REPLY"));
  return { parent, child };
}
