import { openHistoryViewer } from "./server/history-viewer.js";
import { fetchLocal } from "./local-http.js";
import type { Response } from "undici";
import { existsSync } from "node:fs";
import { researchTask } from "./task/index.js";
import type { PopulationSnapshots } from "./domain/population.js";
import { mkdir, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { networkInterfaces } from "node:os";
import { isIP } from "node:net";
import {
  getAgentDir,
  hasTrustRequiringProjectResources,
  ProjectTrustStore,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
  Research,
  RoleConfig,
  SessionLogPage,
  Snapshot,
  SnapshotReadResponse,
} from "./protocol/index.js";
import { Store } from "./store/index.js";
import {
  hasResearchDirectory,
  localResearchIds,
} from "./research-directory.js";
import {
  assertBaselineUnchanged,
  checkBaseline,
} from "./evaluation/baseline.js";
import { checkTooling } from "./evaluation/tooling.js";
import { parseTask, researchDocuments } from "./task/index.js";
import {
  resolveConfig,
  parseConfig,
  type RuntimeConfig,
} from "./config/index.js";
import { git, repositoryRoot, safePath } from "./git.js";
import { errorMessage, id, fail, sleep } from "./util.js";
import { startSupervisor } from "./supervisor/detached.js";
import {
  researchOwnerState,
  requireSupervisorCommandCleanup,
} from "./supervisor/processes.js";
import {
  discardUnregisteredSupervisorReceipts,
  reconcileStoppedResearch,
} from "./supervisor/recovery.js";
import { setForkResearcherContext } from "./supervisor/fork-context.js";
import type { ResearcherForkMode } from "./supervisor/researcher-context.js";
import { supervisorRunKey } from "./supervisor/run-record.js";
import {
  checkCleanupOwner,
  projectConflictMessage,
  projectIdentity,
  projectOwner,
  requireNoCleanup,
} from "./supervisor/project.js";
import { discoverResearchResources } from "./pi/resources.js";
import { claimAttachment, releaseAttachment } from "./attachment.js";
export interface Connection {
  research: Research;
  address: string;
  token: string;
  readOnly?: boolean;
}
export function statePath() {
  return join(getAgentDir(), "evoresearch", "state.sqlite");
}
export function revokeConnectionToken(connection: Connection): void {
  const path = statePath();
  if (!existsSync(path)) return;
  const store = new Store(path);
  try {
    store.revokeToken(connection.token);
  } finally {
    store.close();
  }
}
export async function releaseResearchAttachment(
  connection: Connection,
): Promise<void> {
  const path = statePath();
  if (!existsSync(path)) return;
  const store = new Store(path);
  try {
    await releaseAttachment(store, connection.research.research_id);
  } finally {
    store.close();
  }
}
async function validateResearchSetup(cwd: string, projectTrusted?: boolean) {
  const repo = await repositoryRoot(cwd);
  const task = await parseTask(join(repo, "research.md"), repo);
  const agentDir = getAgentDir();
  const project = await checkProject(task.repo);
  const baseline = await checkBaseline(task);
  const config = await resolveConfig(task.repo, agentDir);
  const tooling = await checkTooling(task.repo, baseline.commit);
  // A Pi session in a subdirectory can be trusted without seeing the Git
  // root's settings and extensions, which research discovers from the root.
  const needsRootTrust =
    projectTrusted === true && (await realpath(cwd)) !== repo;
  const persistedSettings = SettingsManager.create(repo, agentDir, {
    projectTrusted: needsRootTrust ? false : projectTrusted,
  });
  if (needsRootTrust)
    persistedSettings.setProjectTrusted(
      new ProjectTrustStore(agentDir).get(repo) ??
        (!hasTrustRequiringProjectResources(repo) ||
          persistedSettings.getDefaultProjectTrust() === "always"),
    );
  await discoverResearchResources({
    configRoot: task.repo,
    agentDir,
    persistedSettings,
  });
  return {
    task,
    baseline,
    tooling,
    project,
    config,
    settings: persistedSettings,
  };
}

export async function checkTask(cwd: string, projectTrusted?: boolean) {
  const { task, baseline, tooling, project, settings } =
    await validateResearchSetup(cwd, projectTrusted);
  return {
    ...task,
    baseline,
    tooling,
    project,
    projectTrusted: settings.isProjectTrusted(),
  };
}

async function checkoutResearches(store: Store, repo: string, owner?: string) {
  const ids = await localResearchIds(repo);
  // The owner can be in a linked worktree or have lost its directory. Include
  // it for the process check even if it cannot be a local fork source.
  if (owner) ids.push(owner);
  return store
    .researches(ids)
    .filter(
      ({ research_id }) =>
        research_id === owner || store.paths(research_id).root === repo,
    );
}

export async function checkProject(
  cwd: string,
  dbPath = statePath(),
  scope: "project" | "attach" = "project",
) {
  if (!existsSync(dbPath)) return [];
  const repo = await repositoryRoot(cwd);
  const store = new Store(dbPath);
  const records: {
    research: Research;
    owner: "alive" | "stopped" | "unknown";
    unclean: boolean;
  }[] = [];
  try {
    await discardUnregisteredSupervisorReceipts(store);
    const projectOwnerId =
      scope === "project"
        ? projectOwner(store, await projectIdentity(repo))
        : undefined;
    const candidates = await checkoutResearches(store, repo, projectOwnerId);
    for (const record of candidates) {
      await reconcileStoppedResearch(store, record.research_id);
      const research = store.getResearch(record.research_id);
      const owner = await researchOwnerState(research);
      // A non-local owner can block startup but is never offered for fork or cleanup.
      if (
        (scope === "attach" || owner === "stopped") &&
        (!hasResearchDirectory(research.directory) ||
          store.paths(record.research_id).root !== repo)
      )
        continue;
      const run = research.supervisor_instance_id
        ? store.supervisorRun(
            supervisorRunKey(
              research.research_id,
              research.supervisor_instance_id,
            ),
          )
        : undefined;
      records.push({
        research,
        owner,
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

function localAddress(
  address: string,
  protocol: "http:" | "https:" = "http:",
): URL {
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
    url.protocol !== protocol ||
    !local ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    fail(
      `Address must be a local ${protocol === "https:" ? "HTTPS" : "HTTP"} origin`,
    );
  return url;
}
/** The owner has already completed startup; verify its local API instance. */
async function connectionFor(
  store: Store,
  researchId: string,
): Promise<Connection> {
  const research = store.getResearch(researchId);
  const logPath = join(research.directory, "supervisor.log");
  if (
    !research.supervisor_url ||
    (await researchOwnerState(research)) === "stopped"
  )
    fail(
      `Supervisor is unavailable for research ${researchId}: ${!research.supervisor_url ? "no API address is published" : "its process has stopped"}. Inspect ${logPath}.`,
    );
  localAddress(research.supervisor_url);
  let response: Response;
  let meta: {
    research_id: string;
    supervisor_instance_id: string;
  };
  try {
    response = await fetchLocal(research.supervisor_url + "/api/meta");
    meta = (await response.json()) as typeof meta;
  } catch (error) {
    fail(
      `Cannot verify Supervisor readiness for research ${researchId} at ${research.supervisor_url}. Inspect ${logPath}. Details: ${errorMessage(error)}`,
    );
  }
  if (
    !response.ok ||
    !meta ||
    meta.research_id !== researchId ||
    meta.supervisor_instance_id !== research.supervisor_instance_id
  )
    fail(
      `Supervisor readiness verification failed for research ${researchId} at ${research.supervisor_url} (HTTP ${response.status}): unexpected response or research instance. It may have stopped or restarted. Inspect ${logPath}.`,
    );
  return {
    research,
    address: research.supervisor_url,
    // The Supervisor may stop/restart while the readiness request is in flight.
    // Check and issue together so shutdown cannot revoke tokens before this insert.
    token: store.immediate(() => {
      const current = store.getResearch(researchId);
      if (
        current.supervisor_instance_id !== research.supervisor_instance_id ||
        current.supervisor_url !== research.supervisor_url ||
        current.status === "stopped"
      )
        fail(
          "Research changed while attaching. Run /evoresearch attach again.",
        );
      requireLocalResearch(current.directory, researchId);
      return store.issueToken(researchId, "admin");
    }),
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
interface ResearchStartupOptions {
  projectTrusted?: boolean;
  startupInput?: string;
  defaults?: RoleConfig;
  researcherForkMode?: ResearcherForkMode;
}

function withPiModelDefaults(
  config: RuntimeConfig,
  settings: SettingsManager,
  defaults?: RoleConfig,
) {
  if (defaults) parseConfig({ roles: { researcher: defaults } });
  // Freeze Pi defaults separately from explicit role choices.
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
  const piModelDefaults = {
    ...(selectedModel ? { model: selectedModel } : {}),
    // Pi resolves thinking as per-model → saved default → medium.
    thinkingLevel:
      defaults?.thinkingLevel ??
      modelThinking ??
      settings.getDefaultThinkingLevel() ??
      "medium",
  };
  if (
    !piModelDefaults.model &&
    Object.values(config.effective.roles).some((role) => !role.model)
  )
    fail(
      "No Pi default model is selected. Select a model in Pi before /evoresearch start, or configure each role's model.",
    );
  return { ...config, pi_model_defaults: piModelDefaults };
}

export async function startResearch(
  cwd: string,
  options: ResearchStartupOptions & { parentResearchId?: string } = {},
): Promise<Connection> {
  const { task, baseline, project, config, settings } =
    await validateResearchSetup(cwd, options.projectTrusted);
  const active = project.find((record) => record.owner !== "stopped");
  if (active)
    fail(projectConflictMessage(active.research, active.owner === "unknown"));
  await assertBaselineUnchanged(task, baseline.commit);
  const source = options.parentResearchId
    ? project.find(
        ({ research }) => research.research_id === options.parentResearchId,
      )
    : undefined;
  const parent = source?.research;
  if (options.parentResearchId && !parent)
    fail(
      "The source research is no longer available in this checkout. Run /evoresearch start again.",
    );
  if (parent) {
    if (!parent.supervisor_instance_id)
      fail("The source research never started and cannot be forked.");
    const sourceTask = researchTask(parent);
    if (
      sourceTask.repo !== task.repo ||
      sourceTask.comparison_hash !== task.comparison_hash ||
      (
        await git(task.repo, [
          "diff",
          "--name-only",
          parent.baseline.commit,
          baseline.commit,
          "--",
          ".",
          ":(exclude,top)research.md",
          ":(exclude,top)research_spec.json",
          ":(exclude,top).pi/evoresearch/config.json",
          ":(exclude,top).pi/evoresearch/config.jsonc",
        ])
      ).trim()
    )
      fail(
        "The task or baseline has changed since the source research. Start an independent research for the new evaluation setup.",
      );
  }
  const startupConfig = withPiModelDefaults(config, settings, options.defaults);
  const store = new Store(statePath());
  let directory: string | undefined;
  let claimed = false;
  let researchId: string | undefined;
  try {
    const common = await projectIdentity(task.repo);
    await checkCleanupOwner(store, common);
    const researchRoot = await safePath(task.repo, ".evoresearch", false);
    await mkdir(researchRoot, { recursive: true, mode: 0o700 });
    const reserved = await reserveResearchDirectory(store, researchRoot);
    researchId = reserved.research_id;
    directory = reserved.directory;
    // Freeze input documents and configuration in the research_started transaction.
    const research: Research = {
      research_id: researchId,
      directory,
      ...researchDocuments(task),
      baseline: parent?.baseline ?? baseline,
      config: startupConfig,
      // Supervisor publishes running/starting atomically when it claims ownership.
      status: "stopped",
      pause_reason: null,
      created_at: Date.now(),
      state_version: 1,
      worker_launches: 0,
      researcher_refresh_count: 0,
      researcher_session: null,
      researcher_status: "stopped",
      limits: task.limits,
      supervisor_url: null,
      supervisor_instance_id: null,
      supervisor_pid: null,
      supervisor_start_identity: null,
      last_error: null,
    };
    try {
      store.createResearch(research, {
        parentResearchId: parent?.research_id,
        initialize(source) {
          requireNoCleanup(store, common);
          if (!source) return;
          if (!hasResearchDirectory(source.directory))
            fail(
              "The source research directory is missing. Start an independent research.",
            );
          requireSupervisorCommandCleanup(store, source.research_id);
          setForkResearcherContext(
            store,
            research.research_id,
            source,
            options.researcherForkMode,
          );
        },
      });
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
    claimed = await claimAttachment(store, researchId);
    await startSupervisor(store.path, researchId, {
      projectTrusted: settings.isProjectTrusted(),
      startupInput: options.startupInput,
    });
    return await connectionFor(store, researchId);
  } catch (error) {
    if (claimed && researchId) await releaseAttachment(store, researchId);
    throw error;
  } finally {
    store.close();
  }
}
/** Start an independent run using a stopped research as its source. */
export async function forkResearch(
  researchId: string,
  options: ResearchStartupOptions = {},
): Promise<Connection> {
  const store = new Store(statePath());
  let repo: string;
  try {
    repo = researchTask(store.getResearch(researchId)).repo;
  } finally {
    store.close();
  }
  return startResearch(repo, { ...options, parentResearchId: researchId });
}
function requireLocalResearch(directory: string, researchId: string) {
  if (!hasResearchDirectory(directory))
    fail(
      `Cannot attach to research ${researchId}. The local directory is missing or invalid.\n` +
        `${directory}\nCheck the project and research ID, or run /evoresearch attach to see available runs.`,
    );
}

/** A research has one attached frontend Pi, including saved read-only viewing.
 * Attach never starts a Supervisor or role.
 */
export async function attachResearch(
  cwd: string,
  researchId: string,
): Promise<Connection> {
  if (!/^[a-z0-9]{12}$/.test(researchId)) fail("Invalid research_id");
  const repo = await repositoryRoot(cwd);
  const directory = join(repo, ".evoresearch", researchId);
  requireLocalResearch(directory, researchId);
  if (!existsSync(statePath()))
    fail("No saved researches. Run /evoresearch start first.");
  const store = new Store(statePath());
  let claimed = false;
  try {
    if (!store.hasResearch(researchId) || store.paths(researchId).root !== repo)
      fail(
        `Cannot attach to research ${researchId}. No matching record for ${repo} in the current Pi profile.`,
      );
    claimed = await claimAttachment(store, researchId);
    const research = store.getResearch(researchId);
    if ((await researchOwnerState(research)) !== "stopped")
      return await connectionFor(store, researchId);
    await reconcileStoppedResearch(store, researchId);
    // Another Pi may have started or finished cleaning up while we checked the Supervisor.
    await checkCleanupOwner(store, await projectIdentity(repo));
    requireLocalResearch(directory, researchId);
    return await openHistoryViewer(store.path, researchId);
  } catch (error) {
    if (claimed) await releaseAttachment(store, researchId);
    throw error;
  } finally {
    store.close();
  }
}

export async function stopResearch(
  connection: Connection,
): Promise<Connection> {
  if (connection.readOnly) fail("This research is already stopped.");
  const store = new Store(statePath());
  const researchId = connection.research.research_id;
  try {
    const owner = store.getResearch(researchId);
    if (
      owner.supervisor_instance_id !==
      connection.research.supervisor_instance_id
    )
      fail("Research instance changed. Attach again before stopping it.");
    try {
      await command(connection, "stop");
    } catch (error) {
      if (
        store.getResearch(researchId).status !== "stopped" &&
        (await researchOwnerState(owner)) !== "stopped"
      )
        throw error;
    }
    const deadline = performance.now() + 20_000;
    while ((await researchOwnerState(owner)) !== "stopped") {
      if (performance.now() >= deadline)
        fail(
          "Research is still stopping. Attach again to inspect its state before starting another.",
        );
      await sleep(100);
    }
    const current = store.getResearch(researchId);
    if (current.supervisor_instance_id !== owner.supervisor_instance_id)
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
  const response = await fetchLocal(connection.address + path, {
    headers: { Authorization: "Bearer " + connection.token },
  });
  const value = await response.json();
  if (!response.ok)
    throw Object.assign(
      new Error((value as { error?: string }).error ?? "API request failed"),
      { code: (value as { code?: string }).code ?? "internal_error" },
    );
  return value as T;
}
export function snapshot(
  connection: Connection,
  population?: PopulationSnapshots,
  previous?: Snapshot,
) {
  if (population)
    return population.read(
      connection.research.research_id,
      (path) => get<SnapshotReadResponse>(connection, path),
      { previous },
    );
  return get<Snapshot>(connection, "/api/snapshot?include_inherited=0");
}
export function sessionLog(
  connection: Connection,
  target: string,
  asOf?: number,
  view: "history" | "context" = "history",
  before?: number,
  options: { terminal?: boolean } = {},
) {
  return get<SessionLogPage>(
    connection,
    "/api/session-log?target=" +
      encodeURIComponent(target) +
      (asOf === undefined ? "" : "&as_of=" + asOf) +
      "&view=" +
      view +
      (options.terminal ? "&terminal=1" : "") +
      (before === undefined ? "" : "&before=" + before),
  );
}
export async function command(
  connection: Connection,
  name: string,
  args: Record<string, unknown> = {},
): Promise<{ commit_seq: number }> {
  localAddress(connection.address);
  const response = await fetchLocal(connection.address + "/api/commands", {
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
  });
  const value = await response.json();
  if (!response.ok)
    throw Object.assign(
      new Error((value as { error?: string }).error ?? "Command failed"),
      { code: (value as { code?: string }).code ?? "internal_error" },
    );
  return value as { commit_seq: number };
}
export function dashboardUrl(connection: Connection) {
  const url = new URL(connection.address);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  )
    fail("Dashboard address must be an HTTPS origin");
  return url.origin + "/#token=" + encodeURIComponent(connection.token);
}
export async function resumeResearch(connection: Connection, path?: string) {
  const task = path
    ? await parseTask(resolve(path), researchTask(connection.research).repo)
    : undefined;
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
