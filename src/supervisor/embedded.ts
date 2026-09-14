import { resolve } from "node:path";
import { Store } from "../store/index.js";
import { Supervisor } from "./main.js";
import type { ResearchSession } from "../pi/session.js";

interface OwnedResearch {
  supervisor: Supervisor;
  ready: Promise<void>;
  done: Promise<void>;
  closing: boolean;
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
): Promise<void> {
  if (lifecycle.closing)
    throw new Error("Pi is shutting down; research cannot start");
  const identity = key(dbPath, researchId);
  const existing = owned.get(identity);
  if (existing) {
    if (existing.closing)
      throw new Error("This research is still shutting down");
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
  const supervisor = new Supervisor(store, researchId, { onReady: ready });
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

/** Host exit only. Closing a view or refreshing Researcher must not call this. */
export async function shutdownOwnedResearches(timeoutMs = 5000): Promise<void> {
  // Also blocks a start still awaiting task validation before registry entry.
  lifecycle.closing = true;
  const entries = [...owned.values()];
  for (const entry of entries) {
    entry.closing = true;
    entry.supervisor.stop(timeoutMs);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.allSettled(entries.map((entry) => entry.done)),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs + 250);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
