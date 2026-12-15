import type { ChildProcess } from "node:child_process";
import {
  createMessageConnection,
  IPCMessageReader,
  IPCMessageWriter,
  ResponseError,
  type DataCallback,
} from "vscode-jsonrpc/node";
import { errorCode, errorMessage, fail, id } from "../util.js";

export type Submit = (
  requestId: string,
  method: string,
  args: unknown,
) => Promise<unknown>;
export type Compact = (
  requestId: string,
  instructions?: string,
) => Promise<void>;

// The same Node IPC channel also carries process lifecycle and Pi session events.
class RoleReader extends IPCMessageReader {
  override listen(callback: DataCallback) {
    return super.listen((message) => {
      if (message?.jsonrpc === "2.0") callback(message);
    });
  }
}

function connect(peer: ChildProcess | NodeJS.Process) {
  const connection = createMessageConnection(
    new RoleReader(peer),
    new IPCMessageWriter(peer),
  );
  peer.once("disconnect", () => connection.dispose());
  connection.onError(() => connection.dispose());
  return connection;
}

export function supervisorChannel(
  child: ChildProcess,
  submit: Submit,
): Compact {
  const connection = connect(child);
  child.once("close", () => connection.dispose());
  // IPC requests are dispatched in arrival order but can finish concurrently.
  // Reply only after all earlier submissions have reached the queue.
  connection.onRequest("flush", () => null);
  connection.onRequest(
    "operation",
    async ({
      requestId,
      method,
      args,
    }: {
      requestId: string;
      method: string;
      args: unknown;
    }) => {
      try {
        return (await submit(requestId, method, args)) ?? null;
      } catch (error) {
        return new ResponseError(-32000, errorMessage(error), errorCode(error));
      }
    },
  );
  connection.listen();
  return async (requestId, instructions) => {
    await connection.sendRequest("compact", { requestId, instructions });
  };
}

export function roleChannel(
  peer: NodeJS.Process,
  compactRequests: Map<string, string | undefined>,
) {
  const connection = connect(peer);
  connection.onRequest(
    "compact",
    ({
      requestId,
      instructions,
    }: {
      requestId: string;
      instructions?: string;
    }) => {
      compactRequests.set(requestId, instructions);
      return null;
    },
  );
  connection.listen();
  let outstanding = 0;
  const submit: Submit = async (requestId, method, args) => {
    outstanding++;
    try {
      return await connection.sendRequest("operation", {
        requestId,
        method,
        args,
      });
    } catch (error) {
      if (error instanceof ResponseError && typeof error.data === "string")
        fail(error.message, error.data);
      throw error;
    } finally {
      outstanding--;
    }
  };
  return {
    submit,
    async close() {
      try {
        // The owner may have aborted its wait for final experiment cleanup.
        if (outstanding && peer.connected)
          await connection.sendRequest("flush");
      } finally {
        connection.dispose();
      }
    },
  };
}

export async function request<T>(
  submit: Submit,
  method: string,
  args: unknown,
  requestId = id(),
  signal?: AbortSignal,
): Promise<T> {
  // Cleanup must reach the Supervisor even if the caller stopped waiting.
  if (
    signal?.aborted &&
    method !== "finish_evaluation" &&
    method !== "cancel_evaluation_request"
  )
    fail("Request cancelled before submission", "request_cancelled");
  const result = submit(requestId, method, args) as Promise<T>;
  if (!signal) return result;
  return new Promise<T>((resolve, reject) => {
    const cancel = () =>
      reject(
        Object.assign(new Error("Request wait cancelled"), {
          code: "request_cancelled",
        }),
      );
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
    result
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", cancel));
  });
}
