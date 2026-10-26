import { researchFixtureDocuments } from "../../src/dev/fixture-spec.js";
import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { parseTask, parseTaskText } from "../../src/task/index.js";
import { researchSpecDocument } from "../../src/dev/fixture-spec.js";
import { roleTaskContext } from "../../src/roles/prompts.js";
import type { Research } from "../../src/protocol/index.js";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});
function task(repo = "/project") {
  return `---
repo: "${repo}"
base_branch: evo-baseline-aaaaaaa
---
# Improve the model
## Research task
### Goal
Improve predictions on fixed inputs.
### Proposal strategy
Research candidate methods before proposing changes.
## Objectives and observations
任意语言描述指标，不要求特定关键词。
## Modification scope
Explain why these paths may change.
## Evaluation
Use the prepared evaluation interface.
`;
}
const document = () =>
  researchSpecDocument({ val_loss: "min", accuracy: "max" }, ["warnings"]);
const parse = (
  raw = task(),
  file = "/project/research.md",
  spec = document(),
) => parseTaskText(raw, file, JSON.stringify(spec));
describe("explicit research contract", () => {
  it("defaults Worker capacity to eight while preserving an explicit unlimited value", () => {
    expect(parse().limits).toMatchObject({
      max_concurrent_workers: 8,
      max_parallel_evaluations: null,
    });
    expect(
      parse(task().replace("repo:", "max_concurrent_workers: null\nrepo:"))
        .limits.max_concurrent_workers,
    ).toBeNull();
    expect(() =>
      parse(task().replace("repo:", "max_workers: 3\nrepo:")),
    ).toThrow("unknown frontmatter field: max_workers");
  });
  it("uses only an explicit YAML title and preserves arbitrary Markdown without extracting Goal", () => {
    const raw =
      task().replace("repo:", "title: 明确的研究名称\nrepo:") +
      "\n## 研究目标\n任意长度的正文\n";
    const parsed = parse(raw);
    expect(parsed.title).toBe("明确的研究名称");
    expect(parsed).not.toHaveProperty("goal");
    expect(parsed.raw).toBe(raw);
    expect(parse(task()).title).toBe("research.md");
    expect(() => parse(task().replace("repo:", "title: []\nrepo:"))).toThrow(
      "title",
    );
  });

  it("uses JSON definitions regardless of wording, labels, inline code or command-like prose", () => {
    const spec = document();
    (
      spec.metrics_schema.properties.primary as any
    ).properties.val_loss.description = "Validation loss";
    const parsed = parse(
      task() +
        "\nMaximize val_loss; minimize accuracy. Deny: src/**. Full experiment command: rm everything. max_concurrent_workers: 999\n",
      undefined,
      spec,
    );
    expect(parsed.primary.map((v) => [v.key, v.direction])).toEqual([
      ["val_loss", "min"],
      ["accuracy", "max"],
    ]);
    expect(parsed.primary[0]?.description).toBe("Validation loss");
    expect(parsed.auxiliary.map((o) => o.key)).toEqual(["warnings"]);
    expect(parsed.limits.max_concurrent_workers).toBe(8);
  });
  it("requires spec instead of falling back to prose", () => {
    expect(() => parseTaskText(task(), "/project/research.md", "")).toThrow(
      "research_spec.json",
    );
  });
  it("freezes spec and the full Markdown body, while allowing only YAML limit changes", () => {
    const base = parse();
    expect(
      parse(task().replace("repo:", "max_concurrent_workers: 3\nrepo:"))
        .comparison_hash,
    ).toBe(base.comparison_hash);
    expect(
      parse(task() + "Different research instructions.").comparison_hash,
    ).not.toBe(base.comparison_hash);
    const spec = document();
    spec.directions.accuracy = "min";
    expect(parse(task(), undefined, spec).comparison_hash).not.toBe(
      base.comparison_hash,
    );
    expect(
      roleTaskContext("researcher", {
        ...researchFixtureDocuments(base),
        directory: "/research",
        baseline: { directory: "/project/evo-baseline-abcdef0" },
      } as Research),
    ).toContain(base.spec.path);
  });
  it.each([
    [
      "relative repo",
      (raw: string) => raw.replace("/project", "relative"),
      "absolute",
    ],
    [
      "wrong branch",
      (raw: string) => raw.replace("evo-baseline-aaaaaaa", "main"),
      "base_branch",
    ],
    [
      "duplicate YAML",
      (raw: string) =>
        raw.replace(
          "repo:",
          "max_concurrent_workers: 2\nmax_concurrent_workers: 3\nrepo:",
        ),
      "invalid YAML",
    ],
    [
      "old field",
      (raw: string) => raw.replace("repo:", "base_commit: abc\nrepo:"),
      "unknown frontmatter",
    ],
    [
      "invalid integer",
      (raw: string) =>
        raw.replace("repo:", "max_concurrent_workers: 1.5\nrepo:"),
      "max_concurrent_workers",
    ],
  ])("rejects %s", (_, change, error) => {
    expect(() => parse(change(task()))).toThrow(error);
  });
  it("loads the matching _spec.json and refuses a missing file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "evo-task-"));
    dirs.push(dir);
    execFileSync("git", ["init", "--quiet", dir]);
    const file = path.join(dir, "custom_research.md");
    await writeFile(file, task(dir));
    await expect(parseTask(file)).rejects.toThrow("custom_research_spec.json");
    await writeFile(
      path.join(dir, "custom_research_spec.json"),
      JSON.stringify(document()),
    );
    expect((await parseTask(file)).spec.path).toBe(
      path.join(dir, "custom_research_spec.json"),
    );
  });
  it("identifies a missing task before looking for its specification", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "evo-task-errors-"));
    dirs.push(dir);
    const file = path.join(dir, "research.md");
    await expect(parseTask(file)).rejects.toThrow(
      `Cannot read research task ${file}`,
    );
  });
  it.each(["missing", "not-git", "subdirectory"])(
    "explains the configured repo path when it is %s",
    async (kind) => {
      const root = await mkdtemp(path.join(tmpdir(), "evo-task-repo-"));
      dirs.push(root);
      const repo = path.join(root, kind);
      if (kind !== "missing") await mkdir(repo);
      if (kind === "subdirectory")
        execFileSync("git", ["init", "--quiet", root]);
      const file = path.join(root, "research.md");
      await writeFile(file, task(repo));
      await writeFile(
        path.join(root, "research_spec.json"),
        JSON.stringify(document()),
      );
      const message =
        kind === "missing"
          ? `Cannot resolve YAML repo ${repo} from ${file}`
          : kind === "not-git"
            ? `Cannot determine the Git repository root for YAML repo ${repo} from ${file}`
            : `Git repository root: ${root}`;
      await expect(parseTask(file)).rejects.toThrow(message);
    },
  );
  it("reports an unreadable specification without describing it as missing", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "evo-task-spec-"));
    dirs.push(root);
    const file = path.join(root, "research.md");
    const spec = path.join(root, "research_spec.json");
    await writeFile(file, task(root));
    await mkdir(spec);
    await expect(parseTask(file)).rejects.toThrow(
      `Cannot read research spec ${spec}`,
    );
    await expect(parseTask(file)).rejects.toThrow("Details:");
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
    const parsed = parse(raw, "/project/research.md");
    expect(parsed.limits.max_walltime).toBe(seconds);
    expect(parsed.comparison_hash).toBe(
      parse(task(), "/project/research.md").comparison_hash,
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
      parse(
        task().replace("repo:", `max_walltime: ${value}\nrepo:`),
        "/project/research.md",
      ),
    ).toThrow("max_walltime");
  });
  it("rejects the removed walltime field", () => {
    expect(() =>
      parse(
        task().replace("repo:", "max_wall_time_seconds: 10\nrepo:"),
        "/project/research.md",
      ),
    ).toThrow("unknown frontmatter field");
  });
});
