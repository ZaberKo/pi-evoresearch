import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parseTask, parseTaskText } from "../src/task/index.js";
import { roleTaskContext } from "../src/roles/prompts.js";
import type { Research } from "../src/protocol/index.js";
import { isAllowedPath, assertAllowedPaths } from "../src/task/scope.js";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});
function task(repo = "/project", commit = "a".repeat(40)): string {
  return `---
repo: "${repo}"
base_commit: "${commit}"
---
# Improve the classifier
## Research task
Optimize classification under the fixed evaluation protocol.
### Goal
Improve predictions on the held-out set.
## Objectives and observations
### Primary objectives
- Minimize held-out loss (\`val_loss\`).
- Maximize \`accuracy\` on the held-out set.
### Auxiliary observables
- Record \`warnings\` emitted by the evaluator.
## Modification scope
Only modify \`src/**\` and \`model.py\`.
Do not modify \`src/evaluator.py\`.
## Evaluation
### Method
Use the fixed data split and seed.
Full experiment command:
\`\`\`sh
python model.py --evaluate
\`\`\`
Working directory: .
### Outputs
Write metrics.json to EVORESEARCH_OUTPUT_DIR using primary and auxiliary objects.
### Inputs and environment
Setup commands:
\`\`\`sh
python -m venv .venv
\`\`\`
Pass environment:
- DATA_ROOT
- CUDA_VISIBLE_DEVICES

- Input: heldout
  - Path: data/heldout.json
  - Fingerprint: sha256:verified-fixture
`;
}
describe("search task parsing", () => {
  it("maps ordinary metric bullets, explicit scope, commands, environment, and optional limits", () => {
    const spec = parseTaskText(task(), "/project/research.md");
    expect(spec.primary.map((v) => [v.key, v.direction])).toEqual([
      ["val_loss", "min"],
      ["accuracy", "max"],
    ]);
    expect(spec.auxiliary.map((v) => v.key)).toEqual(["warnings"]);
    expect(spec.scope.allow).toEqual(["src/**", "model.py"]);
    expect(spec.scope.deny).toEqual(["src/evaluator.py"]);
    expect(spec.limits.max_workers).toBeNull();
    expect(spec.evaluation.command).toBe("python model.py --evaluate");
    expect(spec.evaluation.setup_commands).toEqual(["python -m venv .venv"]);
    expect(spec.evaluation.pass_environment).toEqual([
      "DATA_ROOT",
      "CUDA_VISIBLE_DEVICES",
    ]);
    expect(spec.evaluation.inputs).toEqual([
      {
        name: "heldout",
        path: "/project/data/heldout.json",
        fingerprint: "sha256:verified-fixture",
      },
    ]);
  });
  it("accepts a JS project and simultaneous optional dispatch limits", () => {
    const raw = task()
      .replace(
        "base_commit:",
        "max_workers: 2\nmax_proposals: 9\nmax_walltime: 1500ms\nbase_commit:",
      )
      .replace("python model.py --evaluate", "node src/evaluate.mjs");
    const spec = parseTaskText(raw, "/project/research.md");
    expect(spec.limits).toMatchObject({
      max_workers: 2,
      max_proposals: 9,
      max_walltime: 1.5,
    });
    expect(spec.evaluation.command).toBe("node src/evaluate.mjs");
  });
  it("keeps budget changes out of comparison identity but detects changed evaluation conditions", () => {
    const base = parseTaskText(task(), "/project/research.md");
    const limited = parseTaskText(
      task().replace("repo:", "max_proposals: 5\nrepo:"),
      "/project/research.md",
    );
    const changed = parseTaskText(
      task().replace("fixed data split and seed", "different evaluation seed"),
      "/project/research.md",
    );
    expect(limited.comparison_hash).toBe(base.comparison_hash);
    expect(limited.hash).not.toBe(base.hash);
    expect(changed.comparison_hash).not.toBe(base.comparison_hash);
  });
  it.each([
    [
      "duplicate YAML",
      (s: string) =>
        s.replace("repo:", "max_workers: 2\nmax_workers: 3\nrepo:"),
    ],
    [
      "unknown YAML",
      (s: string) => s.replace("repo:", "schema_version: 1\nrepo:"),
    ],
    [
      "noninteger worker limit",
      (s: string) => s.replace("repo:", "max_workers: 1.5\nrepo:"),
    ],
    [
      "zero total budget",
      (s: string) => s.replace("repo:", "max_proposals: 0\nrepo:"),
    ],
    [
      "removed repair limit",
      (s: string) => s.replace("repo:", "max_repairs: 0\nrepo:"),
    ],
    ["relative repo", (s: string) => s.replace('"/project"', '"./project"')],
    ["short revision", (s: string) => s.replace("a".repeat(40), "HEAD")],
    [
      "ambiguous direction",
      (s: string) =>
        s.replace("Minimize held-out loss", "Measure held-out loss"),
    ],
    [
      "conflicting direction",
      (s: string) =>
        s.replace("Minimize held-out loss", "Minimize and maximize loss"),
    ],
    [
      "ambiguous output key",
      (s: string) => s.replace("(\`val_loss\`)", "(val loss)"),
    ],
    [
      "duplicate section",
      (s: string) => s.replace("### Goal", "### Goal\nOther goal\n### Goal"),
    ],
    ["escaping scope", (s: string) => s.replace("src/**", "../outside/**")],
    ["ambiguous scope", (s: string) => s.replace("Only modify", "Research")],
    [
      "no full command",
      (s: string) => s.replace("Full experiment command:", "Smoke command:"),
    ],
    [
      "duplicated limits in body",
      (s: string) =>
        s.replace("Use the fixed", "max_workers: 2\nUse the fixed"),
    ],
    [
      "missing output contract",
      (s: string) => s.replace("EVORESEARCH_OUTPUT_DIR", "/tmp/results"),
    ],
    [
      "environment values",
      (s: string) => s.replace("- DATA_ROOT", "- DATA_ROOT=secret"),
    ],
    [
      "replaced output binding",
      (s: string) => s.replace("- DATA_ROOT", "- EVORESEARCH_OUTPUT_DIR"),
    ],
  ])("rejects %s", (_, change) => {
    expect(() =>
      parseTaskText(change(task()), "/project/research.md"),
    ).toThrow();
  });
  it("parses fixed hypervolume reference separately from objectives", () => {
    const raw = task().replace(
      "### Auxiliary observables",
      "\nHypervolume reference:\n- val_loss: 3\n- accuracy: 0\n\n### Auxiliary observables",
    );
    const spec = parseTaskText(raw, "/project/research.md");
    expect(spec.primary).toHaveLength(2);
    expect(spec.hypervolume_reference).toEqual({ val_loss: 3, accuracy: 0 });
  });
  it("validates full Git commit objects and honors a prepared commit behind HEAD", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "evoresearch-task-"));
    dirs.push(dir);
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
    git("init", "--quiet");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.invalid");
    await writeFile(path.join(dir, "model.py"), 'print("prepared")\n');
    git("add", "model.py");
    git("commit", "--quiet", "-m", "prepared");
    const prepared = git("rev-parse", "HEAD");
    const file = path.join(dir, "research.md");
    await writeFile(file, task(dir, prepared));
    git("add", "research.md");
    git("commit", "--quiet", "-m", "task");
    expect((await parseTask(file)).base_commit).toBe(prepared);
    await writeFile(file, task(dir, git("rev-parse", "HEAD^{tree}")));
    await expect(parseTask(file)).rejects.toThrow("commit object");
  });
  it("does not execute the declared experiment while parsing", () => {
    expect(
      parseTaskText(
        task().replace("python model.py --evaluate", "exit 127"),
        "/project/research.md",
      ).evaluation.command,
    ).toBe("exit 127");
  });
});
describe("scope matching", () => {
  const scope = {
    allow: ["src/**", "model.py"],
    deny: ["src/private/**"],
    description: "",
  };
  it("honors deny, additions, dotfiles and traversal boundaries", () => {
    expect(isAllowedPath("src/new.ts", scope)).toBe(true);
    expect(isAllowedPath("src/.config", scope)).toBe(true);
    for (const p of [
      "src/private/key",
      "../src/new.ts",
      "src/../model.py",
      "/src/new.ts",
      "src\\new.ts",
      "model.py/else",
      "other.py",
    ])
      expect(isAllowedPath(p, scope)).toBe(false);
    expect(() => assertAllowedPaths(["src/new.ts", "other.py"], scope)).toThrow(
      "other.py",
    );
  });
});

describe("walltime authoring", () => {
  it.each([
    ["12h", 43200],
    ["43s", 43],
    ["1h30min", 5400],
    ["2 days 4 hours", 187200],
    ["1.5h", 5400],
    ["500ms", 0.5],
    ["2d", 172800],
    ["1w", 604800],
    ["1m", 60],
    ["1M", 2630016],
    ["1month", 2630016],
    ["1y", 31557600],
    ["1year", 31557600],
    ["1ms", 0.001],
    ["0h 43s", 43],
    ["1.5", 1.5],
    ["null", null],
  ])("normalizes %s into elapsed seconds", (value, seconds) => {
    const raw = task().replace("repo:", `max_walltime: ${value}\nrepo:`);
    const parsed = parseTaskText(raw, "/project/research.md");
    expect(parsed.limits.max_walltime).toBe(seconds);
    expect(parsed.comparison_hash).toBe(
      parseTaskText(task(), "/project/research.md").comparison_hash,
    );
  });
  it.each([
    "0",
    "-1",
    "0s",
    "-2h",
    "0.1ms",
    "0.0001",
    "12h junk",
    "1h-2m",
    "1mo",
    "1H",
    "1e3s",
    "1:30",
    "true",
    "[]",
    "{}",
    "999999999999999999y",
    '""',
    '"12"',
  ])("rejects invalid max_walltime %s", (value) => {
    expect(() =>
      parseTaskText(
        task().replace("repo:", `max_walltime: ${value}\nrepo:`),
        "/project/research.md",
      ),
    ).toThrow("max_walltime");
  });
  it("rejects the removed walltime field", () => {
    expect(() =>
      parseTaskText(
        task().replace("repo:", "max_wall_time_seconds: 10\nrepo:"),
        "/project/research.md",
      ),
    ).toThrow("unknown frontmatter field");
  });
});

it("accepts quoted instructions and enforces task structure and command declarations", async () => {
  const template = await readFile(
    new URL(
      "../skills/prepare-evoresearch/assets/research_template.md",
      import.meta.url,
    ),
    "utf8",
  );
  expect(() => parseTaskText(template, "/project/research.md")).toThrow(
    "repo must be an absolute repository path",
  );
  for (const quoted of [
    "Write one bullet per objective",
    "Write one bullet per objective with its output key in backticks and whether to minimize or maximize it.",
    "TODO: improve the report; replace TBD and FIXME markers.",
  ]) {
    const raw = task().replace(
      "Optimize classification under the fixed evaluation protocol.",
      `The evaluator prompt currently says "${quoted}"; tune that wording.`,
    );
    expect(() => parseTaskText(raw, "/project/research.md")).not.toThrow();
  }
  const commandInstruction = template.match(
    /Full experiment command:\n```sh\n(.*)\n```/,
  )?.[1];
  expect(commandInstruction).toBeTruthy();
  expect(() =>
    parseTaskText(
      task().replace("python model.py --evaluate", commandInstruction!),
      "/project/research.md",
    ),
  ).toThrow("template instruction");
  const raw =
    task()
      .replace("repo:", "max_walltime: 12h\nrepo:")
      .replace(
        "Write metrics.json to EVORESEARCH_OUTPUT_DIR using primary and auxiliary objects.",
        "The command writes `metrics.json` into `EVORESEARCH_OUTPUT_DIR` with `primary` (`val_loss`, `accuracy`) and `auxiliary` (`warnings`), plus `train.log`.",
      ) +
    "\n### Resources and coordination\nGPU 0 and GPU 1 are available; the Researcher assigns one GPU to each Worker without overlap.\n";
  const spec = parseTaskText(raw, "/project/research.md");
  expect(spec.limits.max_walltime).toBe(43200);
  expect(spec.evaluation.description).toContain("GPU 0 and GPU 1");
  expect(spec.evaluation.command).toBe("python model.py --evaluate");
  const changed = parseTaskText(
    raw.replace("GPU 0 and GPU 1", "GPU 0 only"),
    "/project/research.md",
  );
  expect(changed.comparison_hash).not.toBe(spec.comparison_hash);
  const minimal = raw
    .replace(/max_(?:workers|proposals|walltime):.*\n/g, "")
    .replace(/### Auxiliary observables[\s\S]*?(?=## Modification scope)/, "")
    .replace(/### Resources and coordination[\s\S]*/, "");
  const optional = parseTaskText(minimal, "/project/research.md");
  expect(optional.limits.max_walltime).toBeNull();
  expect(optional.auxiliary).toEqual([]);
});

it("preserves proposal strategy in Agent context and freezes it independently of task budgets", () => {
  const policy =
    "Investigate several architectural hypotheses, read relevant papers, then refine the strongest measured direction.";
  const raw = task().replace(
    "## Objectives and observations",
    "### Proposal strategy\n" + policy + "\n## Objectives and observations",
  );
  const parsed = parseTaskText(raw, "/project/research.md");
  const context = roleTaskContext("researcher", {
    task: parsed,
    directory: "/project/.evoresearch",
  } as Research);
  expect(context).toContain("### Proposal strategy\n" + policy);
  const changed = parseTaskText(
    raw.replace(
      policy,
      "Explore broadly before refining any single direction.",
    ),
    "/project/research.md",
  );
  expect(changed.comparison_hash).not.toBe(parsed.comparison_hash);
  const budget = parseTaskText(
    raw.replace("repo:", "max_workers: 2\nrepo:"),
    "/project/research.md",
  );
  expect(budget.comparison_hash).toBe(parsed.comparison_hash);
  expect(() =>
    parseTaskText(raw.replace(policy, ""), "/project/research.md"),
  ).toThrow("empty Proposal strategy");
});
