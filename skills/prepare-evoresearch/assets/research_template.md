---
title: "Short research name for display"
repo: "Absolute path to the target Git repository"
base_branch: "evo-baseline- followed by the original project HEAD's first seven hexadecimal characters"
max_workers: null # Simultaneous Workers; new proposals are rejected while full; retry after capacity is available.
max_proposals: null # Total accepted proposals; reaching it pauses dispatch.
max_walltime: null # Time budget since first start, e.g. 12h or 1h30min; reaching it pauses dispatch.
max_parallel_evaluations: null # Formal experiments running at once; others queue.
evaluation_timeout_seconds: null # Kills one formal experiment after this execution time.
# Set limits only when specified; omit or use null to disable.
---

# Short title describing the concrete research task

This file is the research Agents' only description of the task: the Researcher reads it to develop proposals, Workers to implement and evaluate them, the Reviewer to check them. Domain guidance reaches them only through what is written here.

## Research task

Describe the concrete problem, relevant project context and any initial ideas. Distinguish established findings from hypotheses.

### Goal

State what this research should improve or achieve in the target project.

## Proposal strategy

How the Researcher should develop proposals for this task:

- the balance between exploring different ideas and deepening promising ones, and when to refine, compare or drop a direction;
- the analysis, code investigation or literature work expected before a proposal;
- what a proposal must convey: starting point, hypothesis, intended change, supporting evidence, how the experiment tests it;
- domain knowledge that should inform proposals (mechanisms worth reasoning about, known methods, common pitfalls).

Carry the domain's guidance here. Without a stated preference, let exploration adapt to results rather than fixing a schedule or quota.

## Objectives and observations

### Primary objectives

Describe each objective in a bullet, including its output key in backticks, its optimization direction and how it is measured. The Research spec declares the same key in `directions` and in both schemas.

### Auxiliary observables

Write one bullet per additional measurement or observation with its output key in backticks and what it tells the reader; for numeric observations, say whether lower or higher is preferable and record the same in the spec's `directions`. Omit this subsection when none are needed.

## Modification scope

- List each permission and each fixed boundary as its own item, using clear language and repository-relative paths or globs: which candidate files may change, which measurement helpers, scoring rules and comparison conditions stay fixed, and what a proposal must not do. The Reviewer checks these rules and returns feedback for the Worker to address; the runtime protects research state and inherited records without interpreting review approval.

## Evaluation

### Method

Describe the prepared evaluation API, where it lives and how to call it, the fixed comparison conditions (data, splits, seeds, required repetitions), and how raw measurements within one run become metric values.

Give the full-evaluation command with its output-directory argument shown as the Worker's run directory (for example `--output-dir evo-<worker-id>/run-<n>`), and the cheaper verification command Workers may use to check the interface before a formal run.

### Outputs

Name the evidence the command writes beside `metrics.json` (logs, checkpoints, raw samples) and anything Workers should inspect after a run.

### Inputs and environment

Record the fixed inputs (paths and how a fresh worktree obtains them), dependency setup, activation commands and environment variables the experiment needs, as ordinary shell instructions the Worker runs before implementation. Omit this subsection when nothing is needed.

### Resources and coordination

Describe the available hardware, how a Worker chooses and exposes a device before a formal run (commands and environment variables), and what the Researcher must coordinate or assign across concurrent Workers. Omit when irrelevant.
