---
name: prepare-evoresearch
description: Use when preparing an existing project for pi-evoresearch. Turn the user's research request and optional domain preparation guide into a runnable evaluation API and CLI, verify real metric outputs with a smoke test, and commit the prepared project and a research.md task covering objectives, proposal strategy and evaluation.
---

# Prepare a project for research

Make an existing project ready for research Agents to modify candidates, run evaluations and compare real results. Deliver both a working project and a concrete search-task Markdown, with code and task committed. Preparation ends at that handoff; starting research requires a separate request or existing authorization.

## Inputs and responsibilities

- **User request:** the target repository, intended improvement and explicit requirements or limits.
- **Optional domain preparation guide:** human-written domain guidance for a class of problems. It explains how to choose objectives, define edit boundaries, guide proposal development and refine evaluation or smoke tests. It need not know framework tools, roles or storage layouts.
- **This skill:** inspect the actual project, resolve the requirements, implement the general preparation steps below and translate domain guidance into a runnable task. The workflow applies with or without a guide.
- **Generated research.md:** concrete decisions for one repository and prepared commit, including objectives, permitted changes, evaluation commands and output rules.

Read the [task format](references/research-format.md) and use the [search-task template](assets/research_template.md) as a writing guide. The separate [domain preparation guide template](assets/domain-preparation-guide_template.md) helps people write domain guidance; [the PyTorch example](../../examples/domain-preparation-guide/pytorch-training-optimization.md) illustrates that level. Templates contain ordinary writing instructions, not a substitution language.

## Execution workflow

### 1. Inspect the project and define the task

Read repository instructions, the user request and any supplied guide. Inspect the existing candidate implementation, evaluator, inputs, dependencies, Git revision and working-tree changes. Determine:

- The actual goal, primary objectives and optimization directions, supporting observations, and their measurement sources.
- Which candidate code/configuration may change and which scoring rules, inputs and comparison conditions must remain fixed. Preparation may refactor an evaluator that later research must preserve.
- The proposal strategy: how to balance breadth and depth, what analysis or source research should precede an idea, and what makes a proposal ready to test. Translate domain guidance into instructions for the Researcher; preparation defines this policy rather than conducting the entire future search.
- Required measurement conditions, repetitions, candidate acceptance rules and resource arrangements. Distinguish an acceptance limit from an optimization objective; arbitrary thresholds in prose are not automatically enforced by the framework.

When no search preference is specified, use adaptive, evidence-led exploration without imposing generations, a paper quota or mandatory novelty. A proposal should explain its parent/baseline, hypothesis, intended change, supporting observations or sources, expected trade-offs and how it can be tested. This is a reasoning and research policy, not an LLM thinking-level or concurrency setting.

Use project facts and explicit requirements. Do not invent objectives, permissions, budgets, hardware or metric values, or adopt illustrative guide examples as defaults. Resolve consequential gaps in ordinary conversation while continuing independent work. Put requirements needed later into the concrete task or committed project instructions so research does not depend on the original guide remaining available.

### 2. Create the preparation branch

Create and switch to `evo-prepare-<short-name>` before editing, unless the user supplied a preparation branch. Choose an unused suffix if the name exists. Creating the branch and making preparation commits are part of this skill's work.

Preserve unrelated edits and staged contents. Do not stash/reset them, reset an existing branch, or include unrelated hunks in a commit. A new branch does not isolate uncommitted files; if overlapping changes cannot be separated, ask for the specific unresolved choice.

### 3. Establish the evaluation API and script

Reuse a suitable existing API or make the smallest refactor needed. These requirements are mandatory even without a domain preparation guide:

- **Stable API:** separate candidate implementation/configuration from fixed evaluation and scoring logic. Accept candidate inputs/configuration and an explicit output directory. Keep imports free of automatic experiment execution or command-line side effects.
- **Callable script:** expose the same API through an ordinary shell-invoked CLI, with `--output-dir` or the project's equivalent. Include necessary setup and metric extraction. Both entry points must work from an independent Worker worktree.
- **Output binding:** the formal command passes `"$EVORESEARCH_OUTPUT_DIR"` to the directory argument. An environment fallback is optional; reject conflicting destinations or the absence of both. Create the requested directory and write directly into it, without a shared default or an unexpected extra directory layer.
- **Measured results:** automatically write `metrics.json` with exactly `primary` and `auxiliary`. Primary keys match the task and contain finite numbers. Auxiliary observations may also be text, booleans, arrays, objects or null. Derive values from real measurements or defined observation procedures, with supporting logs and evidence.
- **Failure behavior:** preserve diagnostics and a nonzero exit on failure. Missing, malformed or stale measurements must not become a successful result. Publish metrics only after the required evaluation succeeds.

The framework allocates `evo-<worker-id>/run-1/`, `run-2/`, and subsequent execution directories. Project scripts do not allocate Worker IDs or run numbers, overwrite earlier runs, or read ancestor results as current measurements. Explicitly required external large artifacts may be referenced as evidence. Experiments remain ordinary shell commands; do not introduce an Agent execution tool.

Apply the guide's domain-specific refinements to these interfaces. Preserve the project's language and working components. For JavaScript/TypeScript use installed pnpm (`pnpm install`, `pnpm exec`, `pnpm dlx`), not npm or npx; retain existing tooling for other languages.

### 4. Run and verify a smoke test

Run a low-cost end-to-end test with real small inputs or an appropriate existing fixture. Exercise both the API and the CLI through evaluation and metric writing in isolated temporary directories. Import checks, `--help`, fabricated metrics or a mocked evaluator alone do not establish that the project runs.

Verify:

- Both entry points evaluate the intended candidate consistently under the same conditions. Compare a refactored evaluator with its original behavior on a fixed example or checkpoint.
- The explicit output argument and the environment-to-argument binding planned for research.md write to the correct place, including paths with spaces. Separate executions must not overwrite each other's outputs.
- metrics.json matches the declared keys, schema and underlying evidence. Relevant missing-value and failure cases retain diagnostics without stale success output.
- A representative permitted candidate/configuration change can use the same API. The guide may specify shape, preprocessing, checkpoint or other domain-specific checks.

Fix failures and rerun affected checks. Retain a small rerunnable smoke command or project test and record actual commands, outputs and results for delivery. A smoke result is not a full baseline. If required dependencies, inputs or authorization are unavailable, state what remains unverified and do not claim preparation is complete.

### 5. Commit the prepared project

Review and stage only preparation changes: candidate/evaluator refactoring, the CLI, metric extraction, necessary configuration, reusable checks and project instructions. Commit on the preparation branch and record the full prepared-code commit ID.

If the existing project already satisfies the contracts, verify it and use its existing code commit without manufacturing an empty commit. Do not substitute an older commit when required preparation or verification failed.

### 6. Write, validate and commit research.md

Write `research.md` at the target repository root, or an explicitly chosen filename. Read existing files first; use `<task-name>_research.md` for an unrelated task instead of overwriting one. Write concrete English content, preserving literal paths, commands and the user's meaning:

- **Frontmatter:** absolute `repo` and full prepared-code `base_commit`. Optional `max_workers`, `max_proposals` and `max_walltime` come only from explicit requirements; omit or use null otherwise. Configured limits use OR. max_walltime accepts durations such as `12h` or `1h30min`; additional task limits follow the task format.
- **Research task:** the goal, relevant context and `### Proposal strategy`. State the chosen balance of exploration and analysis, investigation requirements and expected proposal content; carry domain guidance into this subsection so the Researcher can follow it without reopening the guide. Distinguish facts from hypotheses.
- **Objectives and observations:** one ordinary bullet per entry, containing its output key in backticks. Each primary objective has one explicit optimization direction; no nested name/type/unit forms.
- **Modification scope:** a list of actual permissions and fixed boundaries using repository-relative paths/globs. Include authorization for `evo-*/**` records without permitting edits to ancestor records. Resolve scope conflicts rather than silently broadening permissions.
- **Evaluation:** API location and invocation, the exact CLI under `Full experiment command:`, and its explicit output argument bound to `"$EVORESEARCH_OUTPUT_DIR"`. Record fixed comparison/repetition rules, the output contract and how to rerun the smoke check separately. Include necessary inputs, setup and resource coordination in the existing subsections.

Keep canonical task headings and the template's fixed output protocol. Replace writing instructions with project-specific content and omit unused optional entries. Hardware inventory and assignment rules belong in Evaluation prose; model/context/LLM scheduling settings remain framework configuration.

All Workers use the same final comparison policy: include every successful run after the last implementation change, exclude failed/interrupted/older-code runs, and average primary and complete numeric auxiliary measurements. Other observations may be summarized. The project emits per-run metrics.json; the Worker later writes result.json and its report. Do not publish invented Worker results during preparation.

Run `/evoresearch check <task.md>` or `evoresearch check <task.md>` when the built validator is available; fix errors before committing the task. If unavailable, report the missing check. Parser success does not replace the smoke test or review of domain requirements.

Commit the task separately. Its base_commit continues to reference the prepared code commit, not the task-file commit. Do not amend repeatedly to make the file reference itself. Preparation evidence belongs in delivery and the Pi session, not a Preparation section in the task.

### 7. Deliver the prepared task

Report:

- Preparation branch, prepared-code commit, task path and task-file commit.
- The evaluation API/CLI and significant project adaptations.
- Actual smoke/validation commands, outcomes and evidence locations.
- Effective task limits, the guide used if any, and any remaining blockers or unverified requirements.

Claim completion only when required adaptations, smoke validation and commits have actually succeeded. Do not push, merge or start research unless requested or already authorized.
