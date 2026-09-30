import {
  closeHistoryViewer,
  openHistoryViewer,
} from "./server/history-viewer.js";
import { existsSync } from "node:fs";
import { researchTask } from "./task/index.js";
import type { SessionLogPage } from "./protocol/index.js";
import { mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { networkInterfaces } from "node:os";
import { isIP } from "node:net";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { Research, Snapshot, RoleConfig } from "./protocol/index.js";
import { Store, type Mutation } from "./store/index.js";
import {
  assertBaselineUnchanged,
  checkBaseline,
} from "./evaluation/baseline.js";
import { checkTooling } from "./evaluation/tooling.js";
import { parseTask, researchDocuments } from "./task/index.js";
import { resolveConfig, parseConfig } from "./config/index.js";
import { safePath } from "./git.js";
import { id, fail, sleep } from "./util.js";
import { startSupervisor } from "./supervisor/detached.js";
import {
  reconcileStoppedResearch,
  researchOwnerState,
  supervisorRunKey,
  type SupervisorRun,
} from "./supervisor/lifecycle.js";
import {
  researcherContextKey,
  type ResearcherContext,
} from "./supervisor/researcher-context.js";
import { projectIdentity } from "./supervisor/project.js";
import { discoverResearchResources } from "./pi/resources.js";
export interface Connection {
  research: Research;
  address: string;
  token: string;
  readOnly?: boolean;
}
export function statePath() {
  return join(getAgentDir(), "evoresearch", "state.sqlite");
}
export async function checkTask(path: string) {
  const task = await parseTask(resolve(path));
  await resolveConfig(task.repo, getAgentDir());
  const project = await checkProject(task.repo);
  const baseline = await checkBaseline(task);
  const tooling = await checkTooling(task.repo, baseline.commit);
  const agentDir = getAgentDir();
  await discoverResearchResources({
    configRoot: task.repo,
    agentDir,
    persistedSettings: SettingsManager.create(task.repo, agentDir),
  });
  return { ...task, baseline, tooling, project };
}
/** Check only this Git project; never start a Supervisor or Agent. */
export async function checkProject(repo: string) {
  const common = await projectIdentity(repo);
  if (!existsSync(statePath())) return [];
  const store = new Store(statePath());
  const records: {
    research: Research;
    owner: "alive" | "stopped" | "unknown";
    unclean: boolean;
  }[] = [];
  try {
    for (const record of store.researches()) {
      let identity: string;
      try {
        identity = await projectIdentity(researchTask(record).repo);
      } catch {
        continue;
      }
      if (identity !== common) continue;
      await reconcileStoppedResearch(store, record.research_id);
      const research = store.getResearch(record.research_id);
      const run = research.instance_id
        ? store.setting<SupervisorRun>(
            supervisorRunKey(research.research_id, research.instance_id),
          )
        : undefined;
      records.push({
        research,
        owner: await researchOwnerState(research),
        unclean: run?.exit?.reason === "unclean_exit",
      });
    }
    return records.sort(
      (a, b) => b.research.created_at - a.research.created_at,
    );
  } finally {
    store.close();
  }
}

export function prepareResearchReload(
  store: Store,
  researchId: string,
  mutation?: Mutation,
): void {
  const prepare = (m: Mutation) => {
    const research = m.research;
    if (research.process_id !== null)
      fail("The previous research owner has not been reconciled.");
    const oldContext = store.setting<ResearcherContext>(
      researcherContextKey(researchId),
    );
    const source = research.researcher_session ?? oldContext?.source ?? null;
    const run = research.instance_id
      ? store.setting<SupervisorRun>(
          supervisorRunKey(researchId, research.instance_id),
        )
      : undefined;
    const workers = store
      .workers(researchId)
      .filter((w) => w.status === "interrupted")
      .map((w) => ({
        worker_id: w.worker_id,
        description: w.description,
        assignment: w.assignment.file_path,
        worktree: w.worktree_path,
        experiment: w.experiment_path,
        last_error: w.last_error,
      }));
    const evaluations = store
      .evaluations(researchId)
      .filter((e) => e.status === "unknown")
      .map((e) => ({
        worker_id: e.worker_id,
        run_number: e.run_number,
        output_directory: e.output_directory,
        error: e.error,
      }));
    const notice = [
      "The user explicitly loaded this stopped research into a new Researcher session.\nPreviously completed results and research limits remain in effect. No interrupted\nWorker, Reviewer, tool call, or experiment has been restarted automatically.",
      `Previous runtime exit: ${run?.exit?.reason ?? "no completed shutdown record"}.\nRecorded or detected at: ${run?.exit?.recorded_at ?? "unknown"}.`,
      ...(!run?.exit || run.exit.reason === "unclean_exit"
        ? [
            "The previous Supervisor process disappeared without completing shutdown. Its exact exit\ncause and time are unknown. The old conversation may describe work as running;\nthe reconciled SQLite state below supersedes those statements. Do not infer a\nsuccessful experiment from partial output or replay unfinished tool calls.",
          ]
        : []),
      `Workers requiring a decision and their recorded interruption information:\n${JSON.stringify(workers, null, 2)}`,
      `Experiment processes whose outcome remains uncertain:\n${JSON.stringify(evaluations, null, 2)}`,
    ].join("\n\n");
    store.setSetting(researcherContextKey(researchId), {
      request_id: id(),
      kind: "reload",
      source: source?.leaf_id ? source : null,
      notice,
    } satisfies ResearcherContext);
    research.researcher_session = null;
    research.researcher_status = "starting";
    return {};
  };
  if (mutation) prepare(mutation);
  else store.mutate(researchId, "research_reload_requested", prepare);
}
function localAddress(address: string): URL {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    fail("Invalid Supervisor address");
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const local =
    (isIP(hostname) === 4 && hostname.startsWith("127.")) ||
    hostname === "::1" ||
    Object.values(networkInterfaces()).some((records) =>
      records?.some(({ address }) => hostname === address),
    );
  if (
    url.protocol !== "http:" ||
    !local ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    fail("Supervisor address must be an HTTP origin on this machine");
  return url;
}
/** A stopped viewer in another Pi may still occupy the configured dashboard port. */
export async function releaseHistoryViewerPort(
  store: Store,
  research: Research,
): Promise<void> {
  const { dashboard_ip: ip, dashboard_port: port } = research.config.effective;
  if (!port) return;
  const host = ip === "0.0.0.0" ? "127.0.0.1" : ip === "::" ? "::1" : ip;
  const address = localAddress(
    `http://${isIP(host) === 6 ? `[${host}]` : host}:${port}`,
  ).origin;
  const metadata = async () => {
    const response = await fetch(address + "/api/meta", {
      signal: AbortSignal.timeout(1000),
      redirect: "error",
    });
    return response.ok ? await response.json() : null;
  };
  const meta = await metadata().catch(() => null);
  if (
    meta?.saved_viewer !== true ||
    meta.read_only !== true ||
    typeof meta.research_id !== "string" ||
    !store.hasResearch(meta.research_id) ||
    meta.instance_id !== store.getResearch(meta.research_id).instance_id
  )
    return;
  const response = await fetch(address + "/api/release-viewer", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + store.issueToken(meta.research_id, "admin"),
    },
    signal: AbortSignal.timeout(1500),
    redirect: "error",
  });
  if (!response.ok)
    fail(
      "Could not release the saved dashboard viewer. Close its Pi and retry.",
    );
  await response.json();
  const deadline = Date.now() + 5000;
  while (true) {
    const current = await metadata().catch(() => null);
    if (
      !current ||
      current.saved_viewer !== true ||
      current.research_id !== meta.research_id
    )
      return;
    if (Date.now() >= deadline)
      fail("The saved dashboard viewer did not close. Close its Pi and retry.");
    await sleep(50);
  }
}
/** The owner has already completed startup; verify its local API instance. */
async function connectionFor(
  store: Store,
  researchId: string,
): Promise<Connection> {
  const research = store.getResearch(researchId);
  if (
    !research.api_address ||
    (await researchOwnerState(research)) === "stopped"
  )
    fail("The research Supervisor is not running");
  localAddress(research.api_address);
  const response = await fetch(research.api_address + "/api/meta", {
    signal: AbortSignal.timeout(1500),
    redirect: "error",
  });
  const meta = (await response.json()) as {
    research_id: string;
    instance_id: string;
  };
  if (
    !response.ok ||
    meta.research_id !== researchId ||
    meta.instance_id !== research.instance_id
  )
    fail(
      "Research manager did not become ready; inspect the persisted research error",
    );
  return {
    research,
    address: research.api_address,
    token: store.issueToken(researchId, "admin"),
  };
}
export async function reserveResearchDirectory(
  store: Store,
  parent: string,
  nextId: () => string = id,
): Promise<{ research_id: string; directory: string }> {
  while (true) {
    const researchId = nextId();
    if (!/^[a-z0-9]{12}$/.test(researchId))
      fail("Invalid generated research identity");
    if (store.hasResearch(researchId)) continue;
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
  const {
    baseline,
    tooling: _tooling,
    project,
    ...task
  } = await checkTask(path);
  if (project.some((record) => record.owner !== "stopped"))
    fail(
      "This Git project already has a running research. Attach to it and stop it before starting another.",
    );
  await assertBaselineUnchanged(task, baseline.commit);
  // Freeze Pi defaults separately from explicit role choices.
  const readConfig = await resolveConfig(task.repo, getAgentDir());
  const settings = SettingsManager.create(task.repo, getAgentDir());
  const provider = settings.getDefaultProvider(),
    model = settings.getDefaultModel();
  const selectedModel =
    defaults?.model ?? (provider && model ? provider + "/" + model : undefined);
  const modelSeparator = selectedModel?.indexOf("/") ?? -1;
  const modelThinking =
    selectedModel && modelSeparator > 0
      ? settings.getModelThinkingLevel(
          selectedModel.slice(0, modelSeparator),
          selectedModel.slice(modelSeparator + 1),
        )
      : undefined;
  const piModelDefaults: RoleConfig = {
    ...(selectedModel ? { model: selectedModel } : {}),
    // Pi 0.85.1 resolves thinking as per-model → saved default → medium.
    thinkingLevel:
      defaults?.thinkingLevel ??
      modelThinking ??
      settings.getDefaultThinkingLevel() ??
      "medium",
  };
  if (
    !piModelDefaults.model &&
    Object.values(readConfig.effective.roles).some((role) => !role.model)
  )
    fail(
      "No Pi default model is selected. Select a model in Pi before /evoresearch start, or configure each role's model.",
    );
  const store = new Store(statePath());
  let directory: string | undefined;
  try {
    const researchRoot = await safePath(task.repo, ".evoresearch", false);
    await mkdir(researchRoot, { recursive: true, mode: 0o700 });
    const reserved = await reserveResearchDirectory(store, researchRoot);
    const researchId = reserved.research_id;
    directory = reserved.directory;
    // Freeze input documents and configuration in the research_started transaction.
    const research: Research = {
      research_id: researchId,
      directory,
      ...researchDocuments(task),
      baseline,
      config: {
        ...readConfig,
        pi_model_defaults: structuredClone(piModelDefaults),
      },
      status: "running",
      pause_reason: null,
      created_at: Date.now(),
      state_version: 1,
      worker_launches: 0,
      researcher_refresh_count: 0,
      researcher_session: null,
      researcher_status: "starting",
      limits: task.limits,
      api_address: null,
      instance_id: null,
      process_id: null,
      process_start_identity: null,
      last_error: null,
    };
    try {
      store.createResearch(research);
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
    for (const previous of project)
      await closeHistoryViewer(store.path, previous.research.research_id);
    await releaseHistoryViewerPort(store, store.getResearch(researchId));
    await startSupervisor(store.path, researchId);
    return await connectionFor(store, researchId);
  } finally {
    store.close();
  }
}
/** Load a saved research after the user selects it in start. Never attach to a live owner. */
export async function loadResearch(researchId: string): Promise<Connection> {
  const store = new Store(statePath());
  try {
    await reconcileStoppedResearch(store, researchId);
    if ((await researchOwnerState(store.getResearch(researchId))) !== "stopped")
      fail(
        "This research already has a running owner; stop it there before loading saved progress.",
      );
    const project = await checkProject(
      researchTask(store.getResearch(researchId)).repo,
    );
    for (const previous of project)
      await closeHistoryViewer(store.path, previous.research.research_id);
    await releaseHistoryViewerPort(store, store.getResearch(researchId));
    await startSupervisor(store.path, researchId, true);
    return await connectionFor(store, researchId);
  } finally {
    store.close();
  }
}
/** Attach never starts a Supervisor or a role. Any local Pi may control a live
 * Supervisor; stopped research is opened as a saved, read-only viewer.
 */
export async function attachResearch(researchId: string): Promise<Connection> {
  if (!/^[a-z0-9]{12}$/.test(researchId)) fail("Invalid research_id");
  if (!existsSync(statePath()))
    fail("No saved researches. Run /evoresearch start first.");
  const store = new Store(statePath());
  try {
    const research = store.getResearch(researchId);
    if ((await researchOwnerState(research)) !== "stopped")
      return await connectionFor(store, researchId);
    await reconcileStoppedResearch(store, researchId);
  } finally {
    store.close();
  }
  return openHistoryViewer(statePath(), researchId);
}

export async function stopResearch(
  connection: Connection,
): Promise<Connection> {
  if (connection.readOnly) fail("This research is already stopped.");
  const store = new Store(statePath());
  const researchId = connection.research.research_id;
  try {
    const owner = store.getResearch(researchId);
    try {
      await command(connection, "stop");
    } catch (error) {
      if ((await researchOwnerState(owner)) !== "stopped") throw error;
    }
    const deadline = Date.now() + 20_000;
    while ((await researchOwnerState(owner)) !== "stopped") {
      if (Date.now() >= deadline)
        fail(
          "Research is still stopping. Attach again to inspect its state before starting another.",
        );
      await sleep(100);
    }
    const current = store.getResearch(researchId);
    if (current.instance_id !== owner.instance_id)
      fail(
        "Another Supervisor started this research while it was stopping. Attach again to inspect it.",
      );
    await reconcileStoppedResearch(store, researchId);
  } finally {
    store.close();
  }
  return openHistoryViewer(statePath(), researchId);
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
    throw Object.assign(
      new Error((value as { error?: string }).error ?? "API request failed"),
      { code: (value as { code?: string }).code ?? "internal_error" },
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
): Promise<{ commit_seq: number }> {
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
    throw Object.assign(
      new Error((value as { error?: string }).error ?? "Command failed"),
      { code: (value as { code?: string }).code ?? "internal_error" },
    );
  return value;
}
export function dashboardUrl(connection: Connection) {
  localAddress(connection.address);
  return connection.address + "/#token=" + encodeURIComponent(connection.token);
}
export async function resumeResearch(connection: Connection, path?: string) {
  const task = path ? await parseTask(resolve(path)) : undefined;
  return command(
    connection,
    "resume",
    task
      ? {
          task: { raw: task.raw, path: task.path, spec: task.spec.raw },
        }
      : {},
  );
}
