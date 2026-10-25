---
name: create-evoresearch-domain
description: Interview the user to define or update an EvoResearch domain for a class of research tasks across repositories, covering preparation, search strategy and evaluation. Deliver a reusable directory with PREPARE.md and useful supporting documents, scripts or templates, rather than one project's research task.
---

# Create an EvoResearch domain

An EvoResearch domain captures reusable methods and tools for a class of research tasks. Turn domain expertise and user requirements into a directory that `prepare-evoresearch` can apply to different repositories. Preparing a particular project and generating its research task and baseline belong to that separate skill.

Research itself is run by pi-evoresearch Agents: a Researcher proposes changes, each Worker implements one proposal in its own Git worktree and runs the project's evaluation command, and a Reviewer checks implementations. They work from the prepared repository (`research.md`, its spec and committed code), together with external inputs and environment documented in the task; they do not load this domain directory. A domain therefore serves two purposes:

- guide preparation: how to turn a project of this class into an evaluation interface, what to verify, which helpers to copy in;
- shape the research task: objectives, modification scope and proposal strategy that preparation writes into `research.md`, where the Researcher reads them.

Keep the two apart in the entry so preparation knows what to do itself and what to pass on. Write for that Agent: include the domain knowledge and decisions it needs, with enough explanation for a human to review and maintain the guide.

## Interview

- Ask questions in ordinary conversation, one important decision at a time. Group closely related questions only when they are easier to answer together.
- Read supplied material first. Do not ask the user to repeat established requirements or facts available in code.
- Probe vague goals, conflicting constraints and hidden assumptions. Explain why a decision matters, offer a recommendation with its tradeoff, and follow up on the answer before moving on.
- Distinguish domain-wide rules from choices that depend on a future repository or user. For the latter, explain what preparation should read or ask to resolve them; do not invent universal defaults.
- Wait for answers to consequential questions. Once remaining choices are routine implementation details, proceed without another approval round.

## Workflow

1. **Frame the domain.** Establish the class of problems, intended users, expected repository inputs and intended research outcomes. Use an example repository when available without making its incidental details universal requirements. When updating an existing domain, read the whole directory first, keep its layout and links, and change only what the new requirements need.

2. **Resolve the research decisions.** Use the interview to clarify what matters for this domain:
   - how to separate candidate changes from fixed evaluation, choose domain measurement methods, verify the interface and supply useful reusable helpers;
   - how to choose primary objectives, directions and supporting observations, and how acceptance requirements are judged;
   - permitted changes and fixed boundaries;
   - how proposals should be developed and what evidence experiments must preserve so the Researcher can test hypotheses and learn from results;
   - when the domain can tell, how a metric gain can fail to reflect real progress toward the goal (Goodhart's Law), and which means of improvement are legitimate;
   - resource policy when the domain depends on hardware: how experiments select devices, what concurrent Workers must coordinate and which environment variables matter.

   Ranking uses only primary objectives; acceptance limits in the task are judged by Agents, and exceeding a performance target is still a valid measurement. Distinguish statistics within one run from aggregation across runs: the framework averages primary and numeric auxiliary values (required in every run) across all successful runs of the final implementation. Other auxiliary observations become lists in run order, even for one run; missing values occupy null slots, and nested objects are not recursively averaged.

3. **Write the entry.** Create a descriptively named directory at the agreed location with `PREPARE.md`. Use the [PREPARE.md template](assets/PREPARE_template.md) as an outline, retaining only relevant sections. Explain domain decisions, and what preparation must settle with the user or read from the project, in the sections where they apply; avoid framework tool calls and repeating the preparation skill's general workflow. Tell preparation which essential rules to carry into `research.md` and which supporting documents to copy into the project for details. Leave candidate ideas and project analysis to the research Agents.

   Keep the user's chosen language. Mark examples as illustrations so preparation does not adopt them as project choices.

4. **Add useful supporting files.** Add only documents, scripts and templates that materially help; names and hierarchy are unrestricted. Link every file from `PREPARE.md` or a document it references, saying when to read, run or adapt it and where it ends up (preparation only; copied into the project as fixed or editable code; adapted per project). Keep reusable code in source files so it can be copied; make scripts self-contained from the project's side, with documented dependencies and a self-check that runs without the full experiment.

   For files merged into existing project documents, preserve the project's instructions and explain how to resolve conflicts. Copied documents and scripts must not retain links or imports that depend on the original domain directory.

5. **Review and deliver.** Check that relative links resolve, that every file is linked with a destination, that no project-specific fact is stated as a universal rule, and that a preparation Agent given only this directory and a repository would know what to decide and what to copy. Check that helper APIs and outputs support the documented measurement methods, and that the required run artifacts support the proposal strategy. Run script self-checks where dependencies permit and report anything unverified.

   Deliver the directory path with the decisions encoded and the choices deferred to preparation. Do not modify an example repository or run its full experiments while authoring the domain.
