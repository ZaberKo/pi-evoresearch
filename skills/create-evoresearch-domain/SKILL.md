---
name: create-evoresearch-domain
description: Interview the user to define an EvoResearch domain for a class of research tasks across repositories, covering preparation, search strategy and evaluation. Deliver a reusable directory with PREPARE.md and useful supporting documents, scripts or templates, rather than one project's research task.
---

# Create an EvoResearch domain

An EvoResearch domain captures reusable methods and tools for a class of research tasks. Turn domain expertise and user requirements into a directory that `prepare-evoresearch` can apply to different repositories. Preparing a particular project and generating its research task and baseline belong to that separate skill.

## Interview

- Ask questions in ordinary conversation, one important decision at a time. Group closely related questions only when they are easier to answer together.
- Read supplied material first. Do not ask the user to repeat established requirements or facts available in code.
- Probe vague goals, conflicting constraints and hidden assumptions. Explain why a decision matters, offer a recommendation with its tradeoff, and follow up on the answer before moving on.
- Distinguish domain-wide rules from choices that depend on a future repository or user. Explain how preparation should resolve the latter instead of inventing universal defaults.
- Wait for answers to consequential questions. Once remaining choices are routine implementation details, proceed without another approval round.

## Workflow

1. **Frame the domain.** Establish the class of problems, intended users, expected repository inputs and intended research outcomes. Use an example repository when available without making its incidental details universal requirements.

2. **Resolve the research decisions.** Use the interview to clarify what matters for this domain:
   - how to choose primary objectives, optimization directions and supporting observations;
   - permitted changes, fixed comparison conditions and acceptance requirements;
   - how proposals should be developed and what investigation or evidence they need;
   - how to adapt evaluation, verify it and measure a comparable baseline;
   - any domain-specific resource policy or reusable helpers worth supplying.

3. **Write the entry.** Create a descriptively named directory at the agreed location with `PREPARE.md`. Use the [guide template](../prepare-evoresearch/assets/domain-preparation-guide_template.md) as an outline, retaining only relevant sections. Explain domain decisions and project adaptation; avoid framework tool calls and repeating the preparation skill's general workflow. Use `##` for major groups, `###` for subdivisions, lists for parallel requirements and numbered steps for sequences. Keep the user's chosen language.

4. **Add useful supporting files.** Create or incorporate only documents, scripts and templates that materially help preparation or execution. Their names and hierarchy are unrestricted; no manifest is required. Link them from `PREPARE.md` or its referenced documents, explaining when to read, execute or adapt them. For helpers, cover inputs, outputs, dependencies and verification, and identify what must be carried into the prepared project for later Workers.

5. **Review and deliver.** Check relative links, consistency and whether the domain can serve another repository. Run meaningful checks for supplied scripts where dependencies permit, and report anything unverified. Deliver the directory path and briefly identify the decisions encoded and choices deferred to project preparation. Do not modify an example repository or run its full experiments as part of authoring the domain.
