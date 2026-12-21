import { matchesKey } from "@earendil-works/pi-tui";
import backgroundBash from "../../packages/background-bash/src/index.js";
import { previewNotifications } from "../../packages/background-bash/tests/fixtures/notifications.js";
import { showAgents } from "../../packages/subagents/src/ui.js";
import { previewTasks } from "../../packages/subagents/tests/fixtures/tasks.js";
import { previewPi } from "../support/preview-pi.js";

await previewPi("pnpm dev", backgroundBash, (pi) => {
  pi.on("session_start", (_event, ctx) => {
    const tasks = previewTasks();
    const messages = previewNotifications();
    let index = 0;
    let panelOpen = false;
    const next = () => {
      ctx.ui.setWidget("preview", [
        `B Next job (${index + 1}/${messages.length})   S Subagents   Esc Quit`,
      ]);
      pi.sendMessage(messages[index]!, { triggerTurn: false });
      index = (index + 1) % messages.length;
    };
    next();
    const unsubscribe = ctx.ui.onTerminalInput((input) => {
      if (panelOpen) return;
      if (matchesKey(input, "escape")) {
        unsubscribe();
        ctx.shutdown();
      } else if (matchesKey(input, "b") || matchesKey(input, "shift+b")) next();
      else if (matchesKey(input, "s") || matchesKey(input, "shift+s")) {
        panelOpen = true;
        void showAgents(ctx, tasks).finally(() => {
          panelOpen = false;
        });
      } else if (matchesKey(input, "pageUp") || matchesKey(input, "pageDown"))
        return;
      return { consume: true };
    });
  });
});
