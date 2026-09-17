# Name of the domain this preparation guide covers

Write this entry as `PREPARE.md` inside the guide directory. Describe the class of problems, intended outcome and domain knowledge the preparation AI should use. Explain how to prepare a project and define its research task; leave repository-specific choices to preparation. Adapt these headings to the domain.

## Supporting files

- Link to relevant documents, scripts or templates using relative paths; explain when to read, run or adapt them.
- For executable helpers, describe their inputs, outputs, dependencies and how to verify them. Identify which files must accompany the prepared project during research.
- Other filenames and directory layouts are unrestricted. Omit this section when the guide needs only `PREPARE.md`.

## Define objectives and observations

### Choose the primary objectives

Explain how to identify appropriate quality measures from a project, determine their optimization directions, and decide whether multiple objectives are needed.

### Choose supporting auxiliary observations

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

Explain how to adapt the evaluation interface and verify it with a smoke test. Describe the actual output types and any domain-specific constraints so preparation can author corresponding schemas and optimization directions alongside the concrete research instructions.

The preparation skill already establishes a reusable evaluation API, a CLI with an explicit output-directory argument, metric output, a working smoke test and a measured baseline. Explain how this task class refines those steps: domain adapters, editable versus fixed components, measurement methods, representative smoke inputs and baseline conditions. Specify which data, hardware settings and repetitions must match later candidates, and distinguish a failed measurement from a valid result that misses the target. Supply details that cannot be inferred from project code; do not repeat the general workflow.

## Plan resource use

If relevant, explain how to establish available resources and coordinate experiments without distorting measurements. Omit this section otherwise.
