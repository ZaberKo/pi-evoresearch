---
name: prepare-evoresearch
description: Prepare an existing project for pi-evoresearch from the user's request and an optional EvoResearch domain directory with a PREPARE.md entry. Build and verify the evaluation interface, write research.md and research_spec.json, measure the baseline, and commit the prepared project on a dedicated branch.
---

# Prepare a project for research

Make an existing project ready for pi-evoresearch. After preparation, a Researcher Agent proposes changes; each Worker Agent implements one proposal in its own Git worktree of the prepared branch, runs the evaluation command as a formal experiment and records the result; a Reviewer Agent checks implementations. They see only what this preparation commits: the task files, the code and the baseline. Deliver, on one committed branch, a working project with a stable evaluation interface, a concrete `research.md` with its `research_spec.json`, and measured baseline results. Preparation ends at that handoff; starting research is a separate request.

## Inputs

- **User request:** target repository, intended improvement, explicit requirements and limits.
- **EvoResearch domain (optional):** a reusable directory for a class of research tasks with `PREPARE.md` as its entry. It covers preparation, search strategy and evaluation and may link to other documents, scripts or templates; names and layout are otherwise unrestricted. Read the entry first, resolve links relative to their containing document, and inspect supporting files as needed. Translate the domain guidance into decisions for this project; do not adopt its illustrative examples as project choices. Without a domain, work from the request and project facts alone.

Use project facts and explicit requirements. Do not invent objectives, permissions, budgets, hardware or metric values. Raise consequential gaps in ordinary conversation while continuing the rest of the work.

## Workflow

### 1. Understand the task

Read the request, the domain entry and the repository. Establish the goal, primary objectives and directions, useful auxiliary observations, explicit research boundaries, evaluation conditions for fair comparison, and proposal-development requirements. Do not turn this into a file-by-file permission list or decide candidate implementations in advance.

### 2. Create the baseline branch

Create the branch `evo-baseline-<commit>` from the original HEAD, where `<commit>` is that commit's abbreviated ID: its first seven lowercase hexadecimal characters, for example `evo-baseline-3f9c2ab` for `3f9c2ab8…`. The branch and its root-level baseline directory share this name.

If any `evo-baseline-*` or `evo-<worker-id>` branches exist, or the repository has a `.evoresearch/` directory, previous research remains need cleaning:

- List the baseline branches, up to a few worker branches with a total count, and whether `.evoresearch/` is present.
- Ask whether to delete all of them.
- On confirmation, clean in this order:
  1. Remove worktrees first (`git worktree remove`), then delete the branches (`git branch -d`).
  2. Prune unreachable objects and LFS cache (`git reflog expire --expire=now --all && git gc --prune=now`, `git lfs prune`). Without this, previous research artifacts remain reachable in the object store and LFS cache, and Agents may reference stale evidence.
  3. Delete `.evoresearch/`.

If the user declines, stop and do not proceed with preparation.

### 3. Establish the evaluation interface

#### API and output contract

Reuse what exists; otherwise make the smallest refactor that provides:

- a stable API separating candidate implementation/configuration from fixed scoring, taking an explicit output directory and importable without side effects;
- a shell CLI over that API with an output-directory argument (`--output-dir` or the project's equivalent) that works from a fresh checkout. The command completes all measurement and post-processing before exiting. Every artifact of a run—`metrics.json`, logs, effective configuration, raw samples, checkpoints—goes inside the given directory, created if missing and accepted if it already exists (the runtime pre-creates Worker run directories); nothing is written to fixed paths elsewhere. The caller chooses the directory: preparation passes `--output-dir evo-baseline-<commit>/run-1`, `run-2`, ...; each Worker later passes its own `evo-<worker-id>/run-<n>/`;
- `metrics.json` written into that directory on every successful formal run, with exactly `primary` and `auxiliary`. Primary values and declared numeric auxiliary observations are required finite numbers; other observations retain their original objects, arrays, strings or booleans, with null where the contract permits it. The runtime does not average numbers nested inside them. A failure keeps diagnostics and exits nonzero instead of publishing stale or partial metrics.

Design this output contract together with the schemas in step 4: agree on each field's meaning, type and empty or absent representation, then implement the evaluator to write it consistently for baseline and Worker runs. In `research.md`, distinguish the task's fixed comparison conditions from adjustable runtime options. Have the evaluator record the effective configuration and input identifiers with its outputs so later inspection can establish what was measured.

A Worker repeats complete evaluations as separate formal runs (`run-1`, `run-2`, ...) executed serially. For the same approved implementation, the framework aggregates eligible successful runs using arithmetic means for primary and declared numeric auxiliary values, and lists in run order for other auxiliary observations, with null for missing values. Nested numbers are not averaged. Use this fixed aggregation when it matches the task's intended comparison.

#### Multiple seeds and internal aggregation

When measurements across seeds, folds or samples need custom aggregation, implement it inside the evaluator. Choose the calculation for the metric's meaning, such as weighting, a median, pooled samples or a transformation before averaging. For example, averaging linear quantities before converting to dB differs from averaging dB values. Save the combined measurement in the formal run's top-level `metrics.json`.

For seed repetitions, expose the count as an evaluator option. Unless the task requires a specific count, leave that choice to the Worker based on the experiment's needs and available resources. Record the actual seeds and count with the measurements. Internal repetitions may run serially when resources are limited; custom aggregation does not require parallel execution.

Use the evaluator's internal jobs when repetitions should run in parallel: a single Worker cannot execute multiple formal runs concurrently. Set concurrency according to resources and measurement conditions, and wait for all jobs and aggregation before the evaluator exits. The framework's experiment limit counts formal runs, not these internal jobs.

Document any required repetition count, the aggregation rule and treatment of failed measurements in `research.md`, keeping baseline and Worker measurements comparable. If a complete evaluation with internal repetitions is itself repeated, its top-level results still follow the framework's fixed mean/list aggregation; confirm that this gives the intended comparison.

Keep each internal repetition's inputs, effective seed/configuration and original measurements under the allocated run directory, for example `run-1/seed-1/metrics.json` and `run-1/seed-2/metrics.json`, with raw samples or logs where needed to verify the calculation. These inner files may use a task-specific format; only the top-level `metrics.json` follows `metrics_schema`. Make it possible for the Researcher and Reviewer to trace each reported value to those records. Handle failed repetitions according to the declared evaluation rule, retaining diagnostics rather than silently dropping them.

#### Progress and execution logs

Workers run formal experiments through `background_bash`; the runtime captures stdout/stderr as `execution.log` in the run directory, while tool results and completion notifications provide status and log paths. Workers may inspect the log while the command runs and stop an unproductive experiment. Print unbuffered milestones (stage transitions, periodic progress with key numbers, final metrics); per-step detail belongs in the evaluator's own files inside the output directory, such as a training-curve CSV. The evaluator must still fail fast on non-finite values, divergence or missing inputs.

#### Project layout

The prepared branch ends up shaped like this (names other than the task files and `evo-*` directories are the project's own; the split between candidate code and fixed evaluation is what matters):

```text
<repo>/                          branch evo-baseline-3f9c2ab
├── research.md                  task (frontmatter: repo, base_branch, limits)
├── research_spec.json           directions, metrics_schema, result_schema
├── .pi/evoresearch/config.jsonc  project config; role overrides stay commented
├── src/…                        candidate code Workers may change (Modification scope)
├── eval/
│   ├── evaluate.py              fixed scoring API: evaluate(config, output_dir)
│   └── cli.py                   python -m eval.cli --output-dir <dir>
├── evo-baseline-3f9c2ab/        baseline records, all committed
│   ├── result.json              aggregate of the selected runs
│   ├── run-1/                   metrics.json, logs, effective config, artifacts
│   └── run-2/
├── .gitattributes               Git LFS patterns for large artifacts (checkpoints, samples)
└── .gitignore                   caches, build output, environments, datasets, /.evoresearch/
```

Each Worker later gets the same layout in its own worktree, adding `evo-<worker-id>/` with `assignment.md`, `run-<n>/`, `result.json` and `report.md`.

Apply the domain's refinements to these interfaces. Copy scripts the domain marks for the project into it as files, run their self-checks there, and list those it declares fixed in the fixed part of the modification scope. Everything Workers need during research must be committed in the project; Worker commands must not reference the domain directory.

#### Git ignore rules and artifact storage

Create or update `.gitignore` and Git LFS for this project:

- Plan for disposable files created by the evaluator and its dependencies: caches, compilation output, temporary or lock files, scratch logs, virtual environments, and downloaded datasets. Put them in appropriate cache/temp locations or cover their intended paths with precise `.gitignore` rules. Measurement logs and other run artifacts belong in the supplied run directory, not behind ignore rules.
- During setup and evaluator checks, inspect `git status --short` for unexpected files outside the run directory. Account for files that appear only on first use, repeated runs or failure paths, and commit the needed ignore rules before handing off the prepared branch.
- Ignore `/.evoresearch/` at the repository root. It is runtime state.
- Leave out any path a Worker is expected to edit. The runtime treats ignored files as outside the candidate code.
- Leave `evo-*/` unignored. During preparation, commit every file a baseline run writes into `evo-baseline-<commit>/run-<n>/`. During research, the runtime commits each finished Worker run’s `evo-<worker-id>/run-<n>/` outputs automatically when worktree checks pass, including failed experiments.
- Store large artifacts such as checkpoints, generated samples, or traces through Git LFS. Install it (`git lfs install`), declare patterns with `git lfs track` in `.gitattributes`, and commit that file with the baseline. `/evoresearch check` verifies that Git and Git LFS are installed, the LFS clean filter is configured, committed files pass native Git LFS pointer validation (including effective attribute macros and overrides), and the committed `.gitignore` ignores `/.evoresearch/`.

Verify how a fresh worktree obtains dependencies and fixed inputs: Git does not copy ignored datasets or virtual environments. Use accessible external input paths or document setup that makes them available in each worktree.

### 4. Write the task files

Write `research.md` at the repository root, following the structure of the [research template](assets/research_template.md) and replacing each section's guidance with content for this task; omit sections the template marks optional when they do not apply. Keep every YAML field and fill in the absolute `repo`, prepared `base_branch` and a short `title`. Keep the template's limit values unless the user specifies others.

The task file states the problem and its rules; the research is the Researcher's. Write what the Agents cannot obtain by reading the repository or their role instructions: the goal and its acceptance limits, explicit user or domain boundaries, how to run, verify and interpret an evaluation, where inputs and run outputs are stored, the hardware and what concurrent Workers must coordinate. Describe boundaries in terms of allowed research and required behavior; name specific files only when an explicit requirement makes them relevant. Let the Researcher develop proposals and the Reviewer judge their implementations against these rules and the evaluation conditions. Leave analysis, candidate ideas and conclusions to the Researcher: where your own investigation produced a finding, name the file that supports it rather than the finding. The Agents already know run numbering, artifact placement and record directories from their role instructions, and they can read the fixed code, so describe the evaluator's contract, not its internals. A section that runs past a few paragraphs is usually doing the Agents' work.

Distinguish editable adapters from fixed measurement helpers brought in from the domain. Keep essential domain rules in the task and link committed supporting documents for details. The runtime reads only explicit YAML frontmatter fields (unknown fields are errors). The optional YAML title is used for display, falling back to the task filename; no Markdown heading or Goal section is extracted. Dashboard renders the complete research document. Markdown rules are interpreted by the Agents, not extracted into runtime policy.

Write `research_spec.json` beside it, following the [spec example](assets/research_spec_example.json) and replacing every illustrative key, type, description and direction with project facts. It holds only `directions`, `metrics_schema` and `result_schema`; scope, conditions, setup and resources belong in the Markdown. Both schemas declare the same primary and auxiliary keys. Declare `directions` for every primary and numeric auxiliary key, and no others. Schemas use a restricted JSON Schema vocabulary; `$ref`, `format`, `default` and unknown keywords are rejected. Values are validated exactly, without coercion.

Declare scalar numeric measurements as `number` or `integer`, required and non-null in every run. In `result_schema`, primary and numeric auxiliary values are arithmetic means (`number`). Other auxiliary observations are arrays of original values in `selected_runs` order, even for one run. Original arrays remain nested arrays, and dictionaries retain their contents. Require every declared auxiliary field in the result schema; an omitted optional observation occupies a `null` slot. Original run files distinguish omitted fields from measured nulls. Keep acceptance targets in the task Markdown; schema bounds should describe valid measurements, so a valid result that misses a target remains recordable.

The [spec example](assets/research_spec_example.json) illustrates the corresponding field schemas:

- `latency_ms`: a required number in each run becomes the arithmetic mean in the result, also a number.
- `weakest_class`: a required string in each run becomes an array of strings in the result.
- `per_class_accuracy`: a dictionary in each run becomes an array of dictionaries; the numbers inside each dictionary remain that run's measurements.
- `evaluation_note`: an optional string that may also be `null`; the result is a list of strings and `null`, with omitted observations occupying `null` slots too.
- `sampling_warnings`: a required object with condition-dependent contents, such as `{"repeated_samples":{"count":2,"sample_ids":[4,9]}}` or `{"fallback_sampler":{"reason":"preferred kernel unavailable"}}`. The evaluator writes `{}` when there are no warnings; the result preserves these objects as a list.

Design the evaluator's output and both schemas together. Choose fixed object fields, dynamic keys with typed values, or arbitrary object contents to suit the observation. For a dynamic object produced on every run, have the evaluator emit `{}` when there are no entries, require the field, and allow its contents to vary (`{"type":"object","additionalProperties":true}` for arbitrary contents). Use optional or nullable observations when absence has a separate meaning. Reuse the observation schema for result list items, adding `null` when the observation is optional. Interpretation and prose summaries belong in the handoff explanation, alongside the measured result.

Review the Markdown and JSON together: keys, types and directions must agree, and the prose must describe the same measurements.

Create `.pi/evoresearch/` if it does not exist and copy [config.jsonc](assets/config.jsonc) to `.pi/evoresearch/config.jsonc` so the user can adjust framework settings. Leave `roles` commented unless the user named a model, a thinking level, or a context budget; uncomment only those fields and replace each placeholder model id. If `.pi/evoresearch/config.json` or `.pi/evoresearch/config.jsonc` already exists, keep that file. The runtime reads one of the two names and rejects keeping both.

### 5. Verify end to end

Exercise the whole path a Worker will follow, on small real inputs into temporary output directories: the setup the task describes from a fresh checkout, the API and CLI with the declared command and conditions, and the integrated helpers. Confirm that `metrics.json` validates against `research_spec.json` and matches the underlying evidence, that separate runs stay isolated, that a representative change inside the modification scope works through the same interface without touching anything declared fixed, that a malformed or failed run exits nonzero without leaving stale metrics, and that one run's console output is a readable list of milestones rather than a stream (read it as the Worker will). Fix code, task files or spec and rerun until they agree. Keep a small rerunnable verification command and record it in the task as the Workers' low-cost check. These runs are not the baseline.

Where the evaluator aggregates internal repetitions, verify its top-level metrics against their saved measurements, including its weighting and failure rules.

Also verify the contract's applicable edge cases: empty and differently shaped objects, and absent or null optional observations. Check that both single-run and multi-run aggregates follow step 7 and validate against `result_schema`; list items retain the original observation's permitted structure. Keep synthetic contract checks separate from measured baseline evidence.

### 6. Measure the baseline

Choose enough baseline repetitions to support the comparison and explain that choice in the baseline handoff. Record any user or domain repetition requirements in `research.md`; otherwise Workers decide whether one run or several are needed for their assignments. Commit the prepared implementation, evaluation code, configuration and task files before full measurement, so each run has an identifiable source commit. Run the task's full-evaluation command through ordinary shell commands under the data and hardware conditions Workers will use, one run per output directory `evo-baseline-<commit>/run-1`, `run-2`, .... Record the measured commit alongside each run's outputs. You can keep HEAD unchanged between repetitions of the same implementation and commit their output files together.

Run numbers only increase. After a transient failure, retry unchanged code as the next run. When a fix changes the code or evaluation conditions, commit the change before measuring again. Earlier runs stay as history in their original directories.

Measure the final implementation with the chosen repetitions and any task requirements. Confirm each selected run's command succeeded and inspect the actual outputs. Missing results leave preparation unfinished.

### 7. Summarize and commit

Generate `evo-baseline-<commit>/result.json` with a script reading the actual run files. Include every successful run of the implementation delivered at HEAD, with `selected_runs` in ascending order. Commits that only save run output files do not split these measurements; code changes require new measurements. Preserve the measured commits and all run records. If the delivered implementation has no successful run, preparation remains unfinished.

The framework's cross-run aggregation is a fixed arithmetic summary of complete evaluations, not a replacement for the evaluator's task-specific calculation. Put any required weighting, nonlinear transformation or seed aggregation inside each evaluation; do not rely on cross-run averaging to reconstruct it. Workers may still repeat complete evaluations under the same approved implementation.

Compute each primary's arithmetic mean across the selected runs. Average each declared numeric auxiliary field too. Store other auxiliary observations as lists of original values in the same order, with `null` for missing fields. Include every declared auxiliary field. For example, two `weakest_class` measurements become `["cat", "dog"]`; two `per_class_accuracy` dictionaries become `[{"cat": 0.8}, {"cat": 0.9}]`, preserving each dictionary's numbers. One selected run still produces a one-element list for these fields. These representations match the field schemas described in step 4 and the spec example. Validate the generated result against `result_schema`.

An exceeded performance target is still a valid baseline when execution and measurement succeeded.

Commit every file in the baseline directory, large artifacts included through LFS, with a message identifying the measured implementation and recorded runs. Confirm the branch also contains the prepared code, both task files, `.pi/evoresearch/config.jsonc` when this preparation created it, `.gitignore` and `.gitattributes`. Keep the measured implementation unchanged while committing run output files; further code changes need fresh measurements. Agents later read this history as the starting point of the research, so give intermediate commits equally descriptive messages.

### 8. Deliver

Report the branch and final commit, task and spec paths, baseline results and directory, earlier runs left out of the baseline and why, evaluation API/CLI, verification command and outcome, effective limits, the domain used, and anything unverified or blocked. Do not push, merge or start research unless asked.
