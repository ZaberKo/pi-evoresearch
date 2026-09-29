import { AsyncLocalStorage } from "node:async_hooks";
import { formatWithOptions } from "node:util";

const levels = ["debug", "log", "info", "warn", "error"] as const;
export interface SessionDiagnostic {
  level: (typeof levels)[number];
  message: string;
}
type Sink = (diagnostic: SessionDiagnostic) => void;

// Background extensions share the host's terminal. Route only console calls
// originating in a research session; never redirect Pi's terminal writes or
// unrelated host logs. AsyncLocalStorage also covers extension timers and
// concurrent sessions. Share the router across extension reloads.
const key = Symbol.for("pi-evoresearch.session-console");
function scope(): AsyncLocalStorage<Sink> {
  const root = globalThis as typeof globalThis & {
    [key]?: AsyncLocalStorage<Sink>;
  };
  if (root[key]) return root[key];
  const storage = (root[key] = new AsyncLocalStorage<Sink>());
  for (const level of levels) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      const sink = storage.getStore();
      if (!sink) return original(...args);
      sink({ level, message: formatWithOptions({ colors: false }, ...args) });
    };
  }
  return storage;
}

export function withSessionConsole<T>(sink: Sink, run: () => T): T {
  return scope().run(sink, run);
}
