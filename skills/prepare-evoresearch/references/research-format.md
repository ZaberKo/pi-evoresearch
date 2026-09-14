# Research Markdown format

This is the task format that the parser and `/evoresearch` commands enforce. The [research template](../assets/research_template.md) shows the same structure as a writing guide; the [preparation skill](../SKILL.md) produces the concrete file. Reusable domain guidance uses the separate [domain preparation guide template](../assets/domain-preparation-guide_template.md) and is not parsed.

Write in English, preserving literal identifiers, paths and commands. A delivered task contains actual values and executable commands. The preparation skill reviews unresolved decisions and leftover template instructions; the parser checks structure and explicit declarations without rejecting prose merely for quoting authoring instructions or TODO markers.

## File and frontmatter

The task lives at the target repository root, normally `research.md`, or `<task-name>_research.md` when another task exists. Frontmatter fields:

| Field | Meaning |
|---|---|
| `repo` | Absolute path of the target Git repository root |
| `base_commit` | Full commit ID of the prepared code, in the repository's object format (not `HEAD`, a branch, a tag or an abbreviation) |
| `max_workers` | Optional positive integer: maximum simultaneously active Workers; new proposals wait for capacity |
| `max_proposals` | Optional positive integer: total accepted Workers over the research; reaching it pauses new proposals |
| `max_walltime` | Optional duration since first start; reaching it pauses new proposals |
| `max_parallel_evaluations` | Optional positive integer: formal executions running at once; further executions wait |
| `evaluation_timeout_seconds` | Optional positive number: terminates a single formal execution that runs longer |

Every limit may be omitted or null, which disables it, and a missing limit does not make a task incomplete. The repo and base_commit fields are required and cannot be null. Unknown or duplicate keys are rejected; do not add version, readiness or identity fields.

`max_walltime` accepts a portable subset of systemd time spans: `ms`, `s`/`sec`/`second(s)`, `m`/`min`/`minute(s)`, `h`/`hr`/`hour(s)`, `d`/`day(s)`, `w`/`week(s)`, `M`/`month(s)`, `y`/`year(s)`, case-sensitive, with decimals and compound forms (`1.5h`, `1h30min`, `2 days 4 hours`). A month is 30.44 days and a year 365.25 days. A bare YAML number means seconds. Zero, negative or malformed durations are rejected.

`base_commit` is the prepared-code commit created before the task file; the task is committed separately and never references its own commit. Research freezes this commit as the seed for every Worker launched with `parent_worker_id: null`.

## Structure

One title, then these groups and subsections:

| Group | Required | Optional |
|---|---|---|
| `## Research task` | `### Goal`; background prose may precede it | `### Proposal strategy` |
| `## Objectives and observations` | `### Primary objectives` | `### Auxiliary observables` |
| `## Modification scope` | list content | — |
| `## Evaluation` | `### Method`, `### Outputs` | `### Inputs and environment`, `### Resources and coordination` |

Duplicate canonical sections, conflicting declarations and empty required sections are rejected. Limits belong only in frontmatter; repeating them in the body is an error.

### Research task

Goal states the intended improvement and may be qualitative. Background may cite findings, code and papers; separate evidence from hypotheses. Proposal strategy is prose describing how the Researcher should develop proposals (breadth versus depth, required investigation, what a proposal must contain). It is part of the frozen research identity: changing it later requires a new research. The task imposes no novelty requirement, generation schedule or proposal quota unless the user asked for one.

### Objectives and observations

One ordinary bullet per entry, each naming exactly one output key in backticks; keys are unique across both subsections. Every primary objective states its direction in the sentence (minimize a loss, maximize a score); at least one is required, and its values must be finite numbers. Auxiliary observables may be numeric or descriptive and never enter ranking. No name/type/unit fields are used.

Results are compared on primary keys only: the tied best set for one objective, the non-dominated set for several. An optional `Hypervolume reference:` list under Primary objectives maps every primary key to a fixed number; without it, hypervolume is unavailable.

### Modification scope

A list of permitted areas and fixed boundaries, one per item. Each item states its permission in the sentence ("may edit", "only modify", "do not modify", `Allow:`/`Deny:` labels) and gives repository-relative paths or globs in backticks, for example "Workers may edit `src/model.py` and `configs/**`" or "Do not modify `src/evaluator.py`". Deny wins; absolute patterns and `..` are invalid; use `**` only when the user authorized the whole repository. Authorize the Worker record directory (`evo-*/**`); ancestor records stay protected by the framework. Semantic rules may be listed in the same group in plain language; they are enforced by review, not by path checks. At least one allowed path is required.

### Evaluation

**Method** explains how to evaluate a candidate and keep results comparable: the prepared API and its invocation, fixed conditions, required repetitions, and how raw samples within one run produce metric values. Across runs the framework always averages the successful runs of a Worker's final implementation, so declare repetitions here rather than choosing a per-Worker aggregation. Labeled declarations:

| Label | Meaning |
|---|---|
| `Full experiment command:` + code block | Required, exactly one. Passes `"$EVORESEARCH_OUTPUT_DIR"` to the CLI's output-directory argument |
| `Working directory:` | Optional literal worktree-relative directory, default `.` |

Keep smoke or debug invocations out of this block and clearly named elsewhere in Method.

**Outputs** must mention `EVORESEARCH_OUTPUT_DIR`, `metrics.json`, `primary` and `auxiliary`. The framework allocates a fresh execution directory for every formal run and passes its absolute path as `EVORESEARCH_OUTPUT_DIR`; the command writes there directly, without a shared default or extra nesting:

```json
{
  "primary": {"val_loss": 1.82},
  "auxiliary": {
    "elapsed_seconds": 95.4,
    "converged": true,
    "warnings": [],
    "optional_observation": null
  }
}
```

Exactly two top-level objects. Primary keys match the declared objectives and hold finite numbers (zero and negatives are valid). Auxiliary values may be any JSON; an unavailable observation is null, never fabricated. Publish metrics.json only after the required evaluation succeeded; on failure keep logs and exit nonzero. Large artifacts stay as files referenced from the report.

**Inputs and environment** (optional) records setup and data declarations:

| Label | Meaning |
|---|---|
| `Setup commands:` + code block | Runs from the Worker worktree root before the experiment |
| `Pass environment:` + list | Variable names to forward; never values |
| `- Input: <name>` with nested `- Path:` and optional `- Fingerprint:` | Fixed inputs. Paths are absolute or relative to the task file; fingerprints are `sha256:<64 hex>` for files or `sha256-tree:<64 hex>` for directories. Omit unknown fingerprints |

Startup records actual input hashes and formal runs verify them.

**Resources and coordination** (optional) describes available hardware and how the Researcher should assign it across Workers. The framework does not discover, reserve or enforce devices; Workers apply assignments through their shell commands.

## Validation

`/evoresearch check <task.md>` parses the file read-only and verifies `repo` and `base_commit` against the repository; it does not install dependencies or run experiments. Fix reported errors before committing the task. Parser success does not replace the smoke test or a review of the domain decisions; preparation evidence belongs in the delivery response, not in the task.
