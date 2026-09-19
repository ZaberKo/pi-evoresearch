import { existsSync } from "node:fs";
import { researchTask } from "./task/index.js";
import type { SessionLogPage } from "./protocol/index.js";
import { mkdir, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { Research, Snapshot, RoleConfig } from "./protocol/index.js";
import { Store } from "./store/index.js";
import {
  assertBaselineUnchanged,
  checkBaseline,
} from "./evaluation/baseline.js";
import { checkTooling } from "./evaluation/tooling.js";
import { parseTask, researchDocuments } from "./task/index.js";
import { resolveConfig, parseConfig } from "./config/index.js";
import { ensureExclude, git, safePath } from "./git.js";
import { atomicWrite, id, processIdentity, fail } from "./util.js";
import { ensureOwnedResearch } from "./supervisor/embedded.js";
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
import { promptTemplate } from "./roles/templates.js";
export interface Connection {
  research: Research;
  address: string;
  token: string;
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
  return { ...task, baseline, tooling, project };
}
export function listResearches(): Research[] {
  const store = new Store(statePath());
  try {
    return store.researches();
  } finally {
    store.close();
  }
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

export function prepareResearchReload(store: Store, researchId: string): void {
  store.mutate(researchId, "research_reload_requested", (m) => {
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
    const notice = promptTemplate("researcher-reloaded", {
      reason: run?.exit?.reason ?? "no completed shutdown record",
      recorded_at: run?.exit?.recorded_at ?? "unknown",
      unclean: !run?.exit || run.exit.reason === "unclean_exit",
      workers: JSON.stringify(
        store
          .workers(researchId)
          .filter((w) => w.status === "needs_decision")
          .map((w) => ({
            worker_id: w.worker_id,
            description: w.description,
            assignment: w.assignment.file_path,
            worktree: w.worktree_path,
            experiment: w.experiment_path,
            last_error: w.last_error,
          })),
        null,
        2,
      ),
      evaluations: JSON.stringify(
        store
          .evaluations(researchId)
          .filter((e) => e.status === "unknown")
          .map((e) => ({
            worker_id: e.worker_id,
            run_number: e.run_number,
            output_directory: e.output_directory,
            error: e.error,
          })),
        null,
        2,
      ),
    });
    store.setSetting(researcherContextKey(researchId), {
      request_id: id(),
      kind: "reload",
      source: source?.leaf_id ? source : null,
      notice,
    } satisfies ResearcherContext);
    research.researcher_session = null;
    research.researcher_status = "starting";
    return {};
  });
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
    !research.api_address ||
    !research.process_id ||
    !research.process_start_identity ||
    (await processIdentity(research.process_id)) !==
      research.process_start_identity
  )
    return false;
  try {
    localAddress(research.api_address);
    const r = await fetch(research.api_address + "/api/meta", {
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
        "Research is not running. Use /evoresearch start <task.md> in Pi to load saved progress.",
      );
    await reconcileStoppedResearch(store, researchId);
    research = store.getResearch(researchId);
    if ((await researchOwnerState(research)) !== "stopped")
      fail(
        "The research owner may still be running; cannot start another Supervisor.",
      );
    if (research.instance_id) prepareResearchReload(store, researchId);
    await ensureOwnedResearch(store.path, researchId);
    research = store.getResearch(researchId);
    if (!(await running(research)))
      fail(
        "Research manager did not become ready; inspect the persisted research error",
      );
  }
  return {
    research,
    address: research.api_address!,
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
    if (!/^[a-z2-7]{12}$/.test(researchId))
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
      "This Git project already has a running research; use /evoresearch start to open it.",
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
    thinking:
      defaults?.thinking ??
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
        if (options.startIfNeeded === false && !(await running(research)))
          continue;
        try {
          if (
            (await realpath(
              (
                await git(researchTask(research).repo, [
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
