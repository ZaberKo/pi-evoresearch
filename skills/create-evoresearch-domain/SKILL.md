---
name: create-evoresearch-domain
description: Interview the user to define or update an EvoResearch domain for a class of research tasks across repositories, covering preparation, search strategy and evaluation. Deliver a reusable directory with PREPARE.md and useful supporting documents, scripts or templates, rather than one project's research task.
---

# Create an EvoResearch domain

An EvoResearch domain captures reusable methods and tools for a class of research tasks. Turn domain expertise and user requirements into a directory that `prepare-evoresearch` can apply to different repositories. Preparing a particular project and generating its research task and baseline belong to that separate skill.

Research itself is run by pi-evoresearch Agents: a Researcher proposes changes, each Worker implements one proposal in its own Git worktree and runs the project's evaluation command, and a Reviewer checks implementations. They see only the prepared repository (`research.md`, its spec and committed code), never this directory. A domain therefore serves two purposes:

- guide preparation: how to turn a project of this class into an evaluation interface, what to verify, which helpers to copy in;
- shape the research task: objectives, modification scope and proposal strategy that preparation writes into `research.md`, where the Researcher reads them.

Keep the two apart in the entry so preparation knows what to do itself and what to pass on.

## Interview

- Ask questions in ordinary conversation, one important decision at a time. Group closely related questions only when they are easier to answer together.
- Read supplied material first. Do not ask the user to repeat established requirements or facts available in code.
- Probe vague goals, conflicting constraints and hidden assumptions. Explain why a decision matters, offer a recommendation with its tradeoff, and follow up on the answer before moving on.
- Distinguish domain-wide rules from choices that depend on a future repository or user. Explain how preparation should resolve the latter instead of inventing universal defaults.
- Wait for answers to consequential questions. Once remaining choices are routine implementation details, proceed without another approval round.

## Workflow

1. **Frame the domain.** Establish the class of problems, intended users, expected repository inputs and intended research outcomes. Use an example repository when available without making its incidental details universal requirements. When updating an existing domain, read the whole directory first, keep its layout and links, and change only what the new requirements need.

2. **Resolve the research decisions.** Use the interview to clarify what matters for this domain:
   - how to adapt and verify evaluation, refining the preparation skill's general rules where the domain has specifics, and which reusable helpers to supply;
   - how to choose primary objectives, directions and supporting observations, and how acceptance requirements are judged;
   - permitted changes and fixed boundaries;
   - how proposals should be developed and what investigation or evidence they need;
   - resource policy when the domain depends on hardware: how experiments find and claim devices, which environment variables matter.

3. **Write the entry.** Create a descriptively named directory at the agreed location with `PREPARE.md`. Use the [PREPARE.md template](assets/PREPARE_template.md) as an outline, retaining only relevant sections. Explain domain decisions and project adaptation; avoid framework tool calls and repeating the preparation skill's general workflow; name a general rule and refine it. Use `##` for major groups, `###` for subdivisions, lists for parallel requirements and numbered steps for sequences. Keep the user's chosen language. Mark examples as illustrations so preparation does not adopt them as project choices.

4. **Add useful supporting files.** Add only documents, scripts and templates that materially help; names and hierarchy are unrestricted. Link every file from `PREPARE.md` or a document it references, saying when to read, run or adapt it and where it ends up (preparation only; copied into the project as fixed or editable code; adapted per project). Keep code in real source files rather than fenced blocks so it can be copied verbatim; make scripts self-contained from the project's side, with documented dependencies and a self-check that runs without the full experiment.

5. **Review and deliver.** Check that relative links resolve, that every file is linked with a destination, that no project-specific fact is stated as a universal rule, and that a preparation Agent given only this directory and a repository would know what to decide and what to copy. Run script self-checks where dependencies permit and report anything unverified. Deliver the directory path with the decisions encoded and the choices deferred to preparation. Do not modify an example repository or run its full experiments while authoring the domain.
