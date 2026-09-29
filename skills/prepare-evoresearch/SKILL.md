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

Create the branch `evo-baseline-<commit>` from the original HEAD, where `<commit>` is that commit's abbreviated ID: its first seven lowercase hexadecimal characters, for example `evo-baseline-3f9c2ab` for `3f9c2ab8…`. The branch and its root-level evidence directory share this name.

If any `evo-baseline-*` or `evo-<worker-id>` branches exist, or the repository has a `.evoresearch/` directory, previous research remains need cleaning:

- List the baseline branches, up to a few worker branches with a total count, and whether `.evoresearch/` is present.
- Ask whether to delete all of them.
- On confirmation, clean in this order:
  1. Remove worktrees first (`git worktree remove`), then delete the branches (`git branch -d`).
  2. Prune unreachable objects and LFS cache (`git reflog expire --expire=now --all && git gc --prune=now`, `git lfs prune`). Without this, previous research artifacts remain reachable in the object store and LFS cache, and Agents may reference stale evidence.
  3. Delete `.evoresearch/`.

If the user declines, stop and do not proceed with preparation.

### 3. Establish the evaluation interface

Reuse what exists; otherwise make the smallest refactor that provides:

- a stable API separating candidate implementation/configuration from fixed scoring, taking an explicit output directory and importable without side effects;
- a shell CLI over that API with an output-directory argument (`--output-dir` or the project's equivalent) that works from a fresh checkout. Every artifact of a run—`metrics.json`, logs, effective configuration, raw samples, checkpoints—goes inside the given directory, created if missing and accepted if it already exists (the runtime pre-creates Worker run directories); nothing is written to fixed paths elsewhere. The caller chooses the directory: preparation passes `--output-dir evo-baseline-<commit>/run-1`, `run-2`, ...; each Worker later passes its own `evo-<worker-id>/run-<n>/`;
- `metrics.json` written into that directory on every successful formal run, with exactly `primary` and `auxiliary`. Primary values are finite numbers; auxiliary values take the types of the actual measurements. A failure keeps diagnostics and exits nonzero instead of publishing stale or partial metrics.

Workers run formal experiments through `background_bash`; the runtime captures stdout/stderr as `execution.log` in the run directory, while tool results and completion notifications provide status and log paths. Workers may inspect the log while the command runs and stop an unproductive experiment. Print unbuffered milestones (stage transitions, periodic progress with key numbers, final metrics); per-step detail belongs in the evaluator's own files inside the output directory, such as a training-curve CSV. The evaluator must still fail fast on non-finite values, divergence or missing inputs.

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

Create or update `.gitignore` and Git LFS for this project:

- Ignore generated content for the project's language: caches, build output, virtual environments, and downloaded datasets.
- Ignore `/.evoresearch/` at the repository root. It is runtime state.
- Leave out any path a Worker is expected to edit. The runtime treats ignored files as outside the candidate code.
- Leave `evo-*/` unignored. Everything a run writes into `evo-baseline-<commit>/run-<n>/`, and later `evo-<worker-id>/run-<n>/`, is evidence and is committed with the run.
- Store large artifacts such as checkpoints, generated samples, or traces through Git LFS. Install it (`git lfs install`), declare patterns with `git lfs track` in `.gitattributes`, and commit that file with the baseline. `/evoresearch check` verifies that Git and Git LFS are installed, the LFS clean filter is configured, committed files pass native Git LFS pointer validation (including effective attribute macros and overrides), and the committed `.gitignore` ignores `/.evoresearch/`.

Verify how a fresh worktree obtains dependencies and fixed inputs: Git does not copy ignored datasets or virtual environments. Use accessible external input paths or document setup that makes them available in each worktree.

### 4. Write the task files

Write `research.md` at the repository root, following the structure of the [research template](assets/research_template.md) and replacing each section's guidance with content for this task; omit sections the template marks optional when they do not apply. Keep every YAML field and fill in the absolute `repo`, prepared `base_branch` and a short `title`. Keep the template's limit values unless the user specifies others.

The task file states the problem and its rules; the research is the Researcher's. Write what the Agents cannot obtain by reading the repository or their role instructions: the goal and its acceptance limits, explicit user or domain boundaries, how to run, verify and interpret an evaluation, where inputs and evidence live, the hardware and what concurrent Workers must coordinate. Describe boundaries in terms of allowed research and required behavior; name specific files only when an explicit requirement makes them relevant. Let the Researcher develop proposals and the Reviewer judge their implementations against these rules and the evaluation conditions. Leave analysis, candidate ideas and conclusions to the Researcher: where your own investigation produced a finding, name the evidence file that shows it rather than the finding. The Agents already know run numbering, artifact placement and record directories from their role instructions, and they can read the fixed code, so describe the evaluator's contract, not its internals. A section that runs past a few paragraphs is usually doing the Agents' work.

Distinguish editable adapters from fixed measurement helpers brought in from the domain. Keep essential domain rules in the task and link committed supporting documents for details. The runtime reads only explicit YAML frontmatter fields (unknown fields are errors). The optional YAML title is used for display, falling back to the task filename; no Markdown heading or Goal section is extracted. Dashboard renders the complete research document. Markdown rules are interpreted by the Agents, not extracted into runtime policy.

Write `research_spec.json` beside it, following the [spec example](assets/research_spec_example.json) and replacing every illustrative key, type, description and direction with project facts. It holds only `directions`, `metrics_schema` and `result_schema`; scope, conditions, setup and resources belong in the Markdown. The parser rejects primary or auxiliary keys that differ between the two schemas, a `directions` entry missing for a primary or numeric auxiliary key (or present for anything else), and JSON Schema keywords beyond the plain ones the example uses (`$ref`, `format`, `default` and similar); values are validated exactly, without coercion.

Review the Markdown and JSON together: keys, types and directions must agree, and the prose must describe the same measurements.

Create `.pi/evoresearch/` if it does not exist and copy [config.jsonc](assets/config.jsonc) to `.pi/evoresearch/config.jsonc` so the user can adjust framework settings. Leave `roles` commented unless the user named a model, a thinking level, or a context budget; uncomment only those fields and replace each placeholder model id. If `.pi/evoresearch/config.json` or `.pi/evoresearch/config.jsonc` already exists, keep that file. The runtime reads one of the two names and rejects keeping both.

### 5. Verify end to end

Exercise the whole path a Worker will follow, on small real inputs into temporary output directories: the setup the task describes from a fresh checkout, the API and CLI with the declared command and conditions, and the integrated helpers. Confirm that `metrics.json` validates against `research_spec.json` and matches the underlying evidence, that separate runs stay isolated, that a representative change inside the modification scope works through the same interface without touching anything declared fixed, that a malformed or failed run exits nonzero without leaving stale metrics, and that one run's console output is a readable list of milestones rather than a stream (read it as the Worker will). Fix code, task files or spec and rerun until they agree. Keep a small rerunnable verification command and record it in the task as the Workers' low-cost check. These runs are not the baseline.

### 6. Measure the baseline

Run the task's full-evaluation command through ordinary shell commands under the data, hardware conditions and repetition policy Workers will use, one run per output directory `evo-baseline-<commit>/run-1`, `run-2`, .... Run numbers only increase: when a run fails or you change the code or conditions, fix the cause and run again as the next number; never reuse or overwrite a run directory. Earlier runs stay as history.

For the final code, decide whether one run or several repetitions are needed (the same policy Workers must follow, so write it in `research.md`) and run them. Confirm each command succeeded and inspect the actual outputs. Missing results leave preparation unfinished.

### 7. Summarize and commit

Write `evo-baseline-<commit>/result.json` from the actual `metrics.json` files of the final code's successful runs, using a script for arithmetic: one run copies its `primary` and `auxiliary` and lists `selected_runs: [n]`; several runs take the arithmetic mean of each primary and of each auxiliary that is numeric in every run, summarize other observations truthfully, and list all of them ascending. Earlier or failed runs are not included. An exceeded performance target is still a valid baseline when execution and measurement succeeded.

Commit the prepared code, both task files, `.pi/evoresearch/config.jsonc` when this preparation created it, `.gitignore`, `.gitattributes` and every file in the baseline directory together, large artifacts included through LFS, with a message that says what was prepared and measured (for example the evaluation interface introduced and the baseline runs recorded); Agents later read this history as the starting point of the research. Use the same standard for any intermediate commits on the branch.

### 8. Deliver

Report the branch and final commit, task and spec paths, baseline results and evidence directory, earlier runs left out of the baseline and why, evaluation API/CLI, verification command and outcome, effective limits, the domain used, and anything unverified or blocked. Do not push, merge or start research unless asked.
