import type {
  ExtensionAPI,
  ExtensionContext,
  Theme,
} from "@earendil-works/pi-coding-agent";
import {
  isKeyRelease,
  matchesKey,
  visibleWidth,
  truncateToWidth,
  type TUI,
  type TuiMouseEvent,
} from "@earendil-works/pi-tui";
import {
  shortcutHints,
  type Shortcut,
  elapsed,
  fit,
  highlight,
  label,
  modelLabel,
  spread,
  stateName,
  taskTitle,
} from "./presentation.js";
import { showAgents, type PanelManager } from "./ui.js";
import { taskView, type Row } from "./task-tree.js";

// Only handle navigation in Pi's empty editor, never in a dialog or completion menu.
function editorAvailable(tui: TUI) {
  if (
    !("getFocusedComponent" in tui) ||
    typeof tui.getFocusedComponent !== "function"
  )
    return false;
  const editor = tui.getFocusedComponent();
  return (
    typeof editor?.getText === "function" && !editor.isShowingAutocomplete?.()
  );
}

type DockRow = Row & { children?: number };

// Size columns to their content and leave the rest of the row to the title.
// Type, state and model appear only while titles keep up to 40 columns, so
// they never shorten a typical title. Measure every row, so scrolling never
// shifts the columns.
function columnWidths(rows: DockRow[], width: number) {
  const widest = (text: (row: DockRow) => string) =>
    rows.reduce((n, row) => Math.max(n, visibleWidth(text(row))), 0);
  const longest = widest(
    ({ agent, prefix, children }) =>
      prefix + label(agent.description) + (children ? ` (+${children})` : ""),
  );
  let title = width - 5; // marker, icon and right margin
  const column = (size: number, minimum: number, smallest = size) => {
    const room = title - Math.min(longest, minimum) - 2;
    if (room < smallest) return 0;
    size = Math.min(size, room);
    title -= size + 2;
    return size;
  };
  const time = column(7, 24);
  const role =
    time &&
    column(
      Math.min(
        16,
        widest((row) => label(row.agent.agent_type)),
      ),
      40,
    );
  // The icon already shows the state, so its name comes after the type.
  const status =
    role &&
    column(
      widest((row) => row.agent.status),
      40,
    );
  const models = widest((row) => modelLabel(row.agent));
  const model = status && column(models, 40, Math.min(models, 20));
  return { role, model, status, time };
}

function taskLine(
  theme: Theme,
  row: DockRow,
  width: number,
  columns: ReturnType<typeof columnWidths>,
  selected: boolean,
) {
  const { agent, children, prefix } = row;
  const { role, model, status, time } = columns;
  const cells: string[] = [];
  if (role) cells.push(theme.fg("muted", fit(label(agent.agent_type), role)));
  if (model)
    cells.push(theme.fg("muted", fit(modelLabel(agent, model), model)));
  if (status) cells.push(fit(stateName(theme, agent.status), status));
  if (time) cells.push(theme.fg("muted", elapsed(agent).padStart(time)));
  const metadata = cells.map((cell) => "  " + cell).join("") + " ";
  const badge = children ? theme.fg("accent", ` (+${children})`) : "";
  const guide = prefix.length > width / 3 ? "… " : prefix;
  const title =
    (selected ? theme.fg("accent", "› ") : "  ") +
    theme.fg("borderMuted", guide) +
    taskTitle(
      theme,
      agent,
      selected,
      width - 2 - guide.length - visibleWidth(badge + metadata),
    );
  const line = spread(title + badge, metadata, width);
  return selected ? highlight(theme, line) : line;
}

export function registerPanel(pi: ExtensionAPI) {
  let dock: { open(): Promise<void>; refresh(): void } | undefined;
  pi.registerCommand("subagents", {
    description: "View subagents and their conversations in full screen",
    handler: async () => {
      if (!dock)
        throw new Error("Open /subagents in Pi's interactive terminal.");
      await dock.open();
    },
  });
  return {
    refresh: () => dock?.refresh(),
    mount(ctx: ExtensionContext, manager: PanelManager) {
      ctx.ui.setWidget(
        "subagents",
        (tui, theme) => {
          let expanded = false;
          let full = false;
          let selected: string | undefined;
          const tasks = taskView(manager);
          let rows: Row[] = [];
          let visible: Row[] = [];
          let first = 0;

          let timer: ReturnType<typeof setInterval> | undefined;
          const refresh = () => tui.requestRender();
          function toggle() {
            expanded = !expanded;
            selected = expanded
              ? (selected ?? tasks.current.rows[0]?.agent.id)
              : undefined;
            first = 0;
            refresh();
          }
          function updateTree() {
            tasks.invalidate();
            refresh();
          }
          dock = { open, refresh: updateTree };
          function move(delta: number) {
            const pos = rows.findIndex((row) => row.agent.id === selected);
            const index =
              pos < 0 ? first : Math.min(rows.length - 1, pos + delta);
            selected = rows[index]?.agent.id;
            refresh();
          }
          function activateSelection() {
            if (expanded) void open(selected);
            else toggle();
          }
          async function open(id?: string) {
            if (full) return;
            full = true;
            try {
              await showAgents(
                ctx,
                manager,
                id,
                tasks,
                pi.getSettings().fullscreenScrollbar,
              );
              expanded = false;
              selected = undefined;
              first = 0;
            } catch (error) {
              ctx.ui.notify(String(error), "error");
            } finally {
              full = false;
              refresh();
            }
          }
          const unsubscribe = ctx.ui.onTerminalInput((input) => {
            if (
              full ||
              isKeyRelease(input) ||
              ctx.ui.getEditorText() ||
              !editorAvailable(tui)
            )
              return;
            // Pi owns scrollback, including while a task is selected.
            if (matchesKey(input, "pageUp") || matchesKey(input, "pageDown"))
              return;
            if (rows.length && matchesKey(input, "down")) move(1);
            else if (selected && matchesKey(input, "up")) move(-1);
            else if ((selected || expanded) && matchesKey(input, "escape")) {
              if (expanded) toggle();
              else {
                selected = undefined;
                refresh();
              }
            } else if (selected && matchesKey(input, "enter"))
              activateSelection();
            else {
              // Let Pi process typing, paste, editor shortcuts and slash commands.
              if (selected) {
                selected = undefined;
                refresh();
              }
              return;
            }
            return { consume: true };
          });
          return {
            invalidate() {},
            dispose() {
              unsubscribe();
              clearInterval(timer);
              if (dock?.refresh === updateTree) dock = undefined;
            },
            handleMouse(event: TuiMouseEvent) {
              if (full || !editorAvailable(tui)) return;
              if (event.type === "press" && event.button === "left")
                return { handled: true };
              if (event.type === "wheel" && rows.length) {
                move(Math.sign(event.wheelDelta ?? 0));
              } else if (event.type === "click" && event.button === "left") {
                if (event.y === 0) toggle();
                else {
                  const row = visible[event.y - 1];
                  if (!row) return;
                  selected = row.agent.id;
                  if (event.clickCount === 2) activateSelection();
                }
              } else return;
              return { handled: true, render: true };
            },
            render(width: number) {
              const { running, compact, rows: tree } = tasks.current;
              if (running && !timer)
                timer = setInterval(() => {
                  if (!full) refresh();
                }, 1000);
              if (!running && timer) {
                clearInterval(timer);
                timer = undefined;
              }
              rows = expanded ? tree : compact;
              if (!expanded && !rows.length) {
                selected = undefined;
                visible = [];
                return [];
              }
              const index = rows.findIndex((row) => row.agent.id === selected);
              if (index < 0) selected = undefined;
              const limit = Math.max(
                1,
                Math.min(
                  expanded ? 9 : 3,
                  Math.floor(tui.terminal.rows / 3) - 1,
                ),
              );
              first =
                index < 0
                  ? Math.min(first, Math.max(0, rows.length - limit))
                  : Math.max(
                      index - limit + 1,
                      Math.min(index, first, Math.max(0, rows.length - limit)),
                    );
              visible = rows.slice(first, first + limit);
              const extra = rows.length - visible.length;
              const range = extra
                ? `${first + 1}–${first + visible.length}/${tree.length}`
                : `${tree.length} total`;
              const heading =
                " " +
                theme.bold(
                  theme.fg("accent", expanded ? "▾ Subagents" : "▸ Subagents"),
                ) +
                theme.fg("muted", `  ${running} running`);
              const position = theme.fg(
                "muted",
                expanded ? "    " + range : extra ? `    +${extra} more` : "",
              );
              const title =
                visibleWidth(heading + position) <= width
                  ? heading + position
                  : heading;
              const keys: Shortcut[] = selected
                ? [
                    ["↑↓", "Select", 2],
                    ["Enter", expanded ? "View" : "Expand", 1],
                    ["Esc", expanded ? "Collapse" : "Back", 0],
                  ]
                : [
                    ["↓", "Select", expanded ? 1 : 0],
                    expanded
                      ? ["Esc", "Collapse", 0]
                      : ["/subagents", "Full screen", 1],
                  ];
              const room = width - visibleWidth(title) - 3;
              const help =
                (ctx.ui.getEditorText()
                  ? theme.fg("muted", "Click to select   Double-click to open")
                  : shortcutHints(theme, keys, room)) + " ";
              const header =
                visibleWidth(help) - 1 <= room
                  ? spread(title, help, width)
                  : title;
              const columns = columnWidths(rows, width);
              const lines = visible.map((row) =>
                taskLine(theme, row, width, columns, row.agent.id === selected),
              );
              if (!rows.length)
                lines.push(theme.fg("muted", "  No subagents yet"));
              return [header, ...lines].map((s) =>
                truncateToWidth(s, width, "…"),
              );
            },
          };
        },
        { placement: "belowEditor" },
      );
    },
  };
}
