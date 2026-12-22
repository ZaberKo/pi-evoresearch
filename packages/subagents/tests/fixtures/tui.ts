import { previewPi } from "../../../../tests/support/preview-pi.js";
import { showAgents } from "../../src/ui.js";
import { previewTasks } from "./tasks.js";

await previewPi("pnpm --filter @zaberchann/pi-subagents dev:fixtures", [
  (pi) => {
    pi.on("session_start", async (_event, ctx) => {
      try {
        await showAgents(ctx, previewTasks(true));
      } finally {
        ctx.shutdown();
      }
    });
  },
]);
