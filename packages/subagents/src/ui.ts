import {
  type ExtensionContext,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  compositeTuiLine,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type ScrollViewScrollbar,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import { taskView, type Row } from "./task-tree.js";
import { Conversation } from "./conversation.js";
import {
  shortcutHints,
  type Shortcut,
  elapsed,
  fit,
  highlight,
  label,
  modelLabel,
  spread,
  state,
  stateIcon,
  taskTitle,
} from "./presentation.js";
import type { AgentManager, Info } from "./runtime-types.js";

export type PanelManager = Pick<
  AgentManager,
  "rootId" | "all" | "liveLeaf" | "entries" | "stop"
>;

// One row per task. Columns that would squeeze the title are left out, starting
// with the time and then the type. The conversation header has them all.
function treeColumns(rows: Row[], width: number) {
  let title = width - 5; // marker, icon and right margin
  const column = (size: number, minimum: number) => {
    if (title - size - 2 < minimum) return 0;
    title -= size + 2;
    return size;
  };
  const longest = Math.max(
    ...rows.map((row) => visibleWidth(label(row.agent.agent_type))),
  );
  const id = column(6, 14);
  const role = id && column(Math.min(12, longest), 22);
  const time = role && column(7, 28);
  return { role, id, time };
}

function taskLine(
  theme: Theme,
  row: Row,
  width: number,
  columns: ReturnType<typeof treeColumns>,
  selected: boolean,
  focused: boolean,
) {
  const { agent, prefix } = row;
  const { role, id, time } = columns;
  const guide = prefix.length > width / 3 ? "… " : prefix;
  const metadata =
    (role ? "  " + fit(label(agent.agent_type), role) : "") +
    (id ? "  " + fit(agent.id, id) : "") +
    (time ? "  " + elapsed(agent).padStart(time) : "") +
    " ";
  const title =
    (selected ? theme.fg(focused ? "accent" : "muted", "› ") : "  ") +
    theme.fg("borderMuted", guide) +
    taskTitle(
      theme,
      agent,
      selected,
      width - 2 - guide.length - visibleWidth(metadata),
    );
  const line = spread(title, theme.fg("muted", metadata), width);
  return selected ? highlight(theme, line) : line;
}

function details(theme: Theme, agent: Info, width: number, height: number) {
  const title = theme.bold(label(agent.description));
  const model = theme.fg("muted", modelLabel(agent, width));
  // Leave at least one row for the conversation.
  if (height < 7) return [title, model].slice(0, Math.max(0, height - 1));
  // The right side is shown only when both sides fit.
  function pair(left: string, right: string) {
    return visibleWidth(left) + visibleWidth(right) + 2 <= width
      ? spread(left, theme.fg("muted", right), width)
      : left;
  }
  const status = state(theme, agent.status);
  const id = theme.fg("muted", "  " + agent.id);
  const role = theme.fg("muted", "  " + label(agent.agent_type));
  const identity =
    visibleWidth(status + role + id) <= width
      ? status + role + id
      : status + id;
  const tokens = agent.tokens.toLocaleString("en-US") + " tokens";
  return [
    title,
    pair(identity, elapsed(agent)),
    pair(model, tokens),
    theme.fg("borderMuted", "─".repeat(width)),
  ];
}

function stopOptions(rows: Row[], index: number) {
  // A child can start or finish while the menu is open. Confirm only the
  // displayed set of tasks and runs, ignoring token and elapsed-time updates.
  function option(title: string, ids: string[], tasks: Info[], note = "") {
    return {
      title,
      note,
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
      option(
        `Stop ${selected.agent.id}${suffix}`,
        [selected.agent.id],
        branch,
        label(selected.agent.description),
      ),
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
        `Stop ${affected.size} task${affected.size === 1 ? "" : "s"} (all running and their subtasks)`,
        ids,
        rows.map((r) => r.agent).filter((a) => affected.has(a.id)),
      ),
    );
  }
  return options;
}

// Rows above and below the task tree and conversation: title, rule, rule, keys.
const chromeHeight = 4;
const splitWidth = 104;

export async function showAgents(
  ctx: ExtensionContext,
  manager: PanelManager,
  id?: string,
  tasks = taskView(manager),
  scrollbar: ScrollViewScrollbar = "auto",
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

      const openConversation = () =>
        new Conversation({
          scrollbar,
          scrollbarTrackStyle: (text) => theme.fg("scrollbarTrack", text),
          scrollbarThumbStyle: (text) => theme.fg("scrollbarThumb", text),
        });
      let conversation = openConversation();
      let first = 0;
      let capacity = 1;
      let left = 0;
      let page = 1;
      let jump: { x: number; y: number; width: number } | undefined;
      let track: { x: number; y: number; height: number } | undefined;
      let drag: ReturnType<Conversation["grabScrollbar"]>;
      let options: ReturnType<typeof stopOptions> = [];
      let choice = 0;
      let busy = false;
      let error = "";
      let timer: ReturnType<typeof setInterval> | undefined;

      function select(index: number) {
        index = Math.max(0, Math.min(index, rows.length - 1));
        if (index === selected) return;
        selected = index;
        drag = undefined;
        conversation.dispose();
        conversation = openConversation();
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
          chosen.ids.map((id) => manager.stop(manager.rootId, id, "user")),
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
        // The conversation beside the tree can be scrolled with the mouse and
        // shows these keys, so they must work without switching panes.
        else if (left && bindings.matches(data, "tui.altScreen.top"))
          conversation.scroll(-Infinity);
        else if (left && bindings.matches(data, "tui.altScreen.bottom"))
          conversation.scroll(Infinity);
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
      function handleScrollbar(event: TuiMouseEvent) {
        // A release is missed when the stop menu opens during a drag.
        if (event.type === "press") drag = undefined;
        if (drag && event.type === "drag") {
          if (track) drag(event.y - track.y);
          return { handled: true, render: true };
        }
        const over =
          !!track &&
          event.x === track.x &&
          event.y >= track.y &&
          event.y < track.y + track.height;
        conversation.view.setScrollbarActive(over);
        if (drag && event.type === "release") {
          drag = undefined;
          return { handled: true, render: true };
        }
        if (!over || event.type === "wheel") return;
        if (event.type === "press" && event.button === "left") {
          drag = conversation.grabScrollbar(event.y - track!.y);
          if (drag) return { handled: true, capture: true };
        }
        return { handled: true };
      }
      function handleMouse(event: TuiMouseEvent) {
        if (!busy && !options.length) {
          const handled = handleScrollbar(event);
          if (handled) return handled;
        }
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
          const index = first + event.y - 2;
          if (event.y < 2 || index >= Math.min(first + capacity, rows.length))
            return;
          select(index);
          reading = !left || event.clickCount === 2;
        } else reading = true;
        return { handled: true, render: true };
      }
      function hint(width: number) {
        if (busy) return theme.fg("warning", "Stopping…");
        if (error) return theme.fg("error", error);
        const keys: Shortcut[] = [];
        if (options.length)
          keys.push(
            ["↑↓", "Choose", 2],
            ["Enter", "Confirm", 1],
            ["Esc", "Cancel", 0],
          );
        else {
          keys.push(
            ["↑↓", reading ? "Scroll" : "Select", 2],
            ["PgUp/PgDn", "Page", 4],
          );
          if (!reading) keys.push(["Enter", "Read", 1]);
          else if (outputKeys)
            keys.push([
              outputKeys,
              conversation.expanded ? "Collapse" : "Expand",
              3,
            ]);
          // The first option is Cancel.
          const scopes = reading ? 0 : stopOptions(rows, selected).length - 1;
          const stoppable = rows[selected]!.agent.status !== "stopped";
          const stopKey: Shortcut = ["S", stoppable ? "Stop" : "Stop all", 3];
          if (scopes) keys.push(stopKey);
          keys.push(["Esc", reading ? "Tasks" : "Back", 0]);
          if (scopes > 1) {
            stopKey[1] = "Stop selected or all";
            if (visibleWidth(shortcutHints(theme, keys, Infinity)) >= width)
              stopKey[1] = "Stop";
          }
        }
        return shortcutHints(theme, keys, width - 1);
      }
      const focus = (focused: boolean, text: string) =>
        focused
          ? theme.fg("accent", theme.bold(text))
          : theme.fg("muted", text);
      function treeTitle(width: number) {
        const title =
          " " +
          focus(!reading, "Subagents") +
          theme.fg("muted", ` ${selected + 1}/${rows.length}`);
        const present = Object.entries(tasks.current.counts).filter(
          ([, count]) => count,
        ) as [Info["status"], number][];
        const icons = present.map(
          ([status, count]) =>
            "  " +
            stateIcon(theme, status) +
            theme.fg("muted", ` ${count.toLocaleString("en-US")}`),
        );
        // Name every state or none, so the counts always look alike.
        const named = icons.map(
          (text, i) => text + theme.fg("muted", " " + present[i]![0]),
        );
        const fits = (counts: string[]) =>
          visibleWidth(title + counts.join("")) <= width;
        if (fits(named)) return fit(title + named.join(""), width);
        if (fits(icons)) return fit(title + icons.join(""), width);
        const more = theme.fg("muted", " …");
        while (icons.length && !fits([...icons, more])) icons.pop();
        return fit(title + icons.join("") + more, width);
      }
      return {
        invalidate() {
          conversation.invalidate();
        },
        dispose() {
          clearInterval(timer);
          conversation.dispose();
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
          // Both panes get the same width, leaving one column for the divider.
          left = width >= splitWidth ? Math.floor((width - 3) / 2) : 0;
          const border = (text: string) => theme.fg("borderMuted", text);
          // The rule under the focused pane is highlighted.
          const rule = (joint: string, focused = false) => {
            if (!left) return border("─".repeat(width));
            const line = (columns: number, active: boolean) =>
              theme.fg(
                focused && active ? "accent" : "borderMuted",
                "─".repeat(columns),
              );
            return (
              line(left + 1, !reading) +
              border(joint) +
              line(width - left - 2, reading)
            );
          };
          const bodyHeight = Math.max(
            1,
            height - chromeHeight - options.length,
          );
          const listWidth = left || width;
          const detailWidth = Math.max(1, width - left - (left ? 4 : 2));
          const tree: string[] = [];
          const detail: string[] = [];
          if (left || !reading) {
            capacity = bodyHeight;
            const columns = treeColumns(rows, listWidth);
            first = Math.max(
              0,
              Math.min(first, selected, rows.length - capacity),
            );
            first = Math.max(first, selected - capacity + 1);
            for (const [i, row] of rows
              .slice(first, first + capacity)
              .entries()) {
              tree.push(
                taskLine(
                  theme,
                  row,
                  listWidth,
                  columns,
                  first + i === selected,
                  !reading,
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
          const title = left
            ? treeTitle(left) + border(" │ ") + focus(reading, "Conversation")
            : reading
              ? " " +
                focus(true, "Conversation") +
                theme.fg("muted", ` ${selected + 1}/${rows.length}`)
              : treeTitle(width);
          const lines = [title, rule("┼", true)];
          const pageTop = bodyHeight - page;
          track =
            left || reading
              ? { x: width - 1, y: lines.length + pageTop, height: page }
              : undefined;
          for (let i = 0; i < bodyHeight; i++) {
            const list = tree[i] ?? " ".repeat(listWidth);
            const preview =
              " " +
              fit(detail[i] ?? "", detailWidth) +
              conversation.scrollbarCell(i - pageTop);
            lines.push(
              left ? list + border(" │") + preview : reading ? preview : list,
            );
          }
          const heading = " Stop tasks ";
          let footer = options.length
            ? border("─") +
              theme.fg("warning", theme.bold(heading)) +
              border("─".repeat(Math.max(0, width - heading.length - 1)))
            : rule("┴");
          jump = undefined;
          if (
            (left || reading) &&
            !conversation.view.isFollowingEnd &&
            !options.length
          ) {
            // Centered below the conversation, like Pi's own button.
            const text = [
              ` ↓ Jump to latest message · ${latestKey} `,
              ` ↓ Latest · ${latestKey} `,
              " ↓ Latest ",
            ].find((text) => visibleWidth(text) <= detailWidth);
            if (text) {
              const size = visibleWidth(text);
              const x = width - 1 - Math.floor((detailWidth + size) / 2);
              jump = { x, y: lines.length, width: size };
              footer = compositeTuiLine(
                footer,
                theme.bg("selectedBg", theme.fg("text", text)),
                x,
                size,
                width,
              );
            }
          }
          lines.push(footer);
          for (const [i, option] of options.entries()) {
            const chosen = i === choice;
            const line = fit(
              (chosen ? theme.fg("accent", " › ") : "   ") +
                theme.fg(
                  option.ids.length ? "warning" : "text",
                  chosen ? theme.bold(option.title) : option.title,
                ) +
                (option.note ? theme.fg("muted", "  " + option.note) : ""),
              width,
            );
            lines.push(chosen ? highlight(theme, line) : line);
          }
          lines.push(" " + hint(width));
          return lines
            .slice(-height)
            .map((line) => truncateToWidth(line, width, "…"));
        },
      };
    },
    {
      overlay: true,
      overlayOptions: { width: "100%", maxHeight: "100%", anchor: "top-left" },
    },
  );
}
