/** Exercise the real Pi CLI through a PTY; no LLM requests or TUI mocks. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { get } from "node:https";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { spawn } from "node-pty";

const [node, cli, extension, project, trace, mode, host] =
  process.argv.slice(2);
assert(node && cli && extension && project && trace && mode && host);
const tmuxSocket = `evo-ui-${randomUUID().replaceAll("-", "").slice(0, 16)}`;
const tmuxResult: Record<string, boolean> = {};
const commandResult: Record<string, boolean> = {};
let executable = node;
let args = [cli, "--offline", "--tui-mode", mode, "-e", extension];
const env = { ...process.env };
if (host === "tmux") {
  const config = join(dirname(trace), "tmux-test.conf");
  writeFileSync(
    config,
    [
      "set -g status off",
      "set -g mouse on",
      "set -s escape-time 10",
      "set -s extended-keys on",
      "set -g default-terminal tmux-256color",
      'set -as terminal-features ",xterm-256color:RGB"',
      "",
    ].join("\n"),
  );
  const command = [executable, ...args]
    .map((arg) => `'${arg.replaceAll("'", "'\\''")}'`)
    .join(" ");
  executable = "tmux";
  args = ["-L", tmuxSocket, "-f", config, "new-session", "-s", "test", command];
  delete env.TMUX;
}

function tmux(...args: string[]): string {
  return execFileSync("tmux", ["-L", tmuxSocket, ...args], {
    encoding: "utf8",
    timeout: 2000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
function mouseFlags(): string {
  return tmux(
    "display-message",
    "-p",
    "#{mouse_standard_flag}:#{mouse_button_flag}:#{mouse_all_flag}:#{mouse_sgr_flag}",
  );
}

const child = spawn(executable, args, {
  name: "xterm-256color",
  cols: 140,
  rows: 40,
  cwd: project,
  env,
});
let output = "";
let exitStatus: { exitCode: number; signal?: number } | undefined;
const exited = new Promise<void>((resolve) => {
  child.onExit((event) => {
    exitStatus = event;
    resolve();
  });
});
const abort = new AbortController();
const interrupt = () => abort.abort(new Error("PTY test interrupted"));
process.on("SIGTERM", interrupt);
process.on("SIGINT", interrupt);
// Retain a partial cursor query when a terminal escape sequence spans chunks.
let queryTail = "";
child.onData((chunk) => {
  output += chunk;
  const queries = queryTail + chunk;
  for (const _ of queries.matchAll(/\x1b\[6n/g)) child.write("\x1b[1;1R");
  queryTail = queries.slice(-3);
});
const ansi =
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[ -/]*[@-~]/g;
const screenOutput = (start = 0) => output.slice(start).replace(ansi, "");
const send = (text: string) => child.write(text);
function events(): unknown[] {
  let content: string;
  try {
    content = readFileSync(trace!, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return content
    .split("\n")
    .slice(0, -1)
    .map((line) => JSON.parse(line));
}
async function wait(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + 15_000;
  while (!predicate()) {
    abort.signal.throwIfAborted();
    if (exitStatus) throw new Error(`Pi exited: ${JSON.stringify(exitStatus)}`);
    if (performance.now() > deadline)
      throw new Error(
        "Timed out waiting for Pi TUI" +
          (host === "tmux" ? ":\n" + tmux("capture-pane", "-p") : ""),
      );
    await sleep(50, undefined, { signal: abort.signal });
  }
}
async function commandOutput(args: string, expected: RegExp): Promise<string> {
  const mark = output.length;
  send(`/evoresearch ${args}\r`);
  await wait(() => expected.test(screenOutput(mark)));
  return screenOutput(mark);
}
const dashboardPattern = /https:\/\/127\.0\.0\.1:\d+\/#token=[a-z0-9]+/;
async function dashboardPage(url: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    // The fixture uses the framework's local self-signed certificate.
    get(new URL(url).origin, { rejectUnauthorized: false }, (response) => {
      response.resume();
      response.on("error", reject);
      response.on("end", () => {
        try {
          assert.equal(response.statusCode, 200);
          resolve();
        } catch (error) {
          reject(error);
        }
      });
    }).on("error", reject);
  });
}
// tmux can buffer Escape while waiting for terminal replies. Sending the next
// key too soon turns the pair into an Alt shortcut.
async function escapeTo(text: string) {
  const mark = output.length;
  send("\x1b");
  await wait(() => screenOutput(mark).includes(text));
}

async function exitConversation() {
  await escapeTo("Enter to read the Researcher");
  await escapeTo("USER-PLUGIN-WIDGET");
}
function signalChild(signal: NodeJS.Signals): void {
  if (exitStatus) return;
  try {
    // forkpty creates a new POSIX session; terminate its foreground descendants too.
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

try {
  await wait(() => screenOutput().includes("USER-PLUGIN-WIDGET"));
  send("/outside\r");
  await wait(() => events().length === 1);
  await commandOutput("dashboard", /No research attached/);
  await commandOutput("invalid", /Unknown command\./);
  await commandOutput("help", /\/evoresearch check · validate/);
  await commandOutput("check", /Task checks passed/);
  commandResult.help_check_errors = true;
  const originalMouse = host === "tmux" ? mouseFlags() : undefined;
  send("/evoresearch start\r");
  await wait(() => screenOutput().includes("[1 Agents]"));
  await wait(() => screenOutput().includes("Researcher ! failed"));
  let mark = output.length;
  const fullscreen = mode === "fullscreen";
  if (fullscreen) send("\x1b[<0;20;2M\x1b[<0;20;2m");
  else {
    // Regular mode leaves selection and scrollback to the terminal.
    if (host === "tmux") assert.equal(mouseFlags(), originalMouse);
    send("2");
  }
  await wait(() => screenOutput(mark).includes("[2 Population]"));
  await wait(() => screenOutput(mark).includes("Baseline"));
  send("\r");
  await wait(() => screenOutput(mark).includes("Baseline directory:"));
  if (host === "tmux") {
    tmuxResult.details = true;
    // Short enough that the baseline details overflow and must scroll.
    child.resize(90, 14);
    await wait(
      () =>
        tmux("display-message", "-p", "#{pane_width}x#{pane_height}") ===
        "90x14",
    );
    await wait(() => {
      const screen = tmux("capture-pane", "-p");
      return /Lines \d+–\d+\/\d+/.test(screen) && !screen.includes("│");
    });
    tmuxResult.resized = true;
    const screen = tmux("capture-pane", "-p");
    const oldRange = screen.match(/Lines \d+–\d+\/\d+/)?.[0];
    assert(oldRange, "Missing details scroll range");
    const detailRow = screen
      .split("\n")
      .findIndex((line) => line.includes(oldRange));
    assert(detailRow >= 0);
    send(fullscreen ? `\x1b[<65;5;${detailRow + 3}M` : "\x1b[6~");
    await wait(() => !tmux("capture-pane", "-p").includes(oldRange));
    assert.equal(
      tmux("display-message", "-p", "#{pane_in_mode}"),
      "0",
      "Scrolling entered tmux copy mode",
    );
    tmuxResult.scroll = true;
    child.resize(140, 40);
    await wait(
      () =>
        tmux("display-message", "-p", "#{pane_width}x#{pane_height}") ===
        "140x40",
    );
    assert(!tmux("capture-pane", "-p").includes("│"));
  }
  mark = output.length;
  send("3");
  await wait(() => screenOutput(mark).includes("[3 Settings]"));
  await wait(() => screenOutput(mark).includes("Task limits"));
  mark = output.length;
  send("1");
  await wait(() => screenOutput(mark).includes("[1 Agents]"));
  mark = output.length;
  send("\r");
  await wait(() => screenOutput(mark).includes("Agents › Researcher"));
  await wait(() => screenOutput(mark).includes("[Context]"));
  await wait(() => /READ ONLY +◆ Researcher/.test(screenOutput(mark)));
  // The fixture deliberately uses an unavailable model. Failed Researchers
  // remain browsable, but neither Enter nor Ctrl+N may enable message input.
  await wait(() =>
    screenOutput().includes("Researcher failed. Message input unavailable"),
  );
  mark = output.length;
  send("\r");
  send("\x0e");
  // Disabled inputs leave the rendered status unchanged.
  await sleep(200, undefined, { signal: abort.signal });
  assert(!/\bINPUT +◆ Researcher/.test(screenOutput(mark)));
  // Return to the Agents tree, then ordinary Pi.
  await exitConversation();
  send("/outside\r");
  await wait(() => events().length === 2);
  if (host === "tmux") {
    assert.equal(mouseFlags(), originalMouse);
    tmuxResult.mouse_restored = true;
  }
  await commandOutput("pause", /Research paused\./);
  await commandOutput("resume", /Resume accepted\./);
  commandResult.pause_resume = true;
  const firstDashboard = (
    await commandOutput("dashboard", dashboardPattern)
  ).match(dashboardPattern)![0];
  await dashboardPage(firstDashboard);
  // Change the native status row before opening again: Pi need not redraw an
  // identical notification, so absence of new terminal bytes proves nothing.
  await commandOutput("help", /\/evoresearch check · validate/);
  const repeatedDashboard = (
    await commandOutput("dashboard", dashboardPattern)
  ).match(dashboardPattern)![0];
  assert.equal(repeatedDashboard, firstDashboard);
  commandResult.dashboard = true;
  send("/evoresearch stop\r");
  await wait(() => screenOutput().includes("Research stopped;"));
  mark = output.length;
  send("/evoresearch view\r");
  await wait(() => screenOutput(mark).includes("[1 Agents]"));
  mark = output.length;
  send("\r");
  await wait(() => /READ ONLY +◆ Researcher/.test(screenOutput(mark)));
  await wait(() =>
    screenOutput(mark).includes("Stopped research. Message input unavailable"),
  );
  mark = output.length;
  send("\x0e");
  await sleep(200, undefined, { signal: abort.signal });
  assert(!/\bINPUT +◆ Researcher/.test(screenOutput(mark)));
  await exitConversation();
  send("/outside\r");
  await wait(() => events().length === 3);
  await commandOutput("check", /Task checks passed/);
  // In tmux inspect the current screen as well as emitted bytes. Both lines
  // must coexist after native notification coalescing has finished.
  if (host === "tmux") {
    const screen = tmux("capture-pane", "-p");
    assert(screen.includes("Existing research:"));
    assert(screen.includes("Task checks passed"));
  }
  await commandOutput("start", /Start fresh or fork a stopped research\?/);
  // The picker replaces only Pi's editor. Wait for its border to return.
  await escapeTo("────");
  commandResult.start_picker = true;
  await commandOutput("detach", /Detached from research:/);
  await commandOutput("dashboard", /No research attached/);
  await commandOutput("attach", /Attach to research from this Git project/);
  send("\r");
  await wait(() => screenOutput().includes("· saved research, read only"));
  const savedDashboard = (
    await commandOutput("dashboard", dashboardPattern)
  ).match(dashboardPattern)![0];
  assert.notEqual(savedDashboard, firstDashboard);
  await dashboardPage(savedDashboard);
  await commandOutput("detach", /Detached from research:/);
  commandResult.picker_reattach = true;
  process.stdout.write(
    JSON.stringify({
      events: events(),
      population: true,
      researcher: true,
      tmux: tmuxResult,
      commands: commandResult,
    }) + "\n",
  );
} catch (error) {
  process.stderr.write(screenOutput().slice(-18_000) + "\n");
  console.error(error);
  process.exitCode = 1;
} finally {
  if (host === "tmux") {
    try {
      tmux("kill-server");
    } catch {
      /* The server may have already exited. */
    }
  }
  signalChild("SIGTERM");
  await Promise.race([exited, sleep(3000, undefined, { ref: false })]);
  signalChild("SIGKILL");
  await exited;
  process.off("SIGTERM", interrupt);
  process.off("SIGINT", interrupt);
}
