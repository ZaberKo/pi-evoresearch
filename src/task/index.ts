import { readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parseDocument } from "yaml";
import { unified } from "unified";
import remarkParse from "remark-parse";
import type {
  TaskLimits,
  TaskSpec,
  Objective,
  Observation,
} from "../protocol/index.js";
import { parseWalltime } from "./walltime.js";
import { validateScopePattern } from "./scope.js";

type Node = { type: string; value?: string; depth?: number; children?: Node[] };
type Section = {
  title: string;
  level: number;
  nodes: Node[];
  children: Section[];
};
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const text = (node: Node): string =>
  node.value ??
  (node.children ?? []).map(text).join(node.type === "list" ? "\n" : "");
const inlineCodes = (node: Node): string[] =>
  node.type === "inlineCode"
    ? [node.value!]
    : (node.children ?? []).flatMap(inlineCodes);
const normalized = (name: string) => name.trim().toLowerCase();
const positiveInteger = new Set([
  "max_workers",
  "max_proposals",
  "max_parallel_evaluations",
]);
const nonnegativeInteger = new Set(["max_repairs"]);
const limitNames = [
  ...positiveInteger,
  ...nonnegativeInteger,
  "max_walltime",
  "evaluation_timeout_seconds",
];
function fail(message: string): never {
  throw new Error(`Invalid research task: ${message}`);
}
function content(section: Section): string {
  return section.nodes.map(text).join("\n").trim();
}
function child(
  parent: Section,
  name: string,
  required = true,
): Section | undefined {
  const found = parent.children.find(
    (s) => normalized(s.title) === normalized(name),
  );
  if (!found && required) fail(`missing ${name} section`);
  return found;
}
function sections(nodes: Node[]): Section {
  const root: Section = { title: "", level: 0, nodes: [], children: [] };
  const stack = [root];
  for (const node of nodes) {
    if (node.type !== "heading") {
      stack.at(-1)!.nodes.push(node);
      continue;
    }
    while (stack.at(-1)!.level >= node.depth!) stack.pop();
    const parent = stack.at(-1)!;
    const title = text(node);
    if (parent.children.some((s) => normalized(s.title) === normalized(title)))
      fail(`duplicate section: ${title}`);
    const section = { title, level: node.depth!, nodes: [], children: [] };
    parent.children.push(section);
    stack.push(section);
  }
  return root;
}
function requiredContent(section: Section): string {
  const value = content(section);
  if (!value) fail(`empty ${section.title} section`);
  return value;
}
function metricKey(node: Node): string {
  const description = text(node);
  const keys = [
    ...new Set(
      inlineCodes(node)
        .filter((k) =>
          /^(?:(?:primary|auxiliary)\.)?[a-zA-Z_][a-zA-Z0-9_-]*$/.test(k),
        )
        .map((k) => k.replace(/^(primary|auxiliary)\./, "")),
    ),
  ];
  const leading = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:/.exec(description)?.[1];
  if (!keys.length && leading) keys.push(leading);
  if (keys.length !== 1)
    fail(`metric must identify exactly one output key: ${description}`);
  return keys[0]!;
}
function metrics(
  section: Section,
  primary: boolean,
): (Objective | Observation)[] {
  const result: (Objective | Observation)[] = [];
  let references = false;
  for (const node of section.nodes) {
    if (
      node.type === "paragraph" &&
      /^Hypervolume reference\s*:/i.test(text(node))
    ) {
      references = true;
      continue;
    }
    if (node.type !== "list") continue;
    if (references) {
      references = false;
      continue;
    }
    for (const item of node.children ?? []) {
      if (item.children?.some((n) => n.type === "list"))
        fail("objective and observation bullets cannot contain nested fields");
      const description = text(item).trim();
      const key = metricKey(item);
      if (result.some((m) => m.key === key))
        fail(`duplicate metric key: ${key}`);
      if (!primary) {
        result.push({ key, description });
        continue;
      }
      const min =
        /\b(minimi[sz](?:e|es|ed|ing|ation)|min|lower (?:is )?better|smaller (?:is )?better|reduce|decrease)\b/i.test(
          description,
        );
      const max =
        /\b(maximi[sz](?:e|es|ed|ing|ation)|max|higher (?:is )?better|larger (?:is )?better|increase)\b/i.test(
          description,
        );
      if (min === max)
        fail(`objective ${key} must have one explicit optimization direction`);
      result.push({ key, description, direction: min ? "min" : "max" });
    }
  }
  if (primary && !result.length)
    fail("at least one primary objective is required");
  return result;
}
function reference(
  section: Section,
  objectives: Objective[],
): Record<string, number> | undefined {
  let result: Record<string, number> | undefined;
  for (let i = 0; i < section.nodes.length; i++) {
    if (!/^Hypervolume reference\s*:/i.test(text(section.nodes[i]!))) continue;
    if (result) fail("duplicate Hypervolume reference");
    const list = section.nodes[++i];
    if (list?.type !== "list") fail("Hypervolume reference requires a list");
    result = Object.create(null) as Record<string, number>;
    for (const item of list.children ?? []) {
      const match =
        /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*$/i.exec(
          text(item),
        );
      if (!match || !Number.isFinite(Number(match[2])))
        fail("Hypervolume reference entries must be key: finite-number");
      if (Object.hasOwn(result, match[1]!))
        fail(`duplicate Hypervolume key: ${match[1]}`);
      result[match[1]!] = Number(match[2]);
    }
    if (
      Object.keys(result).length !== objectives.length ||
      objectives.some((o) => !Object.hasOwn(result!, o.key))
    )
      fail("Hypervolume reference keys must match every primary objective");
  }
  return result;
}
function scope(section: Section): TaskSpec["scope"] {
  const description = requiredContent(section);
  const allow: string[] = [],
    deny: string[] = [];
  let mode: "allow" | "deny" | undefined;
  const fragments = (node: Node): Node[] =>
    node.type === "list" || node.type === "listItem"
      ? (node.children ?? []).flatMap(fragments)
      : [node];
  for (const node of section.nodes.flatMap(fragments)) {
    const sentence = text(node).trim();
    const label = /^(allow(?:ed)?|deny|denied|disallow(?:ed)?)\s*:/i.exec(
      sentence,
    );
    if (label) mode = /^allow/i.test(label[1]!) ? "allow" : "deny";
    const parts = sentence.split(
      /;|\.(?=\s+(?:do not|never|only|allow|deny|keep)\b)/i,
    );
    for (const part of parts) {
      const negative =
        /\b(do not (?:edit|modify|change|touch)|must not (?:edit|modify|change|touch)|never (?:edit|modify|change|touch)|deny|denied|disallow(?:ed)?|read.only|immutable|unchanged|forbid(?:den)?)\b/i.test(
          part,
        );
      const positive =
        /\b(allow(?:ed)?|(?:may|can) (?:edit|modify|change)|only (?:edit|modify|change)|editable|modif(?:y|ication of)|edit)\b/i.test(
          part.replace(
            /\b(?:do not|must not|never)\s+(?:edit|modify|change|touch)/gi,
            "",
          ),
        );
      const direction = negative ? "deny" : positive ? "allow" : mode;
      // Inline code is the preferred unambiguous path notation. Labeled simple lists also work.
      let paths = inlineCodes(node).filter((p) => part.includes(p));
      if (!paths.length && direction) {
        const remainder = part
          .replace(/^(?:allow(?:ed)?|deny|denied|disallow(?:ed)?)\s*:\s*/i, "")
          .trim();
        if (
          /^(?:[.\w*?\[\]{}!/-]+)(?:\s*,\s*[.\w*?\[\]{}!/-]+)*\/?$/.test(
            remainder,
          )
        )
          paths = remainder.split(/\s*,\s*/);
      }
      if (paths.length && !direction)
        fail(`scope must explicitly allow or deny paths: ${part}`);
      if (negative && positive && paths.length > 1)
        fail(
          `split conflicting scope permissions into separate sentences: ${part}`,
        );
      for (const value of paths) {
        validateScopePattern(value);
        (direction === "allow" ? allow : deny).push(value);
      }
    }
    // Labels may govern a following list, but ordinary prose cannot leak permissions forward.
    if (!label && node.type !== "paragraph") mode = undefined;
  }
  if (!allow.length)
    fail(
      "Modification scope must explicitly authorize repository-relative paths or globs",
    );
  return { allow: [...new Set(allow)], deny: [...new Set(deny)], description };
}
function blocks(section: Section, label: string): string[] {
  const found: string[] = [];
  const matcher = new RegExp("^" + label + "\\s*:\\s*$", "i");
  for (let i = 0; i < section.nodes.length; i++) {
    if (
      !text(section.nodes[i]!)
        .trim()
        .split("\n")
        .some((line) => matcher.test(line.trim()))
    )
      continue;
    const next = section.nodes[i + 1];
    if (next?.type !== "code" || !next.value?.trim())
      fail(`${label} must be followed by a nonempty code block`);
    found.push(next.value.trim());
  }
  return found;
}
function uniqueLabel(section: Section, label: string): string | undefined {
  const found: string[] = [];
  const matcher = new RegExp("^" + label + "\\s*:\\s*(.*)$", "i");
  for (const node of section.nodes) {
    for (const line of text(node).split("\n")) {
      const match = matcher.exec(line.trim());
      if (match) found.push(match[1]!.trim());
    }
  }
  if (found.length > 1) fail(`duplicate ${label}`);
  return found[0];
}
function evaluation(
  section: Section,
  taskPath: string,
): TaskSpec["evaluation"] {
  const method = child(section, "Method")!;
  const outputs = child(section, "Outputs")!;
  requiredContent(method);
  const outputText = requiredContent(outputs);
  for (const word of [
    "EVORESEARCH_OUTPUT_DIR",
    "metrics.json",
    "primary",
    "auxiliary",
  ])
    if (!outputText.includes(word))
      fail(`Outputs must specify the ${word} contract`);
  const commands = blocks(method, "Full experiment command");
  if (commands.length !== 1)
    fail(
      "Method must contain exactly one labeled Full experiment command code block",
    );
  const working_directory = uniqueLabel(method, "Working directory") ?? ".";
  if (working_directory !== ".") validateScopePattern(working_directory);
  if (/[\*?{}\[\]]/.test(working_directory))
    fail("Working directory must be a literal worktree-relative directory");
  const resources = child(section, "Resources and coordination", false);
  const environment = child(section, "Inputs and environment", false);
  const pass_environment: string[] = [];
  const inputs: TaskSpec["evaluation"]["inputs"] = [];
  const setup_commands = environment
    ? blocks(environment, "Setup commands")
    : [];
  if (setup_commands.length > 1) fail("duplicate Setup commands");
  if (environment) {
    let seenPass = false;
    for (let i = 0; i < environment.nodes.length; i++) {
      const node = environment.nodes[i]!;
      if (/^Pass environment\s*:/i.test(text(node))) {
        if (seenPass) fail("duplicate Pass environment");
        seenPass = true;
        const next = environment.nodes[++i];
        if (next?.type !== "list")
          fail("Pass environment requires a variable-name list");
        for (const item of next.children ?? []) {
          const name = text(item).trim();
          if (/^Input\s*:/i.test(name)) continue;
          if (
            !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ||
            name === "EVORESEARCH_OUTPUT_DIR"
          )
            fail(`Invalid forwarded environment variable: ${name}`);
          if (pass_environment.includes(name))
            fail(`duplicate forwarded variable: ${name}`);
          pass_environment.push(name);
        }
      }
      const inputList = node.type === "list" ? node : environment.nodes[i];
      if (inputList?.type === "list") {
        for (const item of inputList.children ?? []) {
          const first = item.children?.[0];
          const name =
            first && /^Input\s*:\s*(.+)$/i.exec(text(first).trim())?.[1];
          if (!name) continue;
          if (inputs.some((v) => v.name === name))
            fail(`duplicate input: ${name}`);
          const nested = item.children?.find((n) => n.type === "list");
          const declarations = new Map<string, string>();
          for (const entry of nested?.children ?? []) {
            const match = /^(Path|Fingerprint)\s*:\s*(.+)$/i.exec(
              text(entry).trim(),
            );
            if (!match)
              fail("Input entries support Path and optional Fingerprint");
            const key = match[1]!.toLowerCase();
            if (declarations.has(key)) fail(`duplicate input ${key}`);
            declarations.set(key, match[2]!);
          }
          const inputPath = declarations.get("path");
          if (!inputPath) fail(`Input ${name} requires Path`);
          const fingerprint = declarations.get("fingerprint");
          inputs.push({
            name,
            path: path.resolve(path.dirname(taskPath), inputPath),
            ...(fingerprint && !/^(unknown|unspecified)$/i.test(fingerprint)
              ? { fingerprint }
              : {}),
          });
        }
      }
    }
  }
  return {
    command: commands[0]!,
    working_directory,
    setup_commands,
    pass_environment,
    inputs,
    description: [
      content(method),
      outputText,
      environment ? content(environment) : "",
      resources ? requiredContent(resources) : "",
    ]
      .filter(Boolean)
      .join("\n\n"),
  };
}
export function parseTaskText(raw: string, file: string): TaskSpec {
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
    if (!["repo", "base_commit", ...limitNames].includes(key))
      fail(`unknown frontmatter field: ${key}`);
  if (
    typeof data.repo !== "string" ||
    !path.isAbsolute(data.repo) ||
    !data.repo.trim()
  )
    fail("repo must be an absolute repository path");
  if (
    typeof data.base_commit !== "string" ||
    !/^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/.test(data.base_commit)
  )
    fail("base_commit must be a full 40- or 64-character commit ID");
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
    const zero = nonnegativeInteger.has(name);
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      (zero ? value < 0 : value <= 0) ||
      ((positiveInteger.has(name) || zero) && !Number.isSafeInteger(value))
    )
      fail(
        `invalid ${name}: expected ${zero ? "nonnegative" : "positive"} ${name.endsWith("seconds") ? "number" : "integer"} or null`,
      );
    limits[name] = value;
  }
  const markdown = source.slice(front[0].length);
  const tree = unified().use(remarkParse).parse(markdown) as unknown as Node;
  const prose = (tree.children ?? [])
    .filter((n) => n.type !== "code")
    .map(text)
    .join("\n");
  if (
    /\b(?:TODO|TBD|FIXME)\b|__REQUIRED_|\bTask title\b|Describe the problem, relevant background|State what you want to improve|State each objective and whether|State what may be changed in this project/i.test(
      prose,
    )
  )
    fail("unfinished task contains TODOs or authoring placeholders");
  if (
    /\b(?:max_workers|max_proposals|max_walltime|max_parallel_evaluations|evaluation_timeout_seconds|max_repairs)\s*:/i.test(
      prose,
    )
  )
    fail("task limits belong only in frontmatter");
  const structure = sections(tree.children ?? []);
  if (structure.children.length !== 1 || structure.children[0]!.level !== 1)
    fail("exactly one level-one task title is required");
  const task = structure.children[0]!;
  for (const section of task.children) {
    if (
      section.level !== 2 ||
      ![
        "research task",
        "objectives and observations",
        "modification scope",
        "evaluation",
      ].includes(normalized(section.title))
    )
      fail(`unexpected task group: ${section.title}`);
  }
  const acceptedChildren: Record<string, string[]> = {
    "research task": ["goal", "proposal strategy"],
    "objectives and observations": [
      "primary objectives",
      "auxiliary observables",
    ],
    "modification scope": [],
    evaluation: [
      "method",
      "outputs",
      "inputs and environment",
      "resources and coordination",
    ],
  };
  for (const group of task.children)
    for (const sub of group.children) {
      if (
        sub.level !== 3 ||
        !acceptedChildren[normalized(group.title)]!.includes(
          normalized(sub.title),
        ) ||
        sub.children.length
      )
        fail(`unexpected subsection: ${sub.title}`);
    }
  const research = child(task, "Research task")!;
  const goals = child(research, "Goal")!;
  const strategy = child(research, "Proposal strategy", false);
  const objectives = child(task, "Objectives and observations")!;
  const prim = child(objectives, "Primary objectives")!;
  const aux = child(objectives, "Auxiliary observables", false);
  const primary = metrics(prim, true) as Objective[];
  const auxiliary = aux ? (metrics(aux, false) as Observation[]) : [];
  if (auxiliary.some((a) => primary.some((p) => p.key === a.key)))
    fail("primary and auxiliary keys must be distinct");
  const spec: TaskSpec = {
    path: path.resolve(file),
    raw,
    hash: sha(raw),
    comparison_hash: "",
    repo: path.resolve(data.repo),
    base_commit: data.base_commit.toLowerCase(),
    title: task.title,
    goal: requiredContent(goals),
    primary,
    auxiliary,
    scope: scope(child(task, "Modification scope")!),
    evaluation: evaluation(child(task, "Evaluation")!, path.resolve(file)),
    limits,
  };
  const hv = reference(prim, primary);
  if (hv) spec.hypervolume_reference = hv;
  spec.comparison_hash = sha(
    JSON.stringify({
      base_commit: spec.base_commit,
      goal: spec.goal,
      proposal_strategy: strategy ? requiredContent(strategy) : null,
      primary,
      auxiliary,
      scope: spec.scope,
      evaluation: spec.evaluation,
      hypervolume_reference: hv ?? null,
    }),
  );
  return spec;
}
const exec = promisify(execFile);
export async function parseTask(file: string): Promise<TaskSpec> {
  const resolved = await realpath(file);
  const task = parseTaskText(await readFile(resolved, "utf8"), resolved);
  const repo = await realpath(task.repo);
  const git = async (...args: string[]) =>
    (
      await exec("git", ["-C", repo, ...args], { maxBuffer: 1024 * 1024 })
    ).stdout.trim();
  const root = await git("rev-parse", "--show-toplevel");
  if ((await realpath(root)) !== repo)
    fail("repo must point to the Git repository root");
  const format = await git("rev-parse", "--show-object-format");
  const length =
    format === "sha1"
      ? 40
      : format === "sha256"
        ? 64
        : fail(`unsupported Git object format: ${format}`);
  if (task.base_commit.length !== length)
    fail(`base_commit must use the repository's ${format} object format`);
  if ((await git("cat-file", "-t", task.base_commit)) !== "commit")
    fail("base_commit must identify a commit object");
  task.repo = repo;
  return task;
}
