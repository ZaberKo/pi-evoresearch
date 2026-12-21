import { roleChannel } from "./rpc.js";
import { runRole, type RunnerOptions } from "./main.js";
import type { GuardReportTarget } from "../resources/guard-report.js";
import { ProcessGuard } from "../resources/process-guard.js";
import type { ResearchSession } from "../pi/session.js";
import { sessionDisplay } from "../pi/session-display.js";
import { researchCommands } from "../pi/ui.js";
import { errorMessage } from "../util.js";
import { processIdentity } from "../process/identity.js";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type {
  RoleProcessEvent,
  RoleProcessRequest,
  RemoteSessionSnapshot,
} from "./process-session.js";

export type RoleProcessOptions = Pick<
  RunnerOptions,
  | "role"
  | "researchId"
  | "dbPath"
  | "workerId"
  | "reviewRequestId"
  | "token"
  | "nonce"
  | "agentDir"
  | "projectTrusted"
  | "reviewerContext"
> & { guardReport?: GuardReportTarget };

/** One research role per process, sharing its guard with delegated sessions. */
export async function runChild(payload: unknown): Promise<void> {
  const compactRequests = new Map<string, string | undefined>();
  const rpc = roleChannel(process, compactRequests);
  const options = payload as RoleProcessOptions;
  const controller = new AbortController();
  const guard = new ProcessGuard({ report: options.guardReport });
  let handle: ResearchSession | undefined;
  let unsubscribe: (() => void) | undefined;
  let sequence = 0;
  let partial:
    Extract<AgentSessionEvent, { type: "message_update" }> | undefined;
  let partialTimer: ReturnType<typeof setTimeout> | undefined;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const send = (message: RoleProcessEvent) => {
    if (process.connected) process.send?.(message, () => {});
  };
  const flushPartial = () => {
    if (partialTimer) clearTimeout(partialTimer);
    partialTimer = undefined;
    if (!partial) return;
    send({ type: "session_event", sequence: ++sequence, event: partial });
    partial = undefined;
  };
  const abort = (reason: string) => {
    controller.abort(new Error(reason));
    // A disconnected Supervisor cannot provide the final-record RPC reply.
    // The independent shell guard still owns and terminates command groups.
    deadline ??= setTimeout(() => process.exit(1), 5_000);
  };
  const disconnect = () => abort("Research Supervisor disconnected");
  const terminate = () => abort("Agent process is shutting down");
  process.once("disconnect", disconnect);
  process.once("SIGTERM", terminate);
  process.once("SIGINT", terminate);
  const receive = (message: RoleProcessRequest) => {
    if (message.type === "role_abort") abort(message.reason);
    else if (message.type === "session_snapshot") {
      flushPartial();
      if (!handle) {
        send({
          type: "session_snapshot",
          id: message.id,
          sequence,
          error: "Agent session is unavailable",
        });
        return;
      }
      // No await between the history, transient state and sequence reads. IPC
      // serializes this snapshot before another native event can mutate it.
      const streaming = handle.session.agent.state.streamingMessage;
      const snapshot: RemoteSessionSnapshot = {
        entries: message.full_history
          ? handle.manager.getEntries()
          : handle.manager.getBranch(),
        leaf_id: handle.manager.getLeafId(),
        cwd: handle.manager.getCwd(),
        path: handle.manager.getSessionFile() ?? null,
        system_prompt: handle.session.systemPrompt,
        display: sessionDisplay(handle.session),
        compacting: handle.session.isCompacting,
        commands:
          options.role === "researcher"
            ? researchCommands(handle).map(({ name, description }) => ({
                name,
                description,
              }))
            : [],
        streaming_message:
          streaming?.role === "assistant" ? streaming : undefined,
        pending_tool_calls: [...handle.session.agent.state.pendingToolCalls],
      };
      send({ type: "session_snapshot", id: message.id, sequence, snapshot });
    }
  };
  process.on("message", receive);
  // Parent cancellation may arrive while the bootstrap imports this module.
  // The parent repeats it once our cancellation listener is installed.
  send({
    type: "role_ready",
    guard_pid: guard.pid!,
    guard_start_identity: null,
  });
  send({
    type: "role_ready",
    guard_pid: guard.pid!,
    guard_start_identity: await processIdentity(guard.pid!),
  });
  const reportStatus = () => {
    if (handle)
      send({
        type: "session_status",
        display: sessionDisplay(handle.session),
        compacting: handle.session.isCompacting,
      });
  };
  const statusTimer = setInterval(reportStatus, 500);
  let failure: string | undefined;
  try {
    await runRole({
      submit: rpc.submit,
      compactRequests,
      ...options,
      onContextReset() {
        flushPartial();
        send({ type: "session_reset", sequence: ++sequence });
        reportStatus();
      },
      signal: controller.signal,
      shellGuard: guard,
      onReviewerContext(context) {
        send({ type: "reviewer_context", context });
      },
      onSession(value) {
        flushPartial();
        unsubscribe?.();
        unsubscribe = undefined;
        handle = value;
        if (!value) {
          send({ type: "session_closed" });
          return;
        }
        unsubscribe = value.subscribe((event) => {
          // Native update events contain the complete partial message. Keep
          // the latest one per frame instead of copying the growing response
          // across IPC for every token; lifecycle/tool events remain ordered.
          if (event.type === "message_update") {
            partial = event;
            partialTimer ??= setTimeout(flushPartial, 50);
            return;
          }
          flushPartial();
          send({ type: "session_event", sequence: ++sequence, event });
        });
        send({ type: "session_ready" });
        reportStatus();
      },
    });
  } catch (error) {
    if (!controller.signal.aborted) {
      failure = errorMessage(error);
      process.stderr.write(
        (error instanceof Error ? (error.stack ?? error.message) : failure) +
          "\n",
      );
    }
  } finally {
    flushPartial();
    clearInterval(statusTimer);
    unsubscribe?.();
    try {
      await guard.close();
    } catch (error) {
      failure ??= errorMessage(error);
    }
    try {
      await rpc.close();
    } catch (error) {
      failure ??= errorMessage(error);
    }
    if (deadline) clearTimeout(deadline);
    process.removeListener("disconnect", disconnect);
    process.removeListener("SIGTERM", terminate);
    process.removeListener("SIGINT", terminate);
    process.removeListener("message", receive);
    // Plugins may own timers. A completed role must still release its process.
    if (process.connected)
      process.send?.(
        { type: "role_complete", error: failure } satisfies RoleProcessEvent,
        () => process.exit(failure ? 1 : 0),
      );
    else process.exit(failure ? 1 : 0);
  }
}
