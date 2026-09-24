import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Queries } from "../store/queries.js";
import type { ListFilters, ListSort } from "../protocol/index.js";
const output = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  details: value,
});
export function queryTools(q: Queries): ToolDefinition[] {
  return [
    {
      name: "list_completed_workers",
      label: "List completed workers",
      description:
        'List only successfully completed Workers with final results in this Research, excluding baseline, running and failed Workers. Returns compact worker_id, description, result plus total_workers and next_cursor. Filters are MongoDB-style JSON conditions against result only. Fields: primary.*, auxiliary.* (dot paths), selected_runs. Operators: $eq/$ne/$lt/$lte/$gt/$gte/$in/$nin/$exists/$all/$size and $and/$or/$nor/$not; multiple fields imply AND. Example: {"primary.loss":{"$lt":0.2}}. Use scalar comparisons or array operators; whole-object equality is not supported. Read assignment/report files via get_worker before choosing a parent; description is only a brief proposal label. Copy next_cursor unchanged into cursor with the same filters and sort for the next page of the original snapshot; null means finished. Omit cursor to query current results.',
      parameters: Type.Object({
        filters: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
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
        "Get current details of one Worker in any status: description, ancestor_ids (Worker IDs only, oldest first, direct parent last), parent_commit/current_commit, absolute worktree/experiment/assignment/report paths, final result, latest_run and last_error. Read Markdown files yourself; contents and full run/review histories are not included. current_commit is observed Git HEAD, null when unavailable; it excludes uncommitted changes. result is null before completion. last_error may describe an already repaired problem; status is authoritative. This query has no pagination or historical mode.",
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
        "Compare the prepared baseline and completed Workers using the spec's primary objective directions. Return all tied best results or the Pareto front in pages of up to 30, without choosing parents or checking task constraints written in prose. Each item has source baseline/worker; baseline has worker_id null. Copy next_cursor unchanged to continue the original snapshot; null means finished. Omit cursor to query current results.",
      parameters: Type.Object({
        cursor: Type.Optional(
          Type.String({
            description:
              "Opaque next_cursor from this tool's previous result. Do not construct it or use a list_completed_workers cursor.",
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
