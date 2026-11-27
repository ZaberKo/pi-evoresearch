import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Queries } from "../store/queries.js";
import type { ListFilters, ListSort } from "../protocol/index.js";
import { workerFilterFields } from "../store/worker-filter.js";
const filterDescription = Object.entries(workerFilterFields)
  .map(([field, meaning]) => `${field}: ${meaning}`)
  .join("; ");

const listWorkersDescription = `List Workers in every status, including Workers inherited from earlier research. Excludes baseline.
Returns worker_id, parent_worker_id, description, status, created_at, finished_at and result, plus total_workers and next_cursor.
The result is null until completion. Use filters to inspect current work or find measured results.

Filters use MongoDB-style JSON query syntax.
Filterable fields and their meanings
${filterDescription}.

Filter examples
{"assignment.content":{"$regex":"cache","$options":"i"}}
{"report.content":{"$regex":"cache","$options":"i"}}
{"status":"failed"}
{"created_at":{"$gte":1793462400000,"$lt":1793548800000}}
{"status":"completed","result.primary.loss":{"$lt":0.2}}

Use get_worker for more details, including assignment and report paths.
Pagination takes the previous next_cursor as cursor and requires the same filters and sort. A null next_cursor marks the last page.
All pages use the results saved by the first request. Omitting cursor starts a new query against the latest Worker data and invalidates cursors from the previous query.`;

const output = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  details: value,
});
export function queryTools(q: Queries): ToolDefinition[] {
  return [
    {
      name: "list_workers",
      label: "List workers",
      description: listWorkersDescription,
      parameters: Type.Object({
        filters: Type.Optional(
          Type.Record(Type.String(), Type.Unknown(), {
            description:
              filterDescription +
              ". Timestamp bounds use Unix milliseconds, for example $gte/$lt for a time interval. Use $eq:null for a null value or $exists for a missing nested result field.",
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
                    "Required when field is primary: a declared primary metric key, without the primary. prefix.",
                }),
              ),
              direction: Type.Optional(
                Type.Union([Type.Literal("asc"), Type.Literal("desc")], {
                  description:
                    "Defaults to desc; choose asc for smaller values first. Metric optimization directions do not change this default.",
                }),
              ),
            },
            {
              additionalProperties: false,
              description: "Defaults to created_at descending (newest first).",
            },
          ),
        ),
        limit: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: 100,
            description: "Maximum workers per page; defaults to 30.",
          }),
        ),
        cursor: Type.Optional(
          Type.String({
            description:
              "Opaque next_cursor copied from the previous result. Do not construct or edit it; keep the same filters and sort.",
          }),
        ),
      }),
      async execute(_id, input) {
        const args = input as Record<string, unknown>;
        return output(
          q.list(
            args.filters as ListFilters,
            args.sort as ListSort,
            args.cursor as string | undefined,
            args.limit as number | undefined,
          ),
        );
      },
    },
    {
      name: "get_worker",
      label: "Worker details",
      description:
        "Get current details of one Worker in any status: description, ancestor_ids (Worker IDs only, oldest first, direct parent last), parent_commit/current_commit/final_commit, absolute worktree/experiment/assignment/report paths, final result, latest_run, runs, last_error and cancellation reason when present. Read Markdown files yourself; contents and review histories are not included. runs lists run_number, status, code_commit, output_commit and archive_error for every allocated run, including runs removed from the branch; code_commit is the Reviewer-approved version measured by that run; use output_commit to inspect saved files without checking out another version. current_commit is observed Git HEAD, null when unavailable; it excludes uncommitted changes. final_commit identifies the fixed delivery including report and result when recorded. Worker worktrees are read-only for investigation; do not switch commits or branches. Only completed Workers have a final result. last_error may describe an already repaired problem; status is authoritative.",
      parameters: Type.Object(
        { worker_id: Type.String() },
        { additionalProperties: false },
      ),
      async execute(_id, input) {
        return output(await q.get((input as { worker_id: string }).worker_id));
      },
    },
    {
      name: "get_result_frontier",
      label: "Result frontier",
      description:
        "Compare the prepared baseline and completed Workers, including inherited Workers, using the spec's primary objective directions. Return all tied best results or the Pareto front in pages of up to 30, without choosing parents or checking task constraints written in prose. Each item has source baseline/worker; baseline has worker_id null. Copy next_cursor unchanged to continue the original snapshot; null means finished. Omit cursor to query current results.",
      parameters: Type.Object({
        cursor: Type.Optional(
          Type.String({
            description:
              "Opaque next_cursor from this tool's previous result. Do not construct it or use a list_workers cursor.",
          }),
        ),
      }),
      async execute(_id, input) {
        const args = input as Record<string, unknown>;
        return output(q.frontier(args.cursor as string | undefined));
      },
    },
  ];
}
