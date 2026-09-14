import { AsyncLocalStorage } from "node:async_hooks";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Provider } from "@earendil-works/pi-ai";
export interface RuntimeBinding {
  providers: Provider[];
  queryTools: ToolDefinition[];
  helperInstructions?: (context: ExtensionContext) => string | undefined;
  guard?: (
    event: ToolCallEvent,
    context: ExtensionContext,
  ) => Promise<{ block: true; reason: string } | void>;
}
/** Owned by evoresearch, deliberately independent of Pi and subagents private fields. */
const KEY = Symbol.for("pi-evoresearch.runtime-bridge.v1");
type Registry = Map<string, RuntimeBinding>;
const SCOPE = Symbol.for("pi-evoresearch.runtime-scope.v1");
function scope(): AsyncLocalStorage<string> {
  const root = globalThis as typeof globalThis & {
    [SCOPE]?: AsyncLocalStorage<string>;
  };
  return (root[SCOPE] ??= new AsyncLocalStorage<string>());
}
export function withRuntimeScope<T>(key: string, run: () => T): T {
  return scope().run(key, run);
}
export function captureRuntimeScope(): <T>(run: () => T) => T {
  const key = scope().getStore();
  return (run) =>
    key === undefined ? scope().exit(run) : withRuntimeScope(key, run);
}
export function hasRuntimeBinding(): boolean {
  const key = scope().getStore();
  return key !== undefined && registry().has(key);
}
function registry(): Registry {
  const root = globalThis as typeof globalThis & { [KEY]?: Registry };
  return (root[KEY] ??= new Map());
}
export function bindRuntime(key: string, binding: RuntimeBinding): () => void {
  if (registry().has(key))
    throw new Error("An evoresearch runtime binding already exists for " + key);
  registry().set(key, binding);
  return () => {
    if (registry().get(key) === binding) registry().delete(key);
  };
}
/** Role and helper callbacks inherit their owning research scope without changing process globals. */
export default function runtimeBridge(pi: ExtensionAPI): void {
  const key = scope().getStore();
  const binding = key === undefined ? undefined : registry().get(key);
  if (!binding) return;
  for (const provider of binding.providers) pi.registerProvider(provider);
  for (const tool of binding.queryTools) pi.registerTool(tool);
  if (binding.helperInstructions)
    pi.on("before_agent_start", (event, context) => {
      const instructions = binding.helperInstructions?.(context);
      if (instructions)
        return { systemPrompt: event.systemPrompt + "\n\n" + instructions };
    });
  const guard = binding.guard;
  if (guard)
    pi.on("tool_call", async (event, context) => {
      try {
        return await guard(event, context);
      } catch (error) {
        return {
          block: true,
          reason:
            "Research scope guard failed: " +
            (error instanceof Error ? error.message : String(error)),
        };
      }
    });
}
