import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  initTheme,
  type Theme,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
  TuiAltScreen,
  TuiMainScreen,
  type Terminal,
} from "@earendil-works/pi-tui";
import { onTestFinished, vi } from "vitest";
// Tests inspect Pi's installed defaults; production receives this manager from Pi.
import { KeybindingsManager } from "../../node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import * as client from "../../src/client.js";
import { mergeConfig } from "../../src/config/index.js";
import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import type {
  DashboardConfig,
  Research,
  Snapshot,
  TaskLimits,
} from "../../src/protocol/index.js";
import { researchTask } from "../../src/task/index.js";
import { ResearchPanel } from "../../src/ui/panel.js";
import { panelPreferences } from "../../src/ui/preferences.js";
import { baselineFixture } from "./baseline.js";

/** Real Pi screens/editors with only the remote API mocked by each test suite. */
export function panelFixture(
  options: {
    dashboardConfig?: DashboardConfig;
    bindings?: ConstructorParameters<typeof KeybindingsManager>[0];
    fullscreen?: boolean;
    readOnly?: boolean;
    activateInput?: boolean;
    settings?: ReturnType<ExtensionAPI["getSettings"]>;
  } = {},
) {
  const {
    bindings = {},
    fullscreen = false,
    readOnly = false,
    activateInput = true,
  } = options;
  let panel: ResearchPanel | undefined;
  onTestFinished(() => {
    panel?.dispose();
  });
  initTheme("dark", false);
  const keys = new KeybindingsManager(bindings);
  let terminalInput: ((input: string) => void) | undefined;
  const Screen = fullscreen ? TuiAltScreen : TuiMainScreen;
  const tui = new Screen({
    columns: 120,
    rows: 45,
    kittyProtocolActive: false,
    start(onInput) {
      terminalInput = onInput;
    },
    stop() {},
    async drainInput() {},
    write() {},
    moveBy() {},
    hideCursor() {},
    showCursor() {},
    clearLine() {},
    clearFromCursor() {},
    clearScreen() {},
    setTitle() {},
    setProgress() {},
    setProgramStatus() {},
  } as Terminal);
  const limits: TaskLimits = {
    max_concurrent_workers: null,
    max_proposals: null,
    max_walltime: null,
    max_parallel_evaluations: null,
    evaluation_timeout_seconds: null,
  };
  const research: Research = {
    baseline: baselineFixture("/tmp"),
    research_id: "r",
    directory: "/tmp/.evoresearch/r",
    ...researchFixtureDocuments({ title: "Keys", repo: "/tmp", limits }),
    status: "running",
    researcher_status: "running",
    config: mergeConfig(),
    pause_reason: null,
    created_at: 1,
    state_version: 1,
    worker_launches: 0,
    researcher_refresh_count: 0,
    researcher_session: null,
    limits,
    supervisor_url: null,
    supervisor_instance_id: null,
    supervisor_pid: null,
    supervisor_start_identity: null,
    last_error: null,
  };
  const data: Snapshot = {
    timing: {
      recorded_at: research.created_at,
      stopped_at: null,
      stop_time_estimated: false,
    },
    task: researchTask(research),
    research,
    workers: [],
    reviews: [],
    evaluations: [],
    messages: [],
    as_of_seq: 1,
    llm: { active: 0, queued: 0, limit: 4 },
  };
  vi.mocked(client.snapshot).mockResolvedValue(data);
  vi.mocked(client.get).mockResolvedValue({
    live: false,
    epoch: "",
    sequence: 0,
    events: [],
  });
  vi.mocked(client.sessionLog).mockResolvedValue({
    model: null,
    display: null,
    entries: [
      {
        message: fauxAssistantMessage([
          { type: "thinking", thinking: "THINKING EVIDENCE" },
          {
            type: "text",
            text: Array.from({ length: 100 }, (_, i) => `History ${i}`).join(
              "\n\n",
            ),
          },
        ]),
      },
    ],
    total: 1,
    next_before: null,
    path: "/tmp/session.jsonl",
    system_prompt: "System",
  });
  vi.mocked(client.command).mockResolvedValue({ commit_seq: 2 });
  const theme = { fg: (_: string, text: string) => text } as Theme;
  const connection: client.Connection = {
    research,
    address: "http://127.0.0.1",
    token: "test",
    readOnly,
  };
  panel = new ResearchPanel(
    tui,
    theme,
    connection,
    vi.fn(),
    keys,
    options.dashboardConfig ?? mergeConfig().effective.dashboard,
    panelPreferences(options.settings),
  );
  tui.setFocus(panel);
  panel.handleInput("\r"); // Open the Researcher from the Agents tree.
  if (activateInput && !readOnly) panel.handleInput("\x0e");
  return {
    panel,
    keys,
    tui,
    data,
    theme,
    connection,
    terminalInput: (input: string) => terminalInput?.(input),
  };
}
