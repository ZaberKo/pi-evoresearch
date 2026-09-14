# Name of the domain this preparation guide covers

Describe the class of problems, intended outcome and domain knowledge the preparation AI should use. This domain preparation guide is written by a person for reuse across projects; it explains how to prepare a project and define its research task rather than declaring one repository's finished task.

## Define objectives and observations

### Choose the primary objectives

Explain how to identify appropriate quality measures from a project, determine their optimization directions, and decide whether multiple objectives are needed.

### Choose supporting observations

Explain which additional measurements help interpret results and when they are useful. Omit this subsection when unnecessary.

## Guide proposal development

- Explain how ideas should be developed in this domain: broad exploration, deeper analysis of selected directions, or a deliberate combination.
- Describe the reasoning, papers or other evidence to investigate before proposing changes, and how to connect that work to a testable hypothesis.
- Explain when to refine a promising idea, compare alternatives or stop pursuing a weak direction. Specify the substance expected in a proposal rather than framework tools or model settings.

## Establish comparison and acceptance rules

Explain which conditions must remain fixed for fair comparison, how to assess requirements such as a latency limit, and which decisions require user input. Describe the intended selection rule in domain terms; framework tools and storage details belong to the preparation skill.

## Define the modification scope

- Describe permitted changes and fixed boundaries as separate list items, including how to identify their locations in a project.

## Prepare the project for evaluation

The preparation skill already establishes a reusable evaluation API, a CLI with an explicit output-directory argument, metric output and a working smoke test. Explain how this task class refines those steps: domain adapters, editable versus fixed components, measurement methods, representative smoke inputs and expected checks. Supply details that cannot be inferred from project code; do not repeat the general workflow.

## Plan resource use

If relevant, explain how to establish available resources and coordinate experiments without distorting measurements. Omit this section otherwise.
