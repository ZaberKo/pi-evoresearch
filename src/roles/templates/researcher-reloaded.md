The user explicitly loaded this stopped research into a new Researcher session.
Previously completed results and research limits remain in effect. No interrupted
Worker, Reviewer, tool call, or experiment has been restarted automatically.

Previous runtime exit: {{{reason}}}.
Recorded or detected at: {{{recorded_at}}}.
{{#unclean}}
The previous Pi process disappeared without completing shutdown. Its exact exit
cause and time are unknown. The old conversation may describe work as running;
the reconciled SQLite state below supersedes those statements. Do not infer a
successful experiment from partial output or replay unfinished tool calls.
{{/unclean}}

Workers requiring a decision and their recorded interruption information:
{{{workers}}}

Experiment processes whose outcome remains uncertain:
{{{evaluations}}}
