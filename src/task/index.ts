import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { parseDocument } from "yaml";
import type { Research, TaskLimits, TaskSpec } from "../protocol/index.js";
import { errorMessage, hash as sha } from "../util.js";
import { parseWalltime } from "./walltime.js";
import { parseResearchSpec, researchSpecPath } from "./spec.js";

const positiveInteger = new Set([
  "max_concurrent_workers",
  "max_proposals",
  "max_parallel_evaluations",
]);
const limitNames = [
  ...positiveInteger,
  "max_walltime",
  "evaluation_timeout_seconds",
];
function fail(message: string): never {
  throw new Error(`Invalid research task: ${message}`);
}
export function parseTaskText(
  raw: string,
  file: string,
  specRaw: string,
  repo: string,
): TaskSpec {
  const source = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const front = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(source);
  if (!front) fail("a YAML frontmatter block is required");
  const document = parseDocument(front[1]!, { uniqueKeys: true, strict: true });
  if (document.warnings.length)
    fail(
      "unsupported YAML: " + document.warnings.map((e) => e.message).join("; "),
    );
  if (document.errors.length)
    fail(`invalid YAML: ${document.errors.map((e) => e.message).join("; ")}`);
  let meta: unknown;
  try {
    meta = document.toJS({ maxAliasCount: 0 });
  } catch {
    fail("YAML aliases are unsupported");
  }
  if (!meta || typeof meta !== "object" || Array.isArray(meta))
    fail("frontmatter must be a mapping");
  const data = meta as Record<string, unknown>;
  for (const key of Object.keys(data))
    if (!["base_branch", "title", ...limitNames].includes(key))
      fail(`unknown frontmatter field: ${key}`);
  if (
    typeof data.base_branch !== "string" ||
    !/^evo-baseline-[0-9a-f]{7}$/.test(data.base_branch)
  )
    fail(
      "base_branch must be evo-baseline- followed by 7 lowercase hexadecimal characters, for example evo-baseline-a1b2c3d",
    );
  const limits = {} as TaskLimits;
  for (const name of limitNames as (keyof TaskLimits)[]) {
    const value = data[name];
    if (value === undefined) {
      limits[name] = name === "max_concurrent_workers" ? 8 : null;
      continue;
    }
    if (value === null) {
      limits[name] = null;
      continue;
    }
    if (name === "max_walltime") {
      limits.max_walltime = parseWalltime(value);
      continue;
    }
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value <= 0 ||
      (positiveInteger.has(name) && !Number.isSafeInteger(value))
    )
      fail(
        `invalid ${name}: expected positive ${name.endsWith("seconds") ? "number" : "integer"} or null`,
      );
    limits[name] = value;
  }
  const markdown = source.slice(front[0].length);
  if (!markdown.trim()) fail("Markdown body is empty");
  if (
    data.title !== undefined &&
    (typeof data.title !== "string" || !data.title.trim())
  )
    fail("title must be a nonempty string when provided");
  const contract = parseResearchSpec(specRaw, researchSpecPath(file));
  const spec: TaskSpec = {
    path: path.resolve(file),
    raw,
    hash: sha(raw),
    spec: {
      path: researchSpecPath(file),
      raw: specRaw,
      metrics_schema: contract.metrics_schema,
      result_schema: contract.result_schema,
    },
    comparison_hash: sha(
      JSON.stringify({ base_branch: data.base_branch, markdown, contract }),
    ),
    repo: path.resolve(repo),
    base_branch: data.base_branch,
    title: typeof data.title === "string" ? data.title : path.basename(file),
    primary: contract.primary,
    auxiliary: contract.auxiliary,
    limits,
  };
  return spec;
}
export async function parseTask(file: string, repo: string): Promise<TaskSpec> {
  let resolved: string;
  let raw: string;
  try {
    resolved = await realpath(file);
    raw = await readFile(resolved, "utf8");
  } catch (error) {
    throw new Error(
      `Cannot read research task ${path.resolve(file)}. Check that the Markdown file exists and is readable. Details: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  const companion = researchSpecPath(resolved);
  let spec: string;
  try {
    spec = await readFile(companion, "utf8");
  } catch (error) {
    throw new Error(
      `Cannot read research spec ${companion}. Check that the companion JSON file exists and is readable. Details: ${errorMessage(error)}`,
      { cause: error },
    );
  }
  return parseTaskText(raw, resolved, spec, repo);
}

/** Parse frozen documents using the repository captured by the baseline location. */
const parsedResearchTasks = new WeakMap<Research, TaskSpec>();
export function researchTask(research: Research): TaskSpec {
  let task = parsedResearchTasks.get(research);
  if (
    !task ||
    task.raw !== research.research_instructions.content ||
    task.path !== research.research_instructions.file_path ||
    task.spec.raw !== research.research_specification.content ||
    task.spec.path !== research.research_specification.file_path
  ) {
    task = parseTaskText(
      research.research_instructions.content,
      research.research_instructions.file_path,
      research.research_specification.content,
      path.dirname(research.baseline.directory),
    );
    task.spec.path = research.research_specification.file_path;
    parsedResearchTasks.set(research, task);
  }
  return task;
}
export function researchDocuments(
  task: TaskSpec,
): Pick<Research, "research_instructions" | "research_specification"> {
  return {
    research_instructions: { file_path: task.path, content: task.raw },
    research_specification: {
      file_path: task.spec.path,
      content: task.spec.raw,
    },
  };
}
