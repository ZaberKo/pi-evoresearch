# Task file contract

What the parser rejects in `research.md` and `research_spec.json`. Both files are read together on `check`, `start`, `resume` and in the dashboard; nothing in the Markdown beyond the items below is machine-read. For an additional task use `<name>_research.md` with `<name>_research_spec.json`.

## research.md

- YAML frontmatter containing only `repo`, `base_branch` and the optional limits `max_workers`, `max_proposals`, `max_walltime`, `max_parallel_evaluations`, `evaluation_timeout_seconds`. Unknown fields are errors; an omitted or `null` limit is disabled.
- `repo` is the absolute path of the Git repository root. `base_branch` is `evo-baseline-` followed by the original HEAD's first seven lowercase hexadecimal characters.
- `max_workers`, `max_proposals` and `max_parallel_evaluations` are positive integers; `evaluation_timeout_seconds` is a positive number; `max_walltime` is a number of seconds or a duration such as `12h`, `1h30min` or `2 days` (units `ms`, `s`, `m`, `h`, `d`, `w`, `M`, `y` and their long forms).
- The body is nonempty Markdown. The first `#` heading is the task title and the text under a `Goal` heading is shown as the research goal; all other headings only organize prose.

## research_spec.json

Exactly three fields: `directions`, `metrics_schema`, `result_schema`.

- `directions` maps every primary key and every auxiliary key with a numeric type (`number` or `integer`, alone or in a type list) to `"min"` or `"max"`. Other keys are rejected. This is the only place optimization direction is declared.
- Each schema is `type: object` with `additionalProperties: false`, listing and requiring exactly `primary` and `auxiliary` (`result_schema` also `selected_runs`). `primary` and `auxiliary` are objects with `additionalProperties: false` whose `properties` declare every key with a `type`; a `description` is shown to Agents and in the dashboard.
- Primary keys are identical in both schemas, all required, at least one, typed `number` or `integer` in `metrics_schema` and `number` in `result_schema` (means may be fractional). Auxiliary keys are identical in both schemas; their types may differ, for example `["number", "null"]` in `result_schema` when a selected run may lack the value. Primary and auxiliary keys are disjoint, and a key must not be a name found on `Object.prototype`.
- `selected_runs` is `{"type": "array", "minItems": 1, "uniqueItems": true, "items": {"type": "integer", "minimum": 1}}`.
- Accepted keywords: `type`, `properties`, `required`, `additionalProperties`, `items`, `enum`, `const`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `multipleOf`, `minItems`, `maxItems`, `uniqueItems`, `minLength`, `maxLength`, `pattern`, `minProperties`, `maxProperties`, `anyOf`, `oneOf`, `allOf`, `not`, `title`, `description`. Anything else, including `$ref`, `$schema`, `$id`, `format` and `default`, is rejected. Values are validated exactly, without coercion or defaults.

Keep the schemas to shape and types. Performance targets and acceptance conditions are judged by the Researcher from the Markdown.

## Measurement checks

Each run's `metrics.json` must validate against `metrics_schema` with finite primary numbers. `result.json` must validate against `result_schema`, and `check`, `start` and `complete_worker` recompute it from the selected runs: primary values are the arithmetic means, auxiliary values are means only where every selected run is numeric, and `selected_runs` is ascending. A file that disagrees is rejected.
