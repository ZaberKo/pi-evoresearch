import { resolve } from "node:path";
import { Store, type Mutation } from "../store/index.js";
import { Supervisor } from "./main.js";
import type { ResearchSession } from "../pi/session.js";

interface OwnedResearch {
  supervisor: Supervisor;
  ready: Promise<void>;
  done: Promise<void>;
  closing: boolean;
  error?: unknown;
}
// Preserve ownership across extension reloads within the same Pi process.
const registryKey = Symbol.for("pi-evoresearch:owned-researches");
const globalRegistry = globalThis as typeof globalThis & {
  [registryKey]?: Map<string, OwnedResearch>;
};
const owned = (globalRegistry[registryKey] ??= new Map<
  string,
  OwnedResearch
>());
const lifecycleKey = Symbol.for("pi-evoresearch:host-lifecycle");
const lifecycleGlobal = globalThis as typeof globalThis & {
  [lifecycleKey]?: { closing: boolean };
};
const lifecycle = (lifecycleGlobal[lifecycleKey] ??= { closing: false });

interface SignalState {
  handler?: () => void;
  closing: boolean;
}
const signalKey = Symbol.for("pi-evoresearch:owned-research-signals");
const signalGlobal = globalThis as typeof globalThis & {
  [signalKey]?: SignalState;
};
const signals = (signalGlobal[signalKey] ??= { closing: false });
function installExitSignals() {
  if (signals.handler) return;
  signals.handler = () => {
    if (signals.closing) return;
    signals.closing = true;
    void shutdownOwnedResearches().finally(() => {
      // Windows kill(SIGTERM) bypasses Node handlers. Deliver the existing
      // shutdown event so Pi can restore its terminal after research cleanup.
      if (process.platform === "win32") {
        if (process.listenerCount("SIGTERM"))
          process.emit("SIGTERM", "SIGTERM");
        else process.exit(0);
      } else process.kill(process.pid, "SIGTERM");
    });
  };
  process.on("SIGINT", signals.handler);
  process.on(
    process.platform === "win32" ? "SIGBREAK" : "SIGQUIT",
    signals.handler,
  );
}
function removeExitSignals() {
  if (owned.size || !signals.handler) return;
  process.removeListener("SIGINT", signals.handler);
  process.removeListener(
    process.platform === "win32" ? "SIGBREAK" : "SIGQUIT",
    signals.handler,
  );
  signals.handler = undefined;
  signals.closing = false;
}
function key(dbPath: string, researchId: string) {
  return resolve(dbPath) + "\0" + researchId;
}

/** Attach to a manager in this host, or claim an unowned research atomically. */
export async function ensureOwnedResearch(
  dbPath: string,
  researchId: string,
  prepare?: (store: Store, mutation: Mutation) => void,
): Promise<void> {
  if (lifecycle.closing)
    throw new Error("Pi is shutting down; research cannot start");
  const identity = key(dbPath, researchId);
  const existing = owned.get(identity);
  if (existing) {
    if (existing.closing)
      throw new Error("This research is still shutting down");
    if (prepare)
      throw new Error(
        "This research is already starting or running in this Pi process.",
      );
    return existing.ready;
  }
  const store = new Store(resolve(dbPath));
  let ready!: () => void;
  let rejectReady!: (error: unknown) => void;
  let didBecomeReady = false;
  const readyPromise = new Promise<void>((resolve, reject) => {
    ready = () => {
      didBecomeReady = true;
      resolve();
    };
    rejectReady = reject;
  });
  const supervisor = new Supervisor(store, researchId, {
    onReady: ready,
    prepare: prepare ? (mutation) => prepare(store, mutation) : undefined,
  });
  const entry: OwnedResearch = {
    supervisor,
    ready: readyPromise,
    done: Promise.resolve(),
    closing: false,
  };
  owned.set(identity, entry);
  installExitSignals();
  entry.done = supervisor
    .run()
    .catch((error) => {
      entry.error = error;
      if (!didBecomeReady) rejectReady(error);
      // The manager records failures in SQLite; don't throw into Pi's event loop.
    })
    .finally(() => {
      if (!didBecomeReady)
        rejectReady(new Error("Research closed before startup completed"));
      owned.delete(identity);
      removeExitSignals();
      store.close();
    });
  return readyPromise;
}

export function getOwnedSession(
  dbPath: string,
  researchId: string,
  target = "researcher",
): ResearchSession | undefined {
  return owned.get(key(dbPath, researchId))?.supervisor.getSession(target);
}

async function stopEntries(
  entries: OwnedResearch[],
  timeoutMs: number,
  reason: "normal_exit" | "user_stop",
): Promise<boolean> {
  for (const entry of entries) {
    entry.closing = true;
    entry.supervisor.stop(timeoutMs, reason);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.allSettled(entries.map((entry) => entry.done)).then(() => true),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs + 250);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Stop only this host's selected research; Pi remains able to start another. */
export async function stopOwnedResearch(
  dbPath: string,
  researchId: string,
  timeoutMs = 5000,
): Promise<void> {
  const entry = owned.get(key(dbPath, researchId));
  if (!entry)
    throw new Error("This research is not running in this Pi process.");
  if (!(await stopEntries([entry], timeoutMs, "user_stop")))
    throw new Error(
      "Research is still stopping; final records are not yet confirmed. Check again before starting another research.",
    );
  if (entry.error) throw entry.error;
}

/** Pi exit uses the same cleanup, and additionally prevents any new starts. */
export async function shutdownOwnedResearches(timeoutMs = 5000): Promise<void> {
  lifecycle.closing = true;
  await stopEntries([...owned.values()], timeoutMs, "normal_exit");
}
