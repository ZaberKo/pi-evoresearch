---
name: prepare-evoresearch
description: Use when preparing an existing project for pi-evoresearch. Turn the user's research request and optional domain preparation guide into a runnable evaluation API and CLI, verify real metric outputs with a smoke test, and commit the prepared project and a research.md task covering objectives, proposal strategy and evaluation.
---

# Prepare a project for research

Make an existing project ready for pi-evoresearch: research Agents will later modify candidate code in isolated worktrees, run the evaluation prepared here, and compare real measurements. Deliver a committed working project and a committed concrete `research.md`. Preparation ends at that handoff; starting research is a separate request.

## Inputs

- **User request:** target repository, intended improvement, explicit requirements and limits.
- **Domain preparation guide (optional):** human-written guidance for a class of problems: how to choose objectives, define edit boundaries, develop proposals and refine evaluation. It knows nothing about framework tools; translate it into concrete decisions for this project. Without a guide, work from the request and project facts alone.
- **References:** the [task format](references/research-format.md) is the contract the parser enforces; the [research template](assets/research_template.md) is a writing guide, not a fill-in form. The [domain guide template](assets/domain-preparation-guide_template.md) and the [PyTorch example](../../examples/domain-preparation-guide/pytorch-training-optimization.md) show what a guide looks like.

Use project facts and explicit requirements. Do not invent objectives, permissions, budgets, hardware or metric values, and do not adopt a guide's illustrative examples as project choices. Raise consequential gaps in ordinary conversation while continuing the rest of the work.

## Workflow

1. **Understand the task.** Read the request, the guide and the repository. Decide the goal, the primary objectives with their optimization directions, useful auxiliary observations, which candidate code may change, what must stay fixed for fair comparison, and how proposals should be developed (breadth versus depth, required investigation, what a proposal must contain).

2. **Create a preparation branch.** Use `evo-prepare-<short-name>` (an unused name) unless the user supplied a branch. Leave unrelated edits and staged changes alone.

3. **Establish the evaluation interface.** Reuse what exists; otherwise make the smallest refactor that provides:
   - a stable API separating candidate implementation/configuration from fixed scoring, taking an explicit output directory and importable without side effects;
   - a shell CLI over that API with an output-directory argument (`--output-dir` or the project's equivalent) that works from a fresh checkout;
   - `metrics.json` written into that directory on every run, with exactly `primary` and `auxiliary`: primary keys match the task and hold finite numbers, auxiliary values may be any JSON. Values come from real measurements; a failure keeps diagnostics and exits nonzero instead of publishing stale or partial metrics.

   Apply the guide's domain refinements to these interfaces. Keep the project's language and tooling.

4. **Smoke-test it.** Run the API and the CLI end to end on small real inputs into temporary output directories. Confirm that metrics.json matches the declared keys and the underlying evidence, that separate runs stay isolated, and that a representative permitted change works through the same interface. Fix and rerun as needed, and keep a small rerunnable smoke command. This checks the evaluation interface; it is not a baseline, and Workers will not repeat it.

5. **Commit the prepared code.** Stage only preparation changes and record the full commit ID. If the project already satisfied the contract, use the verified existing commit instead of creating an empty one.

6. **Write, validate and commit research.md.** Write it at the repository root (or `<task-name>_research.md` when another task already exists) following the template: `repo` as an absolute path and `base_commit` as the code commit from step 5; limits only when the user specified them; Goal and Proposal strategy carrying the guide's advice so research never needs the guide again; one bullet per objective or observation with its output key; Modification scope as a list of repository-relative paths or globs, including `evo-*/**`; Evaluation with the API, the `Full experiment command:` passing `"$EVORESEARCH_OUTPUT_DIR"`, the fixed comparison conditions and how to rerun the smoke check. Review the prose for unresolved decisions and replace leftover template instructions with project-specific content. Run `/evoresearch check <task.md>` (or `evoresearch check`) and fix reported errors. Commit the task separately; base_commit keeps pointing at the code commit.

7. **Deliver.** Report the branch, code commit, task path and task commit; the evaluation API/CLI and notable adaptations; the actual smoke commands and outcomes; effective limits, the guide used, and anything unverified or blocked. Do not push, merge or start research unless asked.
