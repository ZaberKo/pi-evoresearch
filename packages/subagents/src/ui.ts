import type {
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  stripTerminalSequences,
  truncateToWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { AgentManager, Info } from "./runtime-types.js";

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      switch (block.type) {
        case "text":
          return block.text;
        case "image":
          return "[image]";
        case "toolCall":
          return block.name + " " + JSON.stringify(block.arguments);
        default:
          return "";
      }
    })
    .filter(Boolean)
    .join("\n");
}

export function transcript(entries: SessionEntry[]) {
  const lines: string[] = [];
  for (const entry of entries) {
    if (entry.type === "custom_message") lines.push(contentText(entry.content));
    if (entry.type !== "message") continue;
    const m = entry.message;
    if (m.role === "system") continue;
    const label = m.role === "toolResult" ? m.toolName : m.role;
    const content = "content" in m ? contentText(m.content) : "";
    if (content) lines.push(`${label}\n${content}`);
  }
  return stripTerminalSequences(lines.join("\n\n"));
}

export function taskTree(agents: Info[], root: string) {
  const children = new Map<string, Info[]>();
  for (const agent of agents) {
    const group = children.get(agent.parent_id) ?? [];
    group.push(agent);
    children.set(agent.parent_id, group);
  }
  const rows: { agent: Info; depth: number }[] = [];
  function visit(parent: string, depth: number) {
    for (const agent of children.get(parent) ?? []) {
      rows.push({ agent, depth });
      visit(agent.id, depth + 1);
    }
  }
  visit(root, 0);
  return rows;
}

function stats(a: Info) {
  const seconds = Math.floor(((a.ended ?? Date.now()) - a.started) / 1000);
  return [
    a.status,
    `${seconds}s`,
    `${a.tokens} tokens`,
    a.model,
    a.effort,
  ].join(" · ");
}

export type PanelManager = Pick<
  AgentManager,
  "rootId" | "all" | "entries" | "status" | "stop"
>;

export async function showAgents(ctx: ExtensionContext, manager: PanelManager) {
  if (ctx.mode !== "tui")
    throw new Error("Open /subagents in Pi's interactive terminal.");
  if (!manager.all().length)
    return ctx.ui.notify("No subagents in this conversation.", "info");
  await ctx.ui.custom<void>(
    (tui, theme, _bindings, done) => {
      let selected = 0;
      let detail: string | undefined;
      let offset = 0;
      // Reading a finished session reopens its JSONL. Keep only the visible
      // transcript until its task changes or the terminal is resized.
      let finished: { key: string; lines: string[] } | undefined;
      function conversation(agent: Info, width: number) {
        const key = [agent.id, agent.started, agent.ended, width].join("/");
        if (agent.status !== "running" && finished?.key === key)
          return finished.lines;
        const text = transcript(manager.entries(agent.id));
        const lines = wrapTextWithAnsi(text, Math.max(1, width - 2));
        finished = agent.status === "running" ? undefined : { key, lines };
        return lines;
      }
      let stop: string[] = [];
      let busy = false;
      let error = "";

      function actionHint() {
        if (busy) return "Stopping…";
        if (stop.length === 1) return `Stop subtree ${stop[0]}? y/n`;
        if (stop.length > 1) return "Stop all subagents? y/n";
        if (detail) return "↑↓ Scroll   s Stop   Esc Back";
        return "↑↓ Navigate   Enter Conversation   s Stop   a Stop all   Esc Close";
      }

      let rows = taskTree(manager.all(), manager.rootId);
      const timer = setInterval(() => tui.requestRender(), 500);
      const move = (by: number) => {
        if (detail) offset = Math.max(0, offset + by);
        else selected = Math.min(rows.length - 1, Math.max(0, selected + by));
      };
      return {
        invalidate() {},
        dispose() {
          clearInterval(timer);
        },
        handleInput(data) {
          if (busy) return;
          const enter = matchesKey(data, "enter");
          const back = matchesKey(data, "escape");
          const agent = rows[selected]?.agent;
          error = "";
          if (stop.length) {
            if (back || matchesKey(data, "n")) stop = [];
            else if (matchesKey(data, "y")) {
              busy = true;
              void Promise.all(
                stop.map((id) => manager.stop(manager.rootId, id)),
              )
                .catch((e) => {
                  error = String(e);
                })
                .finally(() => {
                  busy = false;
                  stop = [];
                  tui.requestRender();
                });
            }
          } else if (back) {
            if (detail) detail = undefined;
            else return done();
          } else if (enter && agent) {
            detail = agent.id;
            offset = 0;
          } else if (matchesKey(data, "up")) move(-1);
          else if (matchesKey(data, "down")) move(1);
          else if (matchesKey(data, "pageUp")) move(-10);
          else if (matchesKey(data, "pageDown")) move(10);
          else if (matchesKey(data, "s") && agent && agent.status !== "stopped")
            stop = [agent.id];
          else if (matchesKey(data, "a"))
            stop = manager
              .status(manager.rootId)
              .filter((a) => a.status !== "stopped")
              .map((a) => a.id);
          tui.requestRender();
        },
        render(width) {
          // Reserve two rows each for the title, task info and controls.
          const height = Math.max(1, tui.terminal.rows - 6);
          const focus = rows[selected]?.agent.id;
          rows = taskTree(manager.all(), manager.rootId);
          selected = Math.max(
            0,
            rows.findIndex((r) => r.agent.id === focus),
          );
          const agent = rows[selected]?.agent;
          let body: string[] = [];
          if (detail && agent) {
            let lines: string[];
            try {
              lines = conversation(agent, width);
            } catch (e) {
              lines = [String(e)];
            }
            offset = Math.min(offset, Math.max(0, lines.length - height));
            body = [
              stripTerminalSequences(agent.description),
              theme.fg("muted", stats(agent)),
              ...lines.slice(offset, offset + height),
            ];
          } else {
            const start = Math.max(0, selected - height + 1);
            body = rows
              .slice(start, start + height)
              .map(({ agent: a, depth }, i) => {
                const active = i + start === selected;
                const label = `${active ? "› " : "  "}${"  ".repeat(depth)}${a.id}  ${a.agent_type} · ${a.status}  ${stripTerminalSequences(a.description)}`;
                return active ? theme.fg("accent", theme.bold(label)) : label;
              });
            if (agent) body.push("", theme.fg("muted", stats(agent)));
          }
          const panel = [
            theme.bold(detail ? "Subagent " + detail : "Subagents"),
            "",
            ...body,
            "",
            theme.fg(
              error ? "error" : stop.length ? "warning" : "dim",
              error || actionHint(),
            ),
          ];
          // Own the whole overlay so Pi's editor and footer cannot cover the prompt.
          while (panel.length < tui.terminal.rows) panel.push("");
          return panel.map((line) =>
            truncateToWidth(line.replace(/[\r\n]/g, " "), width),
          );
        },
      };
    },
    {
      overlay: true,
      overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left" },
    },
  );
}
