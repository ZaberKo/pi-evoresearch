import {
  workerToolOutput,
  jsonOutput,
  frontierToolOutput,
} from "./worker-output.js";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_WORKER_LIST_LIMIT,
  MAX_WORKER_LIST_CHARS,
  MAX_WORKER_LIST_LIMIT,
  Queries,
} from "../store/queries.js";
import type { ListFilters, ListSort } from "../protocol/index.js";
import { workerFilterFields } from "../store/worker-filter.js";
const filterDescription = Object.entries(workerFilterFields)
  .map(([field, meaning]) => `${field}: ${meaning}`)
  .join("; ");

const listWorkersDescription = `Lists Workers in every status, including Workers inherited from earlier research. Excludes baseline.
Returns worker_id, parent_worker_id, description, status, created_at, finished_at and result, plus total_workers and next_cursor.
result is null unless the Worker's status is completed.

Filters use MongoDB-style JSON query syntax.
Filterable fields:
${filterDescription}.

Filter examples:
{"assignment.content":{"$regex":"cache","$options":"i"}}
{"report.content":{"$regex":"cache","$options":"i"}}
{"status":"failed"}
{"created_at":{"$gte":1793462400000,"$lt":1793548800000}}
{"status":"completed","result.primary.loss":{"$lt":0.2}}

get_worker returns additional details, including assignment and report paths.
To continue, pass next_cursor from the previous page as cursor. Keep filters and sort unchanged. The limit may change between pages. A null next_cursor marks the last page.
All pages use the results saved by the first request. A successful new query without cursor reads current data and invalidates cursors from the previous query in this session.
Pages above ${MAX_WORKER_LIST_CHARS} JSON characters return an error. Retry with a smaller limit. If a single Worker exceeds the character cap, inspect its result.json in sections.`;

export function queryTools(q: Queries): ToolDefinition[] {
  return [
    {
      name: "list_workers",
      label: "List workers",
      description: listWorkersDescription,
      parameters: Type.Object(
        {
          filters: Type.Optional(
            Type.Record(Type.String(), Type.Unknown(), {
              description:
                "Conditions on the filterable fields listed in the tool description. Timestamp bounds such as $gte and $lt use Unix milliseconds. $eq:null checks for a null value. $exists checks whether a nested result field is present.",
            }),
          ),
          sort: Type.Optional(
            Type.Object(
              {
                field: Type.Union(
                  ["created_at", "finished_at", "primary"].map((value) =>
                    Type.Literal(value),
                  ),
                ),
                key: Type.Optional(
                  Type.String({
                    description:
                      "Required when field is primary. The value is the declared metric key, such as loss.",
                  }),
                ),
                direction: Type.Optional(
                  Type.Union([Type.Literal("asc"), Type.Literal("desc")], {
                    description:
                      "Defaults to desc for all metrics. asc sorts smaller values first.",
                  }),
                ),
              },
              {
                additionalProperties: false,
                description:
                  "Defaults to created_at descending (newest first).",
              },
            ),
          ),
          limit: Type.Optional(
            Type.Integer({
              minimum: 1,
              maximum: MAX_WORKER_LIST_LIMIT,
              description: `Maximum number of Workers per page. Defaults to ${DEFAULT_WORKER_LIST_LIMIT}.`,
            }),
          ),
          cursor: Type.Optional(
            Type.String({
              description:
                "The exact next_cursor from the previous page of the same query. Filters and sort must match the first request.",
            }),
          ),
        },
        { additionalProperties: false },
      ),
      async execute(_id, input, _signal, _update, ctx) {
        const args = input as Record<string, unknown>;
        return jsonOutput(
          q.list(
            args.filters as ListFilters,
            args.sort as ListSort,
            args.cursor as string | undefined,
            args.limit as number | undefined,
            ctx.sessionManager?.getSessionId(),
          ),
        );
      },
    },
    {
      name: "get_worker",
      label: "Worker details",
      description: `Get one Worker's current status, description, ancestry, commits, paths, final result, latest_run, runs, last_error and cancellation reason when present.
- ancestor_ids lists Worker IDs from oldest ancestor to direct parent.
- parent_commit is the starting commit. current_commit is the observed Git HEAD or null if unavailable. It excludes uncommitted changes.
- final_commit identifies the commit containing report.md and, if generated, result.json. It can be set while the Worker is still closing.
- Only completed Workers have a result. If the response exceeds the character limit, result_path replaces the inline result. Read the file in sections. If the remaining details are still too large, only a summary is returned.
- branch identifies the Worker branch. worktree and experiment are absolute paths or null if the checkout is unavailable. Finished worktrees may be cleaned up.
- After delivery, assignment, report and result_path use <commit>:<path>. Read them with git show from the repository. Before delivery, assignment is a local path when available. Review histories are omitted.
- runs lists run_number, status, code_commit, output_commit and archive_error for every allocated run, including runs removed from the branch. code_commit identifies the approved implementation. Use output_commit to inspect saved files without switching commits or branches. Treat Worker worktrees as read-only.
- last_error can refer to a resolved problem. Use status to determine the current state.`,
      parameters: Type.Object(
        { worker_id: Type.String() },
        { additionalProperties: false },
      ),
      async execute(_id, input) {
        return workerToolOutput(
          await q.get((input as { worker_id: string }).worker_id),
        );
      },
    },
    {
      name: "get_result_frontier",
      label: "Result frontier",
      description: `Compare the prepared baseline and completed Workers, including inherited Workers, using the spec's primary objective directions.
- Returns all tied best results or the Pareto front. It does not choose parents or check task constraints written in prose.
- Each item's source is baseline or worker. The baseline has worker_id null. Read report_path with git show <commit>:<path>.
- Pages contain up to 30 items. Copy next_cursor unchanged to continue the original snapshot. null means finished. Omit cursor to query current results.
- Oversized pages omit auxiliary data first, then run numbers or entire results if needed. Inspect the baseline files or call get_worker for individual results.`,
      parameters: Type.Object(
        {
          cursor: Type.Optional(
            Type.String({
              description:
                "Opaque next_cursor from this tool's previous result. Do not construct it or use a list_workers cursor.",
            }),
          ),
        },
        { additionalProperties: false },
      ),
      async execute(_id, input) {
        const args = input as Record<string, unknown>;
        const page = q.frontier(args.cursor as string | undefined);
        return frontierToolOutput(page);
      },
    },
  ];
}
