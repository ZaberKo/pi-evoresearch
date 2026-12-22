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
import { elapsed, fit, label, modelLabel, state } from "./presentation.js";
import { showAgents, taskTree, type PanelManager, type Row } from "./ui.js";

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

function compactRows(tree: Row[]) {
  const roots: (Row & { children: number })[] = [];
  for (const row of tree) {
    if (!row.depth) roots.push({ ...row, children: 0 });
    else roots.at(-1)!.children++;
  }
  return roots.filter((row) => row.agent.status === "running");
}

function taskLine(
  theme: Theme,
  row: Row & { children?: number },
  width: number,
  selected: boolean,
) {
  const { agent, children, prefix } = row;
  const time =
    width >= 48 ? theme.fg("muted", elapsed(agent).padStart(10) + " ") : "";
  const badge = children ? theme.fg("accent", ` (+${children})`) : "";
  const role =
    width >= 60 ? theme.fg("muted", fit(label(agent.agent_type), 12)) : "";
  const status =
    width >= 60
      ? fit(state(theme, agent.status), 15)
      : state(theme, agent.status) + " ";
  const name =
    theme.fg("borderMuted", prefix.length > width / 3 ? "… " : prefix) +
    label(agent.description);
  const line = (selected ? theme.fg("accent", "› ") : "  ") + name;
  const modelWidth = width >= 96 ? Math.min(46, width - 74) : 0;
  const model = modelWidth
    ? theme.fg("muted", fit(modelLabel(agent, modelWidth - 2), modelWidth))
    : "";
  const metadata = "  " + role + model + status + time;
  const available = Math.max(0, width - visibleWidth(metadata));
  const text =
    fit(
      truncateToWidth(line, Math.max(0, available - visibleWidth(badge))) +
        badge,
      available,
    ) + metadata;
  return selected ? theme.bg("selectedBg", text) : text;
}

export function registerPanel(pi: ExtensionAPI) {
  let dock: { toggle(): void; refresh(): void } | undefined;
  pi.registerCommand("subagents", {
    description: "Expand or collapse the subagent tree",
    handler: async () => {
      if (!dock)
        throw new Error("Open /subagents in Pi's interactive terminal.");
      dock.toggle();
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
          let tree: Row[] = [];
          let compact: ReturnType<typeof compactRows> = [];
          let running = 0;
          let rows: Row[] = [];
          let visible: Row[] = [];
          let first = 0;

          let timer: ReturnType<typeof setInterval> | undefined;
          const refresh = () => tui.requestRender();
          function toggle() {
            expanded = !expanded;
            selected = expanded ? (selected ?? tree[0]?.agent.id) : undefined;
            first = 0;
            refresh();
          }
          function updateTree() {
            tree = taskTree(manager.all(), manager.rootId);
            compact = compactRows(tree);
            running = tree.filter(
              (row) => row.agent.status === "running",
            ).length;
            refresh();
          }
          dock = { toggle, refresh: updateTree };
          updateTree();
          function move(delta: number) {
            const pos = rows.findIndex((row) => row.agent.id === selected);
            const index =
              pos < 0 ? first : Math.min(rows.length - 1, pos + delta);
            selected = rows[index]?.agent.id;
            refresh();
          }
          async function open() {
            if (!expanded) return toggle();
            full = true;
            try {
              selected = await showAgents(ctx, manager, selected, true);
            } catch (error) {
              ctx.ui.notify(String(error), "error");
            } finally {
              full = false;
              updateTree();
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
            } else if (selected && matchesKey(input, "enter")) void open();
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
                  if (event.clickCount === 2) void open();
                }
              } else return;
              return { handled: true, render: true };
            },
            render(width: number) {
              if (running && !timer) timer = setInterval(refresh, 1000);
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
              const count = expanded
                ? `${running} running    ${range}`
                : extra
                  ? `+${extra} more`
                  : "";
              const title =
                " " +
                theme.bold(
                  theme.fg("accent", expanded ? "▾ Subagents" : "▸ Subagents"),
                ) +
                "  " +
                theme.fg("muted", count);
              const hint = ctx.ui.getEditorText()
                ? "Click to select   Double-click to open"
                : selected
                  ? `↑↓ Select   Enter ${expanded ? "View" : "Expand"}   Esc ${expanded ? "Collapse" : "Back"}`
                  : expanded
                    ? "↓ Select   /subagents Collapse"
                    : "↓ Select   /subagents";
              const help = theme.fg("muted", hint + " ");
              const header =
                visibleWidth(title) + visibleWidth(help) + 1 <= width
                  ? fit(title, width - visibleWidth(help)) + help
                  : title;
              const lines = visible.map((row) =>
                taskLine(theme, row, width, row.agent.id === selected),
              );
              if (!rows.length)
                lines.push(theme.fg("muted", "  No subagents yet"));
              return [header, ...lines].map((s) => truncateToWidth(s, width));
            },
          };
        },
        { placement: "belowEditor" },
      );
    },
  };
}
