import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { Snapshot } from "../protocol/index.js";
import { activeAgents, type AgentNode } from "./agents.js";
import { agentsView } from "./agents-view.js";
import type { Hint } from "./chrome.js";
import type { AgentRole } from "./conversation-pane.js";
import {
  settingsView,
  type DashboardDisplaySettings,
} from "./settings-view.js";
import { PanelViewport } from "./viewport.js";

/** The live delegation tree; opening a node shows its conversation. */
export class AgentsPage {
  private target = "researcher";
  private regions: { y: number; node: AgentNode }[] = [];

  constructor(
    private readonly deps: {
      theme: Theme;
      data: () => Snapshot | null;
      saved: () => boolean;
      open: (role: AgentRole, workerId?: string) => void;
      repaint: () => void;
    },
  ) {}

  private move(delta: number) {
    const data = this.deps.data();
    if (!data) return;
    const nodes = activeAgents(data, this.deps.saved());
    const index = Math.max(
      0,
      nodes.findIndex((node) => node.target === this.target),
    );
    this.target =
      nodes[Math.max(0, Math.min(nodes.length - 1, index + delta))]!.target;
    this.deps.repaint();
  }

  handleKey(input: string): boolean {
    const data = this.deps.data();
    if (matchesKey(input, "up") || matchesKey(input, "down"))
      this.move(matchesKey(input, "down") ? 1 : -1);
    else if (matchesKey(input, "enter")) {
      if (!data) this.deps.open("researcher");
      else {
        const nodes = activeAgents(data, this.deps.saved());
        const node =
          nodes.find((node) => node.target === this.target) ?? nodes[0]!;
        this.deps.open(node.role, node.workerId);
      }
    } else return false;
    return true;
  }

  /** `y` is relative to the page body. */
  handleMouse(
    event: TuiMouseEvent,
    y: number,
  ): TuiMouseEventResult | undefined {
    if (event.type === "wheel") {
      this.move(event.wheelDelta ?? 0);
      return { handled: true };
    }
    if (event.type !== "click" || event.button !== "left") return undefined;
    const region = this.regions.find((region) => region.y === y);
    if (!region) return undefined;
    this.target = region.node.target;
    this.deps.open(region.node.role, region.node.workerId);
    return { handled: true };
  }

  hints(): Hint[] {
    return [
      ["↑↓", "select"],
      ["Enter", "open"],
    ];
  }

  render(width: number, height: number): string[] {
    const data = this.deps.data();
    if (!data) return [];
    const view = agentsView({
      snapshot: data,
      saved: this.deps.saved(),
      target: this.target,
      theme: this.deps.theme,
      width,
      height,
    });
    this.target = view.target;
    this.regions = view.regions;
    return view.lines;
  }
}

/** Read-only effective configuration, scrolled by Pi's native ScrollView. */
export class SettingsPage {
  private readonly viewport: PanelViewport;

  constructor(
    private readonly deps: {
      theme: Theme;
      data: () => Snapshot | null;
      repaint: () => void;
      dashboard?: DashboardDisplaySettings;
    },
  ) {
    this.viewport = new PanelViewport(
      {
        render: (width) => {
          const data = this.deps.data();
          return data
            ? settingsView(
                data.research,
                this.deps.theme,
                width,
                this.deps.dashboard,
              )
            : [];
        },
        invalidate() {},
      },
      deps.repaint,
      "none",
    );
  }

  private scrollBy(delta: number) {
    this.viewport.scroll.scrollBy(delta);
    this.deps.repaint();
  }

  handleKey(input: string): boolean {
    const scroll = this.viewport.scroll;
    if (matchesKey(input, "pageUp") || matchesKey(input, "pageDown"))
      this.scrollBy(
        (matchesKey(input, "pageDown") ? 1 : -1) *
          Math.max(1, scroll.viewportHeight - 1),
      );
    else if (matchesKey(input, "up") || matchesKey(input, "down"))
      this.scrollBy(matchesKey(input, "down") ? 1 : -1);
    else if (matchesKey(input, "ctrl+home")) {
      scroll.scrollToStart();
      this.deps.repaint();
    } else if (matchesKey(input, "ctrl+end")) {
      scroll.scrollToEnd();
      this.deps.repaint();
    } else return false;
    return true;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "wheel") return undefined;
    this.scrollBy(event.wheelDelta ?? 0);
    return { handled: true };
  }

  hints(): Hint[] {
    return [["↑↓/PgUp/PgDn", "scroll"]];
  }

  render(width: number, height: number): string[] {
    return this.viewport.render(width, height);
  }
}
