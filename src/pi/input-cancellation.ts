import { AsyncLocalStorage } from "node:async_hooks";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";

const checks = new AsyncLocalStorage<{ check?: () => void }>();

export function withInputCancellation<T>(check: () => void, work: () => T): T {
  return checks.run({ check }, work);
}

/** Last input hook: cancellation must be checked before Pi queues the input. */
export const cancelledInputGuard: ExtensionFactory = (pi) => {
  pi.on("input", () => {
    const state = checks.getStore();
    const check = state?.check;
    // Later helper continuations share async ancestry, but own their input.
    if (state) state.check = undefined;
    try {
      check?.();
    } catch {
      // Pi's preflight callback reports the cancellation to the original caller.
      // Handling the input here prevents it from reaching another running turn.
      return { action: "handled" };
    }
  });
};
