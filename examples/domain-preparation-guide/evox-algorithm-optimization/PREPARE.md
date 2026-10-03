# Optimize EvoX algorithms

Prepare an EvoX project for research that improves evolutionary search quality by changing its target `Algorithm` classes. Use the project's problems and the user's requirements to define the evaluation; the guidance below leaves project-specific choices to preparation.

## Project adaptation

Establish the target algorithms and problems, objective directions, constraints, resource budgets and repetition policy. Determine which algorithm parameters are adjustable and which comparison conditions are fixed. Resolve consequential gaps with the user rather than supplying universal problem sets, FE limits or repetition counts.

## Prepare the project for evaluation

Keep candidate implementations in the project's own code and integrate them through EvoX's public `Algorithm` interface. Reuse the existing workflow where practical. Do not edit or monkey-patch EvoX or other dependencies. A fresh worktree should evaluate its own candidate implementation.

Compare candidates under consistent problem instances, budgets and seed policies. Preserve the problem's constraint and penalty semantics and the meaning of objective values through direction or fitness transforms. Preparation should choose independent repetitions appropriate to the task and retain their individual outcomes, including poor but valid results.

### Function evaluations and runtime

Count function evaluations (FE) from actual problem evaluations: one evaluation of a candidate's objective vector counts as one FE. Include initialization, repeated evaluations and extra search batches. Population size multiplied by generation count is insufficient when algorithms perform different amounts of evaluation per step. Preparation should choose a counting and budget-boundary method suited to the project's execution modes.

For runtime observations, preparation should define the timed stages and treatment of compilation or warmup. Account for asynchronous device execution and keep timing conditions comparable. Warmup must not contribute solutions to the scored search.

### Evidence and verification

Retain per-problem and per-seed results, actual FE counts, convergence traces and the solutions or objective vectors used for scoring. Add state or diversity diagnostics when they help test research hypotheses. Domain-specific verification should cover evaluation accounting, metric directions and reference data, alongside the preparation skill's general interface checks.

## Define objectives and observations

### Primary objectives

Choose quality indicators appropriate to the task; the names below are illustrative:

- **Single-objective:** best objective value under the agreed budget, with the problem's `min` or `max` direction. When a reliable optimum is known, an optimality gap (`min`) can express the remaining error.
- **Multi-objective:** IGD (`min`) measures coverage of and distance to a reference Pareto front; HV (`max`) measures dominated volume relative to a reference point. Choose either or both according to the requirements and available reference data. GD (`min`) can supplement convergence analysis but does not establish front coverage by itself.

For multi-objective scoring, preparation should decide whether to use the final population or a historical nondominated archive. `EvalMonitor.get_pf_fitness()` uses evaluation history. Keep the chosen source, reference data, scaling and metric parameters consistent across candidates. EvoX's HV uses Monte Carlo estimation, so control scoring randomness independently of search randomness and check reference-point handling.

Use scalar quality indicators as primary values. When evaluating multiple problems, preparation should choose separate indicators or a justified normalization and aggregation rather than directly averaging scores on incompatible scales.

### Auxiliary observations

Useful observations include runtime (`min`), actual FE (`min`) and quality indicators not selected as primary. Success rate (`max`), evaluations to reach a target (`min`) or variability across repetitions may help when the task defines a meaningful target and failure treatment. Preparation chooses the relevant observations and their representation.

In a fixed-budget quality comparison, FE counts help verify accounting; fewer evaluations alone do not establish better quality. Measurements that miss a quality target remain valid evidence when evaluation succeeded.

## Define the modification scope

Research changes are limited to the target `Algorithm` classes: initialization, state, search updates, adjustable hyperparameters and class-local helper or recording methods. Existing public operators may be used without changing shared operator implementations.

The problem, evaluation workflow and monitoring, scoring, budget accounting, reference data and comparison conditions stay fixed, as do EvoX's base classes and dependencies. Preparation may establish project-local adapters before research. Candidate algorithms must use the agreed evaluation path and must not obtain answers from scoring-only reference data.

## Guide proposal development

Carry these research methods into the task's proposal strategy:

- Study the algorithm's mechanism and evidence of stagnation, diversity loss, front coverage or sensitivity to problem characteristics. Use relevant literature to form hypotheses for the current task.
- State the starting implementation, proposed change, expected mechanism and evidence that would support or contradict it. Distinguish algorithmic gains from extra evaluations or scoring noise.
- Compare effects across problems and repetitions before building on a result. Use focused diagnostics or ablations when useful, then deepen or drop directions according to the evidence.

## Devices and environment

Preparation should document the actual hardware and execution settings, with dependency setup for fresh worktrees. Coordinate concurrent experiments so resource contention does not invalidate timing comparisons.
