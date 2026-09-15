import type { SessionLogPage } from "./protocol/index.js";
import { mkdir, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type {
  Research,
  Snapshot,
  TaskSpec,
  ResolvedConfig,
  RoleConfig,
} from "./protocol/index.js";
import { Store } from "./store/index.js";
import { parseTask } from "./task/index.js";
import { resolveConfig, parseConfig } from "./config/index.js";
import { ensureExclude, git, safePath } from "./git.js";
import { atomicWrite, id, processIdentity, fail } from "./util.js";
import { probeChildBridgeDiscovery } from "./delegation/capabilities.js";
import { isAllowedPath } from "./task/scope.js";
import { verifyInputs } from "./evaluation/inputs.js";
import { ensureOwnedResearch } from "./supervisor/embedded.js";
export interface Connection {
  research: Research;
  address: string;
  token: string;
}
export function statePath() {
  return join(getAgentDir(), "evoresearch", "state.sqlite");
}
export async function checkTask(path: string): Promise<TaskSpec> {
  const task = await parseTask(resolve(path));
  for (const record of [
    "assignment.md",
    "report.md",
    "result.json",
    "run-1/metrics.json",
    "run-1/execution.log",
    "run-2/metrics.json",
    "run-2/execution.log",
  ]) {
    if (!isAllowedPath("evo-abcdefghijkl/" + record, task.scope))
      fail(
        "Modification scope must allow each Worker assignment, report and execution records (normally evo-*/**): " +
          record,
      );
  }
  await resolveConfig(task.repo, getAgentDir());
  await verifyInputs(task);
  return task;
}
export function listResearches(): Research[] {
  const store = new Store(statePath());
  try {
    return store.researches();
  } finally {
    store.close();
  }
}
function localAddress(address: string): URL {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    fail("Invalid Supervisor address");
  }
  if (
    url.protocol !== "http:" ||
    url.hostname !== "127.0.0.1" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    fail("Supervisor address must be a local loopback origin");
  return url;
}
async function running(research: Research): Promise<boolean> {
  if (
    !research.address ||
    !research.owner_pid ||
    !research.owner_start ||
    (await processIdentity(research.owner_pid)) !== research.owner_start
  )
    return false;
  try {
    localAddress(research.address);
    const r = await fetch(research.address + "/api/meta", {
      signal: AbortSignal.timeout(1500),
      redirect: "error",
    });
    const meta = (await r.json()) as {
      research_id: string;
      instance_id: string;
    };
    return (
      r.ok &&
      meta.research_id === research.research_id &&
      meta.instance_id === research.instance_id
    );
  } catch {
    return false;
  }
}
async function connect(
  store: Store,
  researchId: string,
  startIfNeeded = true,
): Promise<Connection> {
  let research = store.getResearch(researchId);
  if (!(await running(research))) {
    if (!startIfNeeded)
      fail(
        "Research is not running. Use /evoresearch attach in Pi or evoresearch attach to resume it.",
      );
    await ensureOwnedResearch(store.path, researchId);
    research = store.getResearch(researchId);
    if (!(await running(research)))
      fail(
        "Research manager did not become ready; inspect the persisted research error",
      );
  }
  return {
    research,
    address: research.address!,
    token: store.issueToken(researchId, "admin"),
  };
}
function sharedConfig(
  config: ResolvedConfig,
  globalLimit: number,
): ResolvedConfig {
  return {
    ...config,
    global_limit: globalLimit,
    effective: {
      ...config.effective,
      llm: {
        ...config.effective.llm,
        max_concurrent_requests: Math.min(
          globalLimit,
          config.research_limit ?? globalLimit,
        ),
      },
    },
  };
}
export async function reserveResearchDirectory(
  store: Store,
  parent: string,
  nextId: () => string = id,
): Promise<{ research_id: string; directory: string }> {
  while (true) {
    const researchId = nextId();
    if (!/^[a-z2-7]{12}$/.test(researchId))
      fail("Invalid generated research identity");
    if (
      store.db.prepare("SELECT id FROM researches WHERE id=?").get(researchId)
    )
      continue;
    const directory = join(parent, researchId);
    try {
      await mkdir(directory, { recursive: false, mode: 0o700 });
      return { research_id: researchId, directory };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}
export async function startResearch(
  path: string,
  defaults?: RoleConfig,
): Promise<Connection> {
  if (defaults) parseConfig({ roles: { researcher: defaults } });
  const task = await checkTask(path),
    inputFingerprints = await verifyInputs(task);
  const entry = fileURLToPath(
    new URL("../extensions/evoresearch.ts", import.meta.url),
  );
  const bridge = await probeChildBridgeDiscovery(task.repo, entry);
  if (!bridge.available)
    fail(bridge.reason ?? "Required pi-subagents bridge is not discoverable");
  // Store explicit role choices separately from the live Pi selection.
  const readConfig = await resolveConfig(task.repo, getAgentDir()),
    store = new Store(statePath());
  let directory: string | undefined;
  try {
    await ensureExclude(task.repo);
    const researchesDirectory = await safePath(
      task.repo,
      ".evoresearch/researches",
      false,
    );
    await mkdir(researchesDirectory, { recursive: true, mode: 0o700 });
    const reserved = await reserveResearchDirectory(store, researchesDirectory);
    const researchId = reserved.research_id;
    directory = reserved.directory;
    await atomicWrite(join(directory, "task.md"), task.raw);
    // createResearch owns the transaction; setup callback freezes input identity and
    // initial shared policy in the same commit as the research_started event.
    const research: Research = {
      research_id: researchId,
      directory,
      task,
      config: readConfig,
      ...(defaults ? { launch_defaults: structuredClone(defaults) } : {}),
      status: "running",
      pause_reason: null,
      created_at: Date.now(),
      state_seq: 1,
      accepted_proposals: 0,
      researcher_epoch: 1,
      researcher_session: null,
      researcher_status: "starting",
      limits: task.limits,
      address: null,
      instance_id: null,
      owner_pid: null,
      owner_start: null,
      last_error: null,
    };
    try {
      store.createResearch(research, () => {
        store.db
          .prepare("INSERT OR IGNORE INTO settings(key,data) VALUES(?,?)")
          .run("llm_limit", JSON.stringify(readConfig.global_limit));
        research.config = sharedConfig(
          readConfig,
          store.setting<number>("llm_limit")!,
        );
        store.setSetting("inputs:" + researchId, inputFingerprints);
      });
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
    return await connect(store, researchId);
  } finally {
    store.close();
  }
}
export async function connectResearch(
  researchId?: string,
  options: { startIfNeeded?: boolean } = {},
): Promise<Connection> {
  const store = new Store(statePath());
  try {
    if (!researchId) {
      let common: string;
      try {
        common = await realpath(
          (
            await git(process.cwd(), [
              "rev-parse",
              "--path-format=absolute",
              "--git-common-dir",
            ])
          ).trim(),
        );
      } catch {
        fail("Specify a research ID outside its Git project.");
      }
      const matches: Research[] = [];
      for (const research of store.researches()) {
        try {
          if (
            (await realpath(
              (
                await git(research.task.repo, [
                  "rev-parse",
                  "--path-format=absolute",
                  "--git-common-dir",
                ])
              ).trim(),
            )) === common
          )
            matches.push(research);
        } catch {}
      }
      if (matches.length !== 1)
        fail(
          matches.length
            ? "Multiple researches exist in this project. Specify the research ID."
            : "No research in this project. Specify a research ID or start a task.",
        );
      researchId = matches[0]!.research_id;
    }
    return await connect(store, researchId, options.startIfNeeded ?? true);
  } finally {
    store.close();
  }
}
export async function get<T>(connection: Connection, path: string): Promise<T> {
  localAddress(connection.address);
  if (!path.startsWith("/api/")) fail("Only local API paths are supported");
  const response = await fetch(connection.address + path, {
    headers: { Authorization: "Bearer " + connection.token },
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  });
  const value = await response.json();
  if (!response.ok)
    throw new Error(
      (value as { error?: string }).error ?? "API request failed",
    );
  return value as T;
}
export function snapshot(connection: Connection) {
  return get<Snapshot>(connection, "/api/snapshot");
}
export function sessionLog(
  connection: Connection,
  target: string,
  asOf?: number,
  view: "history" | "context" = "history",
  before?: number,
) {
  return get<SessionLogPage>(
    connection,
    "/api/session-log?target=" +
      encodeURIComponent(target) +
      (asOf === undefined ? "" : "&as_of=" + asOf) +
      "&view=" +
      view +
      (before === undefined ? "" : "&before=" + before),
  );
}
export async function command(
  connection: Connection,
  name: string,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  localAddress(connection.address);
  const response = await fetch(connection.address + "/api/commands", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + connection.token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ...args,
      command: name,
      request_id: args.request_id ?? id(),
    }),
    signal: AbortSignal.timeout(15000),
    redirect: "error",
  });
  const value = await response.json();
  if (!response.ok)
    throw new Error((value as { error?: string }).error ?? "Command failed");
  return value;
}
export function dashboardUrl(connection: Connection) {
  localAddress(connection.address);
  return connection.address + "/#token=" + encodeURIComponent(connection.token);
}
function administrator(store: Store, connection: Connection) {
  const capability = store.capability(connection.token);
  if (
    capability?.research_id !== connection.research.research_id ||
    capability.role !== "admin"
  )
    fail("An administrator connection is required", "forbidden");
}
/** Only model identifiers/thinking are shared; credentials remain in Pi. */
export function syncPiDefaults(
  connection: Connection,
  defaults: RoleConfig,
): void {
  parseConfig({ roles: { researcher: defaults } });
  const store = new Store(statePath());
  try {
    administrator(store, connection);
    const research = store.getResearch(connection.research.research_id);
    if (JSON.stringify(research.launch_defaults) === JSON.stringify(defaults))
      return;
    store.mutate(research.research_id, "pi_defaults_changed", (m) => {
      m.research.launch_defaults = structuredClone(defaults);
      return defaults;
    });
  } finally {
    store.close();
  }
}
export async function reloadConfig(connection: Connection, global = false) {
  const store = new Store(statePath());
  try {
    administrator(store, connection);
    const s = store.getResearch(connection.research.research_id),
      fromFiles = await resolveConfig(s.task.repo, getAgentDir());
    const limit = global
      ? fromFiles.global_limit
      : (store.setting<number>("llm_limit") ?? s.config.global_limit);
    const config = sharedConfig(fromFiles, limit);
    const changed = store.mutate(s.research_id, "config_reloaded", (m) => {
      m.research.config = config;
      if (global) store.setSetting("llm_limit", limit);
      return config;
    });
    if (global)
      for (const other of store.researches())
        if (other.research_id !== s.research_id)
          store.mutate(other.research_id, "shared_llm_limit_updated", (m) => {
            m.research.config = sharedConfig(m.research.config, limit);
            return { global_limit: limit };
          });
    return changed;
  } finally {
    store.close();
  }
}
export async function updateBudget(connection: Connection, path: string) {
  const task = await checkTask(path),
    store = new Store(statePath());
  try {
    administrator(store, connection);
    const research = store.getResearch(connection.research.research_id);
    if (
      task.repo !== research.task.repo ||
      task.comparison_hash !== research.task.comparison_hash
    )
      fail(
        "Budget update must preserve the repository, seed, objectives, proposal strategy, scope and evaluation protocol. Start a new research for other changes.",
      );
    return store.mutate(research.research_id, "budget_updated", (m) => {
      const before = structuredClone(m.research.limits),
        source = {
          path: task.path,
          hash: task.hash,
          raw: task.raw,
          comparison_hash: task.comparison_hash,
        };
      m.research.limits = task.limits;
      store.setSetting(
        "budget_source:" +
          research.research_id +
          ":" +
          (m.research.state_seq + 1),
        source,
      );
      store.saveMessage(m, {
        message_id: id(),
        research_id: research.research_id,
        role: "researcher",
        worker_id: null,
        kind: "budget_updated",
        text:
          "Task limits explicitly updated from " +
          task.path +
          " (sha256:" +
          task.hash +
          ").\nBefore: " +
          JSON.stringify(before) +
          "\nNow: " +
          JSON.stringify(task.limits) +
          "\nExisting pause state and used budgets are unchanged.",
        mode: "queue",
        created_at: Date.now(),
        acknowledged_at: null,
        metadata: { source_path: task.path, source_hash: task.hash },
      });
      return {
        limits: task.limits,
        source_path: task.path,
        source_hash: task.hash,
      };
    });
  } finally {
    store.close();
  }
}
