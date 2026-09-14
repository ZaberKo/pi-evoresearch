---
repo: "Absolute path to the target Git repository"
base_commit: "Full commit ID of the prepared and validated project code"
max_workers: null     # Set only when a simultaneous Worker limit is specified.
max_proposals: null   # Set only when a total proposal budget is specified.
max_walltime: null    # Set only when a time budget is specified, e.g. 12h or 1h30min.
# Optional limits: omit or use null to disable; configured limits use OR.
---

# Short title describing the concrete research task

## Research task

Describe the concrete problem, relevant project context and any initial ideas. Distinguish established findings from hypotheses.

### Goal

State what this research should improve or achieve in the target project.

### Proposal strategy

Describe how the Researcher should develop proposals: the balance between exploring different ideas and deepening promising ones, the analysis or literature work expected before proposing a change, and what a proposal must convey (starting point, hypothesis, intended change, supporting evidence, how to test it). Carry the domain guidance here. Without a stated preference, let exploration adapt to results rather than fixing a schedule or quota.

## Objectives and observations

### Primary objectives

Write one bullet per objective with its output key in backticks and whether to minimize or maximize it.

### Auxiliary observables

Write one bullet per additional measurement or observation with its output key in backticks. Omit this subsection when none are needed.

## Modification scope

- List each permission and each fixed boundary as its own item, stating "may edit" or "do not modify" with the repository-relative paths or globs in backticks; include write access to `evo-*/**` for Worker records.

## Evaluation

### Method

Describe the prepared evaluation API, where it lives and how to call it, the fixed comparison conditions (data, splits, seeds, training budget, required repetitions), and how raw measurements within one run become metric values. Explain how to rerun the smoke check separately from the formal experiment.

Full experiment command:
```sh
Shell command that runs the prepared CLI and passes "$EVORESEARCH_OUTPUT_DIR" as its output directory
```

### Outputs

State that the command writes `metrics.json` into `EVORESEARCH_OUTPUT_DIR` with a `primary` object holding the declared objective keys and an `auxiliary` object holding the declared observations, and name other evidence written there (logs, checkpoints, raw samples).

### Inputs and environment

Record required data, dependency setup, activation commands or environment variables when the experiment needs them. Omit otherwise.

### Resources and coordination

Describe the available hardware and how the Researcher should assign it across concurrent Workers. Omit when irrelevant.
