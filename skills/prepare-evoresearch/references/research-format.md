# Research Markdown format

The parser and `/evoresearch` commands implement this task format. Use the [search-task template](../assets/research_template.md) with the [preparation skill](../SKILL.md). Authors of reusable task-class guidance can use the separate [domain preparation guide template](../assets/domain-preparation-guide_template.md).

## Document structure

### File and frontmatter

The preparation skill generates one task at the target repository root, normally `research.md`, or a distinct `<task-name>_research.md`. Its frontmatter requires the repository and prepared commit; Worker and budget limits are optional:

| Field | Meaning |
|---|---|
| `repo` | Absolute target Git repository root |
| `base_commit` | Full immutable prepared-code commit ID |
| `max_workers` | Optional positive integer or null: maximum simultaneously accepted, nonterminal Workers |
| `max_proposals` | Optional positive integer or null: maximum accepted new Workers across the research |
| `max_walltime` | Optional duration (e.g. `12h`, `43s`, `1h30min`) or null: elapsed time allowed for accepting new proposals |

max_walltime uses a portable subset of [systemd time spans](https://github.com/systemd/systemd/blob/main/man/systemd.time.xml), without requiring systemd. Supported units: `ms`/`msec`; `s`/`sec`/`second`/`seconds`; `m`/`min`/`minute`/`minutes`; `h`/`hr`/`hour`/`hours`; `d`/`day`/`days`; `w`/`week`/`weeks`; `M`/`month`/`months`; `y`/`year`/`years`. Units are case-sensitive. Decimal components and compound durations work with or without spaces (`1.5h`, `1h30min`, `2 days 4 hours`). A month is 30.44 days and a year is 365.25 days: these are fixed elapsed budgets, not calendar dates. A YAML number means seconds. Use null or omit the field to disable it; zero, negative, sub-millisecond, unsafe or malformed durations are rejected. The parser normalizes max_walltime to seconds for runtime scheduling; the original task preserves the authored duration.

All three limits may be omitted or null, disabling that individual restriction. Fill only user-supplied or applicable guide limits; a missing optional limit is not an incomplete task and does not require clarification. Apply configured conditions with OR: any reached limit blocks a new proposal. These values do not come from framework configuration or LLM concurrency. Do not add schema_version, readiness, or task_id.

Optional task-specific frontmatter fields are max_parallel_evaluations (positive integer), evaluation_timeout_seconds (positive number or null), and max_repairs (nonnegative integer or null). Omission adds no corresponding limit. Hardware inventory and allocation rules belong in Evaluation prose: the Researcher assigns resources in Worker assignment Markdown and the Worker applies shell settings. The framework does not discover or reserve CPU/GPU devices.

A Worker has at most one active review or formal execution at a time. There is no independent Reviewer count setting. LLM limits, role models/thinking, and context strategy belong in framework configuration, not task YAML.

Resolve the user's chosen starting revision, or inspect HEAD when none was supplied. The preparation skill normally creates and switches to an unused `evo-prepare-<short-name>` branch, adapts and verifies the project, then commits those changes. base_commit is the full commit ID of this prepared code, validated against the repository's object format; do not assume every repository uses a 40-character SHA-1 ID. Required preparation commits are part of the skill's work. Preserve unrelated edits and staged contents; do not silently include them or stash/reset them.

Generate the concrete task after the prepared code is committed, set base_commit to that code commit, then commit the task separately. Keep base_commit unchanged when committing the task: the task file cannot reference its own commit. If no code adaptation was necessary, use the verified existing code commit without creating an empty commit. Start uses the declared prepared commit directly even when HEAD is now the task-file commit; unrelated uncommitted files are not included.

The research freezes this starting commit. First and later launches with `parent_worker_id: null` use it without resetting research history or budget. Resuming does not re-resolve a moving branch. The runtime creates research identity; it is not a task frontmatter field.

### Groups and subsections

Use one title and these groups:

- `## Research task`: optional background directly in this group, followed by required `### Goal` and optional `### Proposal strategy` (included by the preparation skill).
- `## Objectives and observations`: required `### Primary objectives`; optional `### Auxiliary observables`.
- `## Modification scope`: a list of concrete permissions and fixed boundaries, with no required subsections. The task template gives a short authoring prompt; the guide explains how to define the scope for a task class.
- `## Evaluation`: required `### Method` and `### Outputs`; optional `### Inputs and environment` and `### Resources and coordination`. Limits and budgets belong in frontmatter.

Write in English, preserving literal identifiers and commands. The task template guides the preparation AI in composing a concrete document; the guide template helps human authors write reusable domain instructions; there is no template substitution engine. Plain-language instructions explain what to write, including specific values and commands. Resolve them using project facts; no special placeholder notation is required. Keep the canonical headings and fixed output contract, write individual metric bullets, and omit unused optional entries. Do not copy writing instructions into the final task. A delivered task must contain actual values and executable commands. Preparation reviews the prose for unresolved writing instructions; the parser checks structure and explicit declarations, not the completeness of every natural-language decision. Preparation evidence belongs in the delivery response and native Pi conversation.

The parser uses a Markdown syntax tree and YAML parser. Frontmatter limits and explicitly labeled commands/environment declarations follow the rules below; objectives and observations use ordinary list items, not a form of nested fields. Reject duplicate frontmatter keys, unknown frontmatter fields, duplicate canonical sections, conflicting declarations, malformed values, and incomplete required content. Keep one authoritative location per value; do not infer permissions or metric directions from unrelated prose.

## Domain preparation guides and concrete tasks

### Three different responsibilities

The general skill defines how to inspect, adapt, validate, commit, and produce framework-compatible outputs. A domain preparation guide Markdown describes how to do those preparations for a class of tasks. The concrete search task fixes the decisions for one repository and prepared commit.

A guide may explain how to find model construction code or an evaluation entry point across different projects. It does not itself select a user's repository, record its base_commit, contain measured results, or dispatch Workers. Its headings explain how to define the task, such as Define objectives and observations and Establish comparison and acceptance rules. It is not parsed as runtime configuration and need not mention framework tools, roles or storage. It may describe domain-specific evaluation APIs and acceptance rules. Resolve these into the concrete task’s existing Evaluation and Modification scope groups, preserving the task parser’s canonical headings.

### Optional guide input

The user supplies a guide path or Markdown content alongside the target repository and request, for example: “Prepare /work/project using /work/guides/architecture-search.md.” No extra slash command, frontmatter key, or installed specialized skill is required. With no guide, the general skill uses the request and project facts.

Read the selected guide and relevant resources it references. Apply its applicable methods and explicitly stated defaults, while preserving explicit user requirements and framework contracts. Do not treat examples as actual project choices. Resolve important conflicts or unsupported requirements in ordinary conversation; routine adaptations and preparation commits do not require repeated confirmation.

### Instantiate rather than defer decisions

The skill turns discovery guidance into concrete objectives, measurement/observation keys, allowed paths, comparison conditions, scripts, and validation. The final task and committed code contain every requirement needed to run research. An optional guide citation records provenance, but changing or removing the source guide after preparation does not change the research.

Guide authors supply domain choices and methods that cannot be inferred from project code. Routine code discovery, validation, Git operations, output conventions, and task generation belong to the general skill, not a checklist the guide author must fill in. The [guide template](../assets/domain-preparation-guide_template.md) is for authoring this reusable guidance; the [task template](../assets/research_template.md) is for the resulting repository instance.

## Research meaning

### Goal and context

Goal describes the intended improvement and may be qualitative. Background can include known findings, code references, papers, and optional ideas; separate evidence from hypotheses. The task does not impose novelty, objective weighting, a generation schedule, or mandatory proposals unless the user requested them.

Researcher selects a parent Worker and proposal. Worker implements it and may suggest follow-up changes in the final report. Researcher decides whether to adopt, revise, defer, or apply those suggestions elsewhere.

### Primary objectives and auxiliary observables

Write one ordinary bullet per objective or observation. Do not require separate name, type, definition, direction, or unit fields. Mention exactly one output key in backticks in each bullet; output keys must be unambiguous and unique.

At least one primary objective is required. Its sentence must make the optimization direction explicit, such as minimizing a loss or maximizing a score; no Direction field is needed. Explain measurement and aggregation in Evaluation, or in the bullet when useful. The internal comparison model still records min/max and the output mapping. If these cannot be established unambiguously from the task, report what needs clarification instead of guessing. Primary outputs must be finite numbers; zero and negative values are valid.

Auxiliary observables are plain bullets describing what else to record. They may be numerical or descriptive, and do not enter objective ranking or impose eligibility constraints. Do not ask the author to specify data types or units as fields; include units in normal prose only when they matter. The output adapter checks actual values, and the internal schema retains the key auxiliary. Missing auxiliary output may be null. Omit the subsection when none are requested.

For one primary objective, return every tied best result; for multiple objectives, return the full non-dominated set. Goal is not reduced to these numerical summaries. An optional `Hypervolume reference:` list under Primary objectives maps each primary name to a fixed numeric value; without it, HV is unavailable rather than guessed.

### Proposal strategy

Place the meta-level research policy in `### Proposal strategy` under Research task. Describe breadth versus depth, when to investigate sources, what makes an idea ready for an experiment, and how results should guide follow-up proposals. The domain preparation guide refines this with domain methods; this field is prose, not a new scheduler or LLM setting.

The preparation skill includes a concrete policy. With no user preference, exploration adapts to evidence rather than following an invented fixed schedule. Proposals connect a parent/baseline, hypothesis, intended change, rationale and validation plan; observations and sourced findings remain distinct from untested expectations. Do not require novelty or new literature searches for every minor refinement unless requested.

The parser accepts a nonempty strategy subsection and includes its content in the frozen task comparison identity. Existing files may omit this optional section. Researcher reads it from the original task Markdown; changing it through a budget-only update is rejected.

## Project boundaries

### Paths and constraints

Write Modification scope as a list, one permitted area or fixed boundary per item. The parser also accepts ordinary prose, but authored tasks use lists for readability. Use explicit repository-relative paths or globs when needed for exact enforcement; optional Allow/Deny labels are supported, not required template fields. The effective permission boundary must be clear before startup. Absolute patterns and `..` escapes are invalid. Deny wins. Use `**` only when the user authorized the whole repository.

Record any user-defined semantic requirements in the same group without imposing a subsection structure. The templates supply no restrictions. A proposal can narrow these permissions but cannot broaden them.

Check edits and candidate changes relative to seed and parent, including additions, deletions, renames, modes, ignored source, symlinks, and submodules. Explicitly authorize the current Worker's assignment/report/result record location; that permission does not authorize changing ancestor records or unrelated source. Record and output directories must not be consumed as evaluation input or source. An unresolved scope conflict blocks startup.

These checks do not create an OS sandbox or undo arbitrary shell effects. Unsupported required enforcement remains an explicit blocker, not an implied guarantee.

### Worker records

Every new worker_id has its own new `evo-<worker-id>` branch, worktree, and native Pi session. Git creates and checks out that branch in the new worktree; the source checkout stays on its current branch. Keep inherited, committed ancestor record directories unchanged; a child writes its own `evo-<worker-id>/` directory with `assignment.md`, final `report.md` and `result.json`, and execution directories `run-1/`, `run-2/`, etc.

Framework IDs are full 12-character random values with collision checks. Execution numbers are local to a Worker, map durably to evaluation_id, and remain unchanged after recovery. Never overwrite unrelated existing files.

Committed ancestor evidence remains available for ordinary file reads; do not automatically add every historical file to the prompt or interpret old metrics as current outputs. Parent untracked files are not inherited by Git. Logs and models need not be committed; worktree removal requires preserving referenced non-Git evidence at a verified durable location.

## Evaluation

### Prepared evaluation interface

Every preparation establishes a reusable evaluation API, a CLI that calls it, and a successful smoke test, whether or not a domain preparation guide is supplied. Reuse suitable existing interfaces; otherwise separate editable candidate inputs/configuration from fixed scoring rules. Both API and CLI accept an explicit output directory. The domain preparation guide refines domain-specific methods and checks.

Method identifies the API and runnable CLI, required inputs and fixed conditions. The formal command passes `"$EVORESEARCH_OUTPUT_DIR"` to the output-directory argument. An environment fallback is optional; if both are present they must resolve to the same location. Missing or conflicting output destinations fail. The CLI creates the directory and writes metrics.json directly there, preserving evidence and nonzero failures.

Preparation exercises both the API and the real CLI with small inputs in temporary directories, verifies the resulting metrics against evidence, and checks output isolation and relevant failures. Retain a rerunnable smoke check and state its actual outcome. Reading code or testing only a writer does not establish that evaluation runs. Keep the smoke invocation separate from the formal experiment command; this check does not publish a population result.

### Method and implementation review

Method explains how to evaluate this task and keep results comparable. Include the actual project command or procedure, fixed conditions, and how raw samples within one execution produce its metric values. Across formal runs, the final result always uses the fixed arithmetic-mean policy below. For shell entry points, use a block labeled `Full experiment command:`; optional `Working directory:` is worktree-relative and defaults to `.`. Use evaluation_timeout_seconds in frontmatter only if a single-execution deadline is required; do not repeat a Timeout seconds field in the body.

Workers may choose proposal-specific invocations within the stated conditions and record what actually ran. Parsing never executes commands. Label optional implementation checks or smoke commands separately; their outputs do not substitute for the full experiment.

The sequence is implementation → `request_review()` → fix review findings → commit reviewed implementation and assignment → Worker runs the experiment through ordinary shell → final report/result.json and commit → `complete_worker()`.

Review does not require a report: the runtime resolves the caller's Worker, assignment, actual implemented worktree, and Researcher's fixed dispatch context. Failed review returns to implementation; relevant changes after a pass require another review before full execution. Reviewer does not inherit Worker's explanation as its research context.

Generate the report after execution ends. Include actual outcomes, execution IDs, executed code commit, evidence paths, observations, and optional next-step suggestions; distinguish facts from hypotheses. Commit before completion. The final commit may include the current Worker's authorized report and recorded outputs, such as logs and metrics, provided these do not alter reviewed code, configuration, evaluation inputs, or ancestor records; otherwise review and run again. The framework references the committed report at `commit:path`, without a central copy or a default post-experiment review.

An initialization baseline is an explicit measurement of the initial code, not an invented research proposal. The baseline uses the same Worker review, execution and result contracts.

### Outputs and metric mapping

The final output contract is fixed: every full execution writes `evo-<worker-id>/run-<number>/metrics.json` in its Worker worktree. Numbering begins with run-1 and then run-2; allocation is persisted by the runtime, not chosen by Worker. Reconnection to the same execution retains its directory; a new execution gets a new directory. At execution time the runtime supplies its absolute path as `EVORESEARCH_OUTPUT_DIR`, regardless of the command's working directory. A missing binding is an error. Never fall back to a shared latest result or an ancestor directory.

The project command or its preparation-time extraction adapter writes the following common result shape:

```json
{
  "primary": {"val_loss": 1.82},
  "auxiliary": {
    "elapsed_seconds": 95.4,
    "converged": true,
    "behavior": "stable after warmup",
    "warnings": [],
    "per_split": {"validation": 1.82},
    "optional_observation": null
  }
}
```

The example values and keys are illustrative. A generated task mentions the actual stable keys naturally in its objective/observable bullets or Evaluation; no separate type, definition, or unit fields are required. Evaluation explains the source and aggregation when needed. The file has exactly two top-level objects, primary and auxiliary; use an empty auxiliary object when no auxiliary entries are declared. Do not add version or identity metadata. Execution identity and compatibility belong to the runtime's own records.

The general preparation skill combines the user's request, project facts, and any selected domain preparation guide to trace each chosen entry to real measurements or a defined observation procedure. It reuses an existing writer or adds the needed project-local writer/extractor. It may add missing measurement instrumentation within authorized preparation scope. The resulting ordinary shell command produces metrics automatically on every execution. Markdown does not convert itself into measurements, and Worker does not generate numerical results by summarizing its report. Save no second metric-mapping configuration file; the task and project code define the mapping.

Legacy structured files and `METRIC name=value` logs are valid extraction sources, but every adapter must produce the same metrics.json. There is no separate final log-only format. Parse the current execution's complete source, not a UI tail, an ancestor's output, or a previous successful result. Specify how samples inside one execution become its metrics.json values. Across separate run directories, include every successful run of the final implementation and use the arithmetic mean; no task-specific last/best selection replaces that policy.

Primary keys must match the declared objectives and all values must be finite numbers. Zero and negative values are valid. Auxiliary values can be any JSON-compatible observation: numbers, text, booleans, arrays, objects, or null, without author-supplied type declarations. This includes observations produced by the project's defined evaluator, not only performance counters. Each observation needs an established source or observation procedure; unavailable values may be null, never fabricated or replaced with zero. Observational interpretation and suggestions belong in report.md. An auxiliary item without an established source remains an explicit preparation limitation. Structured observations are not automatically flattened into objectives; PF and best-result comparisons use primary only. Large observation payloads should stay in artifacts with an ordinary path reference, not expand metrics.json into a log archive.

Keep logs in the execution directory. Large artifacts or source data may remain at an explicitly required external location and be referenced in the report, but they do not relocate the canonical run directory or metrics.json. Atomically publish metrics.json only after required evaluation and extraction succeed; retain partial evidence on failure. The runtime checks process outcome, code identity, keys, and evidence before accepting a result. File existence alone does not prove success.

A smoke/debug execution cannot become a full experiment result merely because it emits the same JSON shape. During skill preparation, exercise the writer with real, authorized small inputs or recorded raw evidence in a separate temporary check directory; do not allocate fake Worker IDs or publish those checks to the population. Preparation checks do not enter Worker history or population rankings.

### Optional task-specific requirements

Inputs and environment is optional. Record required data versions, dependency setup, activation commands, variable names, and paths only when needed. Label setup shell blocks `Setup commands:`; they run from the child worktree root within authorized scope. Use `Input:` entries with nested `Path:` and optional `Fingerprint:` when exact machine-readable declarations are needed; give each input an unambiguous name. Input paths are absolute or relative to the task file. File fingerprints use `sha256:<64 hex digits>`; directory fingerprints use `sha256-tree:<64 hex digits>`. Omit unknown fingerprints rather than inventing them. Research startup captures the actual input hashes; full experiments verify them before execution and before accepting results. Repository inputs follow each Worker worktree; external paths stay fixed. Use `Pass environment:` with variable-name list items to request forwarding; never include secret values.

### Limits and pause semantics

max_workers, max_proposals, and max_walltime are all optional. Omission or null disables that individual limit. A new proposal is blocked when **any configured limit** is reached (OR), not only when all limits are reached. No value is inferred from framework config or LLM concurrency.

max_workers counts accepted nonterminal Workers, including preparation, review, execution, and result recording. It is a temporary capacity limit: when a Worker finishes, capacity is available again. It does not impose a total Worker budget or permanently pause the research.

max_proposals counts each accepted new Worker once, including later failures or cancellation; repair, infrastructure retry, baseline evaluation, and reconnect do not consume another proposal. max_walltime runs from the first research start, including pauses and downtime. Reaching either total budget pauses acceptance of new proposals and sends Researcher a message to stop submitting them. The runtime also closes admission immediately, so an unread notification cannot allow extra launches.

Already accepted Workers, including ones waiting to start, continue the current proposal and report results. This preserves the final accepted proposal and avoids cancelling work because another limit was reached. Manual pause has the same stop-new-work semantics. Neither pause nor budget exhaustion kills experiment processes. Reviewer has no proposal submission responsibility.

Resume preserves used budgets and elapsed time and must recheck all configured total limits. An exhausted budget must be explicitly increased or removed before new proposals can resume. The framework has no research-wide stop command in this version.

Task limits have one authoritative location: frontmatter. Do not repeat them as body labels or place them in workers/review/evaluation/budget framework config groups. Do not invent score thresholds, no-improvement windows, or convergence stopping rules. A missing single-execution timeout means no such timeout; it is not an implicit one-hour default. Resource inventory and coordination instructions belong in task prose, not frontmatter. Credentials, plugin internals, and dashboard ports remain outside the task.

## Startup and validation

### Frozen representation

The parser builds a normalized task in memory. The extension's on-disk global SQLite `research_started` record saves it with effective global/project configuration. Keep one immutable task-text copy in the research; do not add a separate resolved-task file or hand-maintained configuration.

The parsed task contains repo, base_commit, limits, primary, auxiliary, scope and evaluation. The original Markdown retains background, resource instructions and other prose for Agent context. Research identity is generated by the framework; model/context/API scheduling settings remain separate.

Keep the original task hash and the comparison hash for fixed research conditions. Candidate code changes do not themselves change the comparison contract. Editing the source task later does not change active Workers: material Goal, permission, objective, or comparison changes require a new research; budget controls are explicitly recorded.

### Evidence and incomplete drafts

Preparation validation lives in the delivery response and Pi conversation. State actual commands, outcomes, evidence paths, and unperformed checks. A smoke check is not a full baseline; a task need not run an expensive baseline to be complete. Delivery identifies the preparation branch, committed runnable code, and separate task commit. Required preparation and commits must actually finish before the skill claims a working project.

Startup rejects invalid required declarations, TODOs and invalid repository/commit references. The preparation AI must also resolve domain decisions and remove writing instructions; parser success alone does not establish experimental readiness. Preparation itself does not authorize starting a research.

Run the available task validator on the instantiated file. Do not report success for an unavailable validator.

## Worker final result

The framework archives each launch_worker Markdown argument as evo-<worker-id>/assignment.md. Worker reviews the implemented worktree before committing; after passing review, commits the implementation and assignment before formal execution. A failed run retains its number and evidence; repair and retry remain inside the same Worker when the proposal is unchanged.

After experimentation the Worker creates evo-<worker-id>/result.json with exactly primary, auxiliary, and selected_runs. selected_runs is the ascending list of every successful formal run after the final implementation change; failed, interrupted, unresolved and older-code measurements are excluded. Changing and reverting implementation does not revive old measurements. Report-only commits do not change implementation identity.

All primary values, and auxiliary observations that are numeric in every contributing run, use the arithmetic mean. A single run supplies its own value. Other observations can be summarized without inventing numeric means. Task-specific measurement conditions and required repetitions are fixed in Evaluation; there is no per-Worker max/last/mean choice.

The Worker commits report.md and result.json, then calls complete_worker() with no arguments. Validation rereads original metrics, checks source status/code/selection and recomputes means. Invalid files return an error to the Worker; they do not complete it. Only accepted final results enter PF and top-k.
