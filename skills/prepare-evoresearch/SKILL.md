---
name: prepare-evoresearch
description: Prepare an existing project for pi-evoresearch from the user's request and an optional EvoResearch domain directory with a PREPARE.md entry. Build and verify the evaluation interface, write research.md and research_spec.json, measure the baseline, and commit the prepared project on a dedicated branch.
---

# Prepare a project for research

Make an existing project ready for pi-evoresearch: research Agents will later modify candidate code in isolated worktrees and compare measurements against the baseline prepared here. Deliver, on one committed branch, a working project with a stable evaluation interface, a concrete `research.md` with its `research_spec.json`, and measured baseline results. Preparation ends at that handoff; starting research is a separate request.

## Inputs

- **User request:** target repository, intended improvement, explicit requirements and limits.
- **EvoResearch domain (optional):** a reusable directory for a class of research tasks with `PREPARE.md` as its entry. It covers preparation, search strategy and evaluation and may link to other documents, scripts or templates; names and layout are otherwise unrestricted. Read the entry first, resolve links relative to their containing document, and inspect supporting files as needed. Translate the domain guidance into decisions for this project; do not adopt its illustrative examples as project choices. Without a domain, work from the request and project facts alone.

Use project facts and explicit requirements. Do not invent objectives, permissions, budgets, hardware or metric values. Raise consequential gaps in ordinary conversation while continuing the rest of the work.

## Workflow

### 1. Understand the task

Read the request, the domain entry and the repository. Decide the goal, the primary objectives with their optimization directions, useful auxiliary observations, which candidate code may change, what must stay fixed for fair comparison, and how proposals should be developed (breadth versus depth, required investigation, what a proposal must contain).

### 2. Create the baseline branch

Create the branch `evo-baseline-<commit>` from the original HEAD, where `<commit>` is that commit's abbreviated ID: its first seven lowercase hexadecimal characters, for example `evo-baseline-3f9c2ab` for `3f9c2ab8…`. The branch and its root-level evidence directory share this name. Do not overwrite an existing branch or unrelated edits; reuse an existing prepared baseline only after checking its code, evaluation conditions, inputs and measurements.

### 3. Establish the evaluation interface

Reuse what exists; otherwise make the smallest refactor that provides:

- a stable API separating candidate implementation/configuration from fixed scoring, taking an explicit output directory and importable without side effects;
- a shell CLI over that API with an output-directory argument (`--output-dir` or the project's equivalent) that works from a fresh checkout. Every artifact of a run—`metrics.json`, logs, effective configuration, raw samples, checkpoints—goes inside the given directory, created if missing and accepted if it already exists (the runtime pre-creates Worker run directories); nothing is written to fixed paths elsewhere. The caller chooses the directory: preparation passes `--output-dir evo-baseline-<commit>/run-1`, `run-2`, ...; each Worker later passes its own `evo-<worker-id>/run-<n>`;
- `metrics.json` written into that directory on every successful formal run, with exactly `primary` and `auxiliary`. Primary values are finite numbers; auxiliary values take the types of the actual measurements. A failure keeps diagnostics and exits nonzero instead of publishing stale or partial metrics.

Apply the domain's refinements to these interfaces. Inspect supplied helpers before using them; reuse or adapt the relevant code in the project's language and tooling and document its dependencies. Bring supporting code and instructions needed during research into the project so they are committed with the baseline; preparation-only references can stay in the domain directory, and Worker commands must not depend on its local path.

Create or update `.gitignore` for the project's language and its own artifacts (caches, build output, checkpoints, logs, virtual environments, run outputs). The runtime treats ignored files as generated content rather than candidate code, so ignore everything the evaluation produces and nothing a Worker is expected to edit.

Verify how a fresh worktree obtains dependencies and fixed inputs: Git does not copy ignored datasets or virtual environments. Use accessible external input paths or document setup that makes them available in each worktree.

### 4. Write the task files

Write `research.md` at the repository root (or `<task-name>_research.md` when another task exists), using the [research template](assets/research_template.md) as a writing guide, not a form; the [task file contract](references/research-format.md) lists what the parser rejects in both files. Set the absolute `repo` and prepared `base_branch`, and limits only when specified. Explain the goal, proposal strategy, objectives and observations, modification scope, evaluation API and CLI, fixed conditions and repetitions, output files and the verification command.

Write `research_spec.json` beside it from the [spec example](assets/research_spec_template.json): a `directions` map giving `min` or `max` for every primary objective and every numeric observation, a `metrics_schema` for each run's `metrics.json` and a `result_schema` for `result.json`, the schemas declaring every primary and auxiliary key with its type and description. Replace every illustrative value with project facts. The spec holds nothing else: modification scope, fixed conditions, setup, inputs and resource rules live in the Markdown, where the Reviewer and Researcher apply them. Distinguish editable adapters from fixed measurement helpers brought in from the domain. Keep essential domain rules in the task and link committed supporting documents for details.

Review the Markdown and JSON together: keys, types and directions must agree, and the prose must describe the same measurements. The runtime reads definitions only from the JSON; Markdown prose has no machine-read keywords.

### 5. Verify end to end

Exercise the whole path a Worker will follow, on small real inputs into temporary output directories: the setup the task describes from a fresh checkout, the API and CLI with the declared command and conditions, and the integrated helpers. Confirm that `metrics.json` validates against `research_spec.json` and matches the underlying evidence, that separate runs stay isolated, that a representative change inside the modification scope works through the same interface without touching anything declared fixed, and that a malformed or failed run exits nonzero without leaving stale metrics. Fix code, task files or spec and rerun until they agree. Keep a small rerunnable verification command and record it in the task as the Workers' low-cost check. These runs are not the baseline.

### 6. Measure the baseline

Run the task's full-evaluation command through ordinary shell commands under the data, hardware conditions and repetition policy Workers will use, one run per output directory `evo-baseline-<commit>/run-1`, `run-2`, .... Run numbers only increase: when a run fails or you change the code or conditions, fix the cause and run again as the next number; never reuse or overwrite a run directory. Earlier runs stay as history and are explained in the report.

For the final code, decide whether one run or several repetitions are needed (the same policy Workers must follow, so write it in `research.md`) and run them. Confirm each command succeeded and inspect the actual outputs. Missing results leave preparation unfinished.

### 7. Summarize and commit

Write `evo-baseline-<commit>/result.json` from the actual `metrics.json` files of the final code's successful runs, using a script for arithmetic: one run copies its `primary` and `auxiliary` and lists `selected_runs: [n]`; several runs take the arithmetic mean of each primary and of each auxiliary that is numeric in every run, summarize other observations truthfully, and list all of them ascending. Earlier or failed runs are not included. Write `report.md` with commands, code version, actual evaluation conditions, selected and earlier runs, measurements and evidence paths. An exceeded performance target is still a valid baseline when execution and measurement succeeded.

Commit the prepared code, both task files and every file in the baseline directory together; keep large artifacts elsewhere and reference them. Run `/evoresearch check <task.md>` (or `evoresearch check <task.md>`) and fix reported errors. It checks files and arithmetic, not exit codes or whether every successful run was selected; those remain your responsibility.

### 8. Deliver

Report the branch and final commit, task and spec paths, baseline results and report path, evaluation API/CLI, verification command and outcome, effective limits, the domain used, and anything unverified or blocked. Do not push, merge or start research unless asked.
