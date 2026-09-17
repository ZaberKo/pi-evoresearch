import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseDocument } from "yaml";
import { unified } from "unified";
import remarkParse from "remark-parse";
import type { TaskLimits, TaskSpec } from "../protocol/index.js";
import { hash as sha } from "../util.js";
import { parseWalltime } from "./walltime.js";
import { parseResearchSpec, researchSpecPath } from "./spec.js";

type Node = { type: string; value?: string; depth?: number; children?: Node[] };
const text = (node: Node): string =>
  node.value ?? (node.children ?? []).map(text).join(" ");
const positiveInteger = new Set([
  "max_workers",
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
    if (!["repo", "base_branch", ...limitNames].includes(key))
      fail(`unknown frontmatter field: ${key}`);
  if (
    typeof data.repo !== "string" ||
    !path.isAbsolute(data.repo) ||
    !data.repo.trim()
  )
    fail("repo must be an absolute repository path");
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
    if (value === undefined || value === null) {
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
  // Markdown headings are used for display only. Execution policy comes from JSON.
  const nodes =
    (unified().use(remarkParse).parse(markdown) as unknown as Node).children ??
    [];
  const title = nodes.find((n) => n.type === "heading" && n.depth === 1);
  const goalIndex = nodes.findIndex(
    (n) => n.type === "heading" && text(n) === "Goal",
  );
  const goalNodes: Node[] = [];
  for (const node of nodes.slice(goalIndex + 1)) {
    if (goalIndex < 0 || node.type === "heading") break;
    goalNodes.push(node);
  }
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
    repo: path.resolve(data.repo),
    base_branch: data.base_branch,
    title: title ? text(title) : path.basename(file),
    goal: goalNodes.map(text).join("\n"),
    primary: contract.primary,
    auxiliary: contract.auxiliary,
    limits,
  };
  return spec;
}
const exec = promisify(execFile);
export async function parseTask(file: string): Promise<TaskSpec> {
  const resolved = await realpath(file);
  const companion = researchSpecPath(resolved);
  let spec: string;
  try {
    spec = await readFile(companion, "utf8");
  } catch (error) {
    throw new Error(
      `Cannot read research spec ${companion}. Prepare and commit the Research spec file.`,
      { cause: error },
    );
  }
  const task = parseTaskText(await readFile(resolved, "utf8"), resolved, spec);
  const repo = await realpath(task.repo);
  const root = (
    await exec("git", ["-C", repo, "rev-parse", "--show-toplevel"], {
      maxBuffer: 1024 * 1024,
    })
  ).stdout.trim();
  if ((await realpath(root)) !== repo)
    fail("repo must point to the Git repository root");
  task.repo = repo;
  return task;
}
