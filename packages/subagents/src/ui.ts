import {
  type ExtensionContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  compositeTuiLine,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { taskView, type Row } from "./task-tree.js";
import { Conversation } from "./conversation.js";
import {
  shortcutHint,
  elapsed,
  fit,
  label,
  modelLabel,
  state,
} from "./presentation.js";
import type { AgentManager, Info } from "./runtime-types.js";

export type PanelManager = Pick<
  AgentManager,
  "rootId" | "all" | "liveLeaf" | "entries" | "stop"
>;

function taskLines(theme: Theme, row: Row, selected: boolean, width: number) {
  const { agent, prefix, continuation } = row;
  const gutter = prefix.length > width / 3 ? "… " : prefix;
  const marker = selected ? theme.fg("accent", "› ") : "  ";
  const title =
    marker +
    theme.fg("borderMuted", gutter) +
    theme.bold(label(agent.description));
  const indent =
    "  " +
    theme.fg(
      "borderMuted",
      continuation.length > width / 3 ? "… " : continuation,
    );
  const time = theme.fg("muted", elapsed(agent) + " ");
  const identity =
    indent +
    state(theme, agent.status) +
    theme.fg("muted", `  ${label(agent.agent_type)}  ${agent.id}`);
  const meta =
    width < 38 ? identity : fit(identity, width - visibleWidth(time)) + time;
  return [title, meta].map((text) => {
    const line = fit(text, width);
    return selected ? theme.bg("selectedBg", line) : line;
  });
}

function details(theme: Theme, agent: Info, width: number, height: number) {
  const title = theme.bold(label(agent.description));
  const model = theme.fg("muted", modelLabel(agent, width));
  if (height < 7) return height >= 3 ? [title, model] : [title];
  function pair(left: string, right: string) {
    const space = width - visibleWidth(right);
    return space >= 18
      ? fit(left, space) + theme.fg("muted", right)
      : truncateToWidth(left, width);
  }
  const identity =
    state(theme, agent.status) +
    theme.fg("muted", "  " + label(agent.agent_type) + "  " + agent.id);
  const tokens = agent.tokens.toLocaleString("en-US") + " tokens";
  return [
    title,
    pair(identity, elapsed(agent)),
    visibleWidth(model) + visibleWidth(tokens) + 2 <= width
      ? pair(model, tokens)
      : model,
    theme.fg("borderMuted", "─".repeat(width)),
  ];
}

function stopOptions(rows: Row[], index: number) {
  // A child can start or finish while the menu is open. Confirm only the
  // displayed set of tasks and runs, ignoring token and elapsed-time updates.
  function option(title: string, ids: string[], tasks: Info[]) {
    return {
      title,
      ids,
      scope: tasks.map((a) => [a.id, a.started, a.status].join("/")).join(","),
    };
  }
  const options = [option("Cancel", [], [])];
  const selected = rows[index]!;
  const branch: Info[] = [selected.agent];
  for (const row of rows.slice(index + 1)) {
    if (row.depth <= selected.depth) break;
    branch.push(row.agent);
  }
  if (selected.agent.status !== "stopped") {
    const children = branch
      .slice(1)
      .filter((a) => a.status !== "stopped").length;
    const suffix = children
      ? ` and ${children} subtask${children === 1 ? "" : "s"}`
      : "";
    options.push(
      option(`Stop ${selected.agent.id}${suffix}`, [selected.agent.id], branch),
    );
  }
  // Stopping a parent is recursive. Avoid requesting the same stop twice.
  const ids: string[] = [];
  const affected = new Set<string>();
  for (const { agent } of rows) {
    if (agent.status === "stopped") continue;
    if (affected.has(agent.parent_id)) affected.add(agent.id);
    else if (agent.status === "running") {
      ids.push(agent.id);
      affected.add(agent.id);
    }
  }
  if (ids.length && !(ids.length === 1 && ids[0] === selected.agent.id)) {
    options.push(
      option(
        `Stop all running tasks and their subtasks (${affected.size})`,
        ids,
        rows.map((r) => r.agent).filter((a) => affected.has(a.id)),
      ),
    );
  }
  return options;
}

const splitWidth = 104;

export async function showAgents(
  ctx: ExtensionContext,
  manager: PanelManager,
  id?: string,
  tasks = taskView(manager),
): Promise<void> {
  if (ctx.mode !== "tui")
    throw new Error("Open /subagents in Pi's interactive terminal.");
  if (!tasks.current.rows.length) {
    ctx.ui.notify("No subagents in this conversation.", "info");
    return;
  }
  return ctx.ui.custom<void>(
    (tui, theme, bindings, done) => {
      const latestKey = bindings.getKeys("tui.altScreen.bottom")[0] ?? "end";
      const outputKeys = bindings.getKeys("app.tools.expand").join("/");
      let rows = tasks.current.rows;
      let selected = Math.max(
        0,
        rows.findIndex((r) =>
          id ? r.agent.id === id : r.agent.status === "running",
        ),
      );
      let reading = !!id && tui.terminal.columns < splitWidth;

      let conversation = new Conversation();
      let first = 0;
      let capacity = 1;
      let rowHeight = 2;
      let left = 0;
      let page = 1;
      let jump: { x: number; y: number; width: number } | undefined;
      let options: ReturnType<typeof stopOptions> = [];
      let choice = 0;
      let busy = false;
      let error = "";
      let timer: ReturnType<typeof setInterval> | undefined;

      function select(index: number) {
        index = Math.max(0, Math.min(index, rows.length - 1));
        if (index === selected) return;
        selected = index;
        conversation = new Conversation();
      }
      function move(delta: number) {
        if (options.length) {
          choice = Math.max(0, Math.min(options.length - 1, choice + delta));
        } else if (reading) conversation.scroll(delta);
        else select(selected + delta);
      }
      function stop() {
        const chosen = options[choice]!;
        options = [];
        if (!chosen.ids.length) return;
        tasks.invalidate();
        const latest = tasks.current.rows;
        const index = latest.findIndex(
          (r) => r.agent.id === rows[selected]!.agent.id,
        );
        const current =
          index < 0 ? undefined : stopOptions(latest, index)[choice];
        if (!current || current.scope !== chosen.scope) {
          error = "Tasks changed. Press S to choose again.";
          return;
        }
        busy = true;
        void Promise.all(
          chosen.ids.map((id) => manager.stop(manager.rootId, id)),
        )
          .catch((e) => {
            error = label(String(e));
          })
          .finally(() => {
            tasks.invalidate();
            busy = false;
            tui.requestRender();
          });
      }
      function handleInput(data: string) {
        if (busy) return;
        error = "";
        const back = matchesKey(data, "escape");
        const enter = matchesKey(data, "enter");
        const up = matchesKey(data, "up");
        const down = matchesKey(data, "down");
        if (options.length) {
          if (up || down) move(up ? -1 : 1);
          else if (back) options = [];
          else if (enter) stop();
        } else if (back && !reading) return done();
        else if (back || matchesKey(data, "left")) reading = false;
        else if (matchesKey(data, "tab")) reading = !reading;
        else if (enter || matchesKey(data, "right")) reading = true;
        else if (
          (reading || left) &&
          bindings.matches(data, "app.tools.expand")
        ) {
          conversation.toggleOutput();
        } else if (reading) {
          const half = Math.max(1, Math.floor(page / 2));
          if (
            bindings.matches(data, "tui.altScreen.top") ||
            matchesKey(data, "home")
          )
            move(-Infinity);
          else if (
            bindings.matches(data, "tui.altScreen.bottom") ||
            matchesKey(data, "end")
          )
            move(Infinity);
          else if (bindings.matches(data, "tui.altScreen.pageUp")) move(-page);
          else if (bindings.matches(data, "tui.altScreen.pageDown")) move(page);
          else if (bindings.matches(data, "tui.altScreen.halfPageUp"))
            move(-half);
          else if (bindings.matches(data, "tui.altScreen.halfPageDown"))
            move(half);
          else if (up || bindings.matches(data, "tui.altScreen.lineUp"))
            move(-1);
          else if (down || bindings.matches(data, "tui.altScreen.lineDown"))
            move(1);
        } else if (up || down) move(up ? -1 : 1);
        else if (matchesKey(data, "home")) move(-Infinity);
        else if (matchesKey(data, "end")) move(Infinity);
        else if (matchesKey(data, "pageUp") || matchesKey(data, "pageDown")) {
          const delta = matchesKey(data, "pageUp") ? -capacity : capacity;
          first += delta;
          move(delta);
        } else if (matchesKey(data, "s")) {
          const choices = stopOptions(rows, selected);
          if (choices.length > 1) {
            options = choices;
            choice = 0;
          }
        }
        tui.requestRender();
      }
      function handleMouse(event: TuiMouseEvent) {
        if (
          busy ||
          options.length ||
          (event.type === "press" &&
            event.button === "left" &&
            (left ? event.x < left : !reading))
        )
          return { handled: true };
        if (
          event.type !== "wheel" &&
          (event.type !== "click" || event.button !== "left")
        )
          return;
        if (
          event.type === "click" &&
          jump &&
          event.y === jump.y &&
          event.x >= jump.x &&
          event.x < jump.x + jump.width
        ) {
          conversation.scroll(Infinity);
          return { handled: true, render: true };
        }
        const tree = left ? event.x < left : !reading;
        if (event.type === "wheel") {
          if (tree) select(selected + Math.sign(event.wheelDelta ?? 0));
          else conversation.scroll(event.wheelDelta ?? 0);
        } else if (tree) {
          const index = first + Math.floor((event.y - 2) / rowHeight);
          if (
            event.y < 2 ||
            (event.y - 2) % rowHeight >= 2 ||
            index >= Math.min(first + capacity, rows.length)
          )
            return;
          select(index);
          reading = !left || event.clickCount === 2;
        } else reading = true;
        return { handled: true, render: true };
      }
      function hint(width: number) {
        if (busy) return theme.fg("warning", "Stopping…");
        if (error) return theme.fg("error", error);
        const parts = options.length
          ? ["↑↓ Choose", "Enter Confirm", "Esc Cancel"]
          : reading
            ? [
                "↑↓ Scroll",
                "Esc Tasks",
                "PgUp/PgDn Page",
                ...(outputKeys ? [outputKeys + " Output"] : []),
              ]
            : ["↑↓ Select", "PgUp/PgDn Page", "Enter Read", "Esc Back"];
        const canStop = rows[selected]?.agent.status !== "stopped";
        const running = tasks.current.running;
        if (!reading && !options.length && (canStop || running)) {
          const both = canStop && running > 0 && width >= 85;
          parts.splice(
            3,
            0,
            both ? "S Stop selected or all" : canStop ? "S Stop" : "S Stop all",
          );
        }
        const gap = width < 48 ? "  " : "   ";
        let hint = "";
        for (const part of parts) {
          const i = part.indexOf(" ");
          const next =
            hint +
            (hint ? gap : "") +
            shortcutHint(theme, part.slice(0, i), part.slice(i + 1));
          if (visibleWidth(next) >= width) continue;
          hint = next;
        }
        return hint;
      }

      return {
        invalidate() {
          conversation.invalidate();
        },
        dispose() {
          clearInterval(timer);
        },
        handleInput,
        handleMouse,
        render(width: number) {
          const height = tui.terminal.rows;
          const snapshot = tasks.current;
          if (rows !== snapshot.rows) {
            const id = rows[selected]!.agent.id;
            rows = snapshot.rows;
            selected = Math.max(
              0,
              rows.findIndex((r) => r.agent.id === id),
            );
          }
          const agent = rows[selected]!.agent;
          const active = snapshot.running;
          if (active && !timer)
            timer = setInterval(() => tui.requestRender(), 500);
          if (!active && timer) {
            clearInterval(timer);
            timer = undefined;
          }
          left =
            width >= splitWidth ? Math.min(52, Math.floor(width * 0.4)) : 0;
          const divider = theme.fg("borderMuted", "─".repeat(width));
          const bodyHeight = Math.max(1, height - 4 - options.length);
          const listWidth = left || width;
          const detailWidth = Math.max(1, width - left - (left ? 4 : 2));
          rowHeight = height - 4 >= 3 * rows.length ? 3 : 2;
          const tree: string[] = [];
          const detail: string[] = [];
          if (left || !reading) {
            capacity = Math.max(1, Math.floor(bodyHeight / rowHeight));
            first = Math.max(
              0,
              Math.min(first, selected, rows.length - capacity),
            );
            first = Math.max(first, selected - capacity + 1);
            for (const [i, row] of rows
              .slice(first, first + capacity)
              .entries()) {
              tree.push(
                ...taskLines(theme, row, first + i === selected, listWidth),
              );
              if (rowHeight === 3)
                tree.push(
                  fit(
                    theme.fg("borderMuted", "  " + row.continuation),
                    listWidth,
                  ),
                );
            }
          }
          if (left || reading) {
            detail.push(...details(theme, agent, detailWidth, bodyHeight));
            page = Math.max(1, bodyHeight - detail.length);
            try {
              detail.push(
                ...conversation.render(manager, agent, tui, detailWidth, page),
              );
            } catch (e) {
              detail.push(theme.fg("error", label(String(e))));
            }
          }
          const nav = ` ${selected + 1}/${rows.length}`;
          const header =
            " Subagents" + nav + (active ? `   ● ${active} running` : "");
          const location = conversation.following
            ? agent.status === "running"
              ? "Live"
              : "Latest"
            : Math.round(
                (100 * conversation.offset) /
                  Math.max(1, conversation.maxOffset),
              ) + "%";
          const focus = (focused: boolean, text: string) =>
            focused
              ? theme.fg("accent", theme.bold(text))
              : theme.fg("muted", text);
          const title = left
            ? fit(focus(!reading, header), left) +
              " │ " +
              focus(reading, "Conversation") +
              "  " +
              theme.fg("muted", location)
            : reading
              ? " " + focus(true, "Conversation") + "  " + location
              : focus(true, header);
          const lines = [title, divider];
          for (let i = 0; i < bodyHeight; i++) {
            const preview = " " + fit(detail[i] ?? "", detailWidth) + " ";
            lines.push(
              left
                ? (tree[i] ?? " ".repeat(left)) +
                    theme.fg("borderMuted", " │") +
                    preview
                : reading
                  ? preview
                  : (tree[i] ?? ""),
            );
          }
          jump = undefined;
          let footer = divider;
          if ((left || reading) && !conversation.following && !options.length) {
            const label =
              detailWidth >= 30 + visibleWidth(latestKey)
                ? "Jump to latest message"
                : "Latest";
            const text = ` ↓ ${label} · ${latestKey} `;
            const size = visibleWidth(text);
            if (size <= detailWidth) {
              const x = width - 1 - Math.floor((detailWidth + size) / 2);
              jump = { x, y: lines.length, width: size };
              footer = compositeTuiLine(
                divider,
                theme.bg("selectedBg", theme.fg("text", text)),
                x,
                size,
                width,
              );
            }
          }
          lines.push(footer);
          for (const [i, option] of options.entries()) {
            lines.push(
              i === choice
                ? theme.bg(
                    "selectedBg",
                    fit(" › " + theme.bold(option.title), width),
                  )
                : "   " + theme.fg("warning", option.title),
            );
          }
          lines.push(" " + hint(width));
          return lines
            .slice(-height)
            .map((line) => truncateToWidth(line, width));
        },
      };
    },
    {
      overlay: true,
      overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left" },
    },
  );
}
