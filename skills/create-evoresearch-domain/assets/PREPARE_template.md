# Name of the domain

Write this file as `PREPARE.md` at the root of the domain directory. State the class of problems and the intended outcome in a few sentences; leave repository-specific choices to preparation and mark examples as illustrations. Where a section depends on a consequential choice, such as evaluation conditions or acceptance limits, say whether preparation reads it from the repository or settles it with the user. Keep only the sections the domain needs.

## Supporting files

One item per linked document, script or template: what it is for, when to read, run or adapt it, and where it ends up (preparation only; copied into the project as fixed or editable code; adapted per project). Scripts state dependencies and a self-check command. For files copied or merged into the project, explain how to preserve existing instructions and keep research-time references usable there. Omit when `PREPARE.md` stands alone.

## Prepare the project for evaluation

How this task class refines the preparation skill's evaluation interface: candidate and fixed parts, measurement methods and comparison conditions, output types and useful console milestones. State the evidence each run must preserve and how to read or load it for analysis.

Describe domain-specific checks that establish measurement correctness and show that permitted candidate changes work with the fixed evaluation code. Keep these focused on what the general preparation workflow and project code do not already explain.

## Define objectives and observations

How to pick primary objectives from a project's own measures, their directions and useful auxiliary observations. Separate objectives used for ranking from acceptance limits judged by Agents; exceeding a performance target remains a valid measurement. Explain which statistic a limit applies to: the framework averages primary and numeric auxiliary values (required in every run) across runs; other auxiliary observations retain their original values in lists aligned to selected_runs, with null for missing values and no recursive averaging.

## Define the modification scope

Permitted changes and fixed boundaries as separate items, with how to locate them in a project.

## Guide proposal development

How the Researcher should develop proposals in this domain: the investigation expected first, what a proposal must state, how to test its hypothesis against recorded evidence, and when to explore, refine or drop a direction. Give research methods rather than predetermined candidate ideas or conclusions. Preparation carries this guidance into the task's proposal strategy.

When the domain can tell whether a metric gain reflects real progress toward the goal (Goodhart's Law), describe:

- the usual sources of run-to-run variation;
- ways a gain can raise the metric without advancing the goal;
- legitimate means of improvement that should not be mistaken for gaming the metric.

Preparation carries this into the task's Goodhart's Law guidance; without it, the task keeps the general guidance.

## Devices and environment

How experiments select and expose hardware, what concurrent Workers must coordinate and which environment settings keep measurements comparable. Explain how preparation determines the actual resources and setup for a fresh worktree; the framework does not reserve devices. Omit when irrelevant.
