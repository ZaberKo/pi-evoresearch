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

- Describe how to balance breadth across different ideas with deeper investigation of promising directions, and when evidence should change that balance.
- State the reasoning, literature review or other investigation expected before proposing a change. Explain what evidence, hypothesis, intended modification and validation plan a proposal should convey.
- Use the user's preferences and domain guidance. Without a specified preference, let exploration adapt to results; do not invent a fixed search schedule, proposal quota or novelty requirement.

## Objectives and observations

### Primary objectives

Write one bullet per objective. Identify its output key in backticks and state whether to minimize or maximize it.

### Auxiliary observables

Write one bullet per additional measurement or observation, with its output key in backticks. Omit this subsection when none are needed.

## Modification scope

- State each allowed project path or glob and each fixed boundary as a separate list item, including permission to write Worker records.

## Evaluation

### Method

Describe the prepared evaluation API, its location and invocation, and the fixed comparison conditions. Explain how raw samples produce each run's metrics and specify any required successful repetition count. Give the formal CLI command below with an explicit output-directory argument bound to "$EVORESEARCH_OUTPUT_DIR". Describe how to rerun the verified smoke check separately from the formal experiment.

Before a full experiment, implement the proposal, call `request_review()`, resolve findings, and commit the reviewed implementation. Code changes after review require another review.

Full experiment command:
```sh
Shell command that runs the prepared evaluator and writes to EVORESEARCH_OUTPUT_DIR
```

### Outputs

The framework supplies `EVORESEARCH_OUTPUT_DIR`: `evo-<worker-id>/run-1/`, then `run-2/`, and so on. It allocates each new execution number; reconnecting to an existing execution keeps its directory. Never overwrite earlier runs or use inherited outputs as current measurements.

The experiment command writes `metrics.json` with exactly `primary` and `auxiliary`, plus logs and other evidence in that directory. Primary values must be finite numbers; auxiliary observations may also be text, booleans, lists, objects, or null. Produce metrics from actual measurements and preserve a nonzero exit on failure.

After experimentation, the Worker writes `evo-<worker-id>/result.json` with exactly `primary`, `auxiliary`, and `selected_runs`. Include every successful formal run after the last implementation change; exclude failed, interrupted, unresolved and older-code runs. Use arithmetic means for primary and complete numeric auxiliary measurements; summarize other observations truthfully. All Workers follow the same comparison conditions and repetition requirements.

The Worker writes `report.md` alongside `result.json`, explaining outcomes, evidence and optional follow-up ideas. Commit both files, then call `complete_worker()`. Validation errors must be corrected before completion.

### Resources and coordination

Describe the available resources and how the Researcher should assign them to Workers. Omit this subsection when resource coordination is irrelevant.

Workers apply their assignment through shell commands; the framework does not reserve CPU/GPU resources.
