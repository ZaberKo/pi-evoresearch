import type { SubagentOptions } from "@zaberchann/pi-subagents";

type Controller = Parameters<NonNullable<SubagentOptions["controller"]>>[0];

/** Role tools are created before the session binds its subagent manager. */
export class AssistantActivity {
  private controller?: Controller;

  readonly attach = (controller: Controller) => {
    this.controller = controller;
  };

  assertReady() {
    if (!this.controller)
      throw new Error(
        "Research session could not start its subagent manager. Check the Pi extension settings.",
      );
  }

  /** Includes completions still awaiting delivery to the parent. */
  count(): number {
    return this.controller?.count() ?? 0;
  }

  ready(nativeIdle: boolean): boolean {
    return nativeIdle && this.count() === 0;
  }

  async shutdown(): Promise<void> {
    await this.controller?.shutdown();
  }
}
