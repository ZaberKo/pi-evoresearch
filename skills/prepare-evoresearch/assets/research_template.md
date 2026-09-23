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

This file is the research Agents' description of the task: the Researcher reads it to develop proposals, Workers to implement and evaluate them, the Reviewer to check them. It states the problem, the rules and the interface; the analysis and the ideas are theirs. Write facts the Agents cannot read from the repository, and rules.

## Research task

Describe the concrete problem and the project context needed to understand it. Include the user's own initial ideas when given, marked as hypotheses.

### Goal

State what this research should improve or achieve in the target project.

## Proposal strategy

Core principle: Describe how the Researcher should develop and evaluate proposals—the meta-level strategy—not what specific changes to try.

- the investigation expected before a proposal: analyze the project and relevant work, use quantitative evidence to form and verify hypotheses;
- what a proposal must convey: starting point, single change, hypothesis, what could falsify it, and how the experiment tests it;
- verify whether a completed Worker's hypothesis actually held before building on its result;
- when the effect direction of a parameter is uncertain, explore both directions deliberately rather than guessing;
- the balance between exploring different ideas and deepening promising ones, and when to refine, compare or drop a direction.

Carry the domain's proposal-development guidance here, adapting it to the current project. Without a domain or a stated preference, default to broad exploration and let results guide whether to invest deeper or try new directions.

## Objectives and observations

### Primary objectives

Describe each objective in a bullet, including its output key in backticks, its optimization direction and how it is measured. The Research spec declares the same key in `directions` and in both schemas.

### Auxiliary observables

Write one bullet per additional measurement or observation with its output key in backticks and what it tells the reader; for numeric observations, say whether lower or higher is preferable and record the same in the spec's `directions`. Omit this subsection when none are needed.

## Modification scope

- List each permission and each fixed boundary as its own item, using clear language and repository-relative paths or globs: which candidate files may change, which measurement helpers, scoring rules and comparison conditions stay fixed, and what a proposal must not do. The Reviewer checks these rules and returns feedback for the Worker to address; the runtime protects research state and inherited records without interpreting review approval.

## Evaluation

### Method

Name the prepared evaluation API, where it lives and how to call it, the fixed comparison conditions (data, splits, seeds, required repetitions), and how raw measurements within one run become metric values. The Agents can read the code: describe the contract, not the internals.

Give the full-evaluation command with its output-directory argument shown as the Worker's run directory (for example `--output-dir evo-<worker-id>/run-<n>`), and the cheaper verification command Workers may use to check the interface before a formal run.

### Outputs

Name the evidence the command writes beside `metrics.json` (logs, checkpoints, raw samples) and anything Workers should inspect after a run.

### Inputs and environment

Record the fixed inputs (paths and how a fresh worktree obtains them), dependency setup, activation commands and environment variables the experiment needs, as ordinary shell instructions the Worker runs before implementation. Omit this subsection when nothing is needed.

### Resources and coordination

Describe the available hardware, how a Worker chooses and exposes a device before a formal run (commands and environment variables), and what the Researcher must coordinate or assign across concurrent Workers. Omit when irrelevant.
