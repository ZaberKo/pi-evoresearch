import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Queries } from "../store/queries.js";
import { WORKER_STATUSES } from "../protocol/index.js";
import type { ListFilters, ListSort } from "../protocol/index.js";
const output = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  details: value,
});
export function queryTools(q: Queries): ToolDefinition[] {
  return [
    {
      name: "list_workers",
      label: "List workers",
      description:
        "Search this research in SQLite by worker state, ancestry, assignment text and primary metrics. Optional cursor freezes pagination to one history sequence.",
      parameters: Type.Object({
        filters: Type.Optional(
          Type.Object(
            {
              status: Type.Optional(
                Type.Array(
                  Type.Union(
                    WORKER_STATUSES.map((value) => Type.Literal(value)),
                  ),
                ),
              ),
              parent_worker_id: Type.Optional(
                Type.Union([Type.String(), Type.Null()]),
              ),
              ancestor_worker_id: Type.Optional(Type.String()),
              text: Type.Optional(Type.String()),
              primary: Type.Optional(
                Type.Array(
                  Type.Object(
                    {
                      key: Type.String(),
                      op: Type.Union(
                        ["lt", "lte", "eq", "gte", "gt"].map((value) =>
                          Type.Literal(value),
                        ),
                      ),
                      value: Type.Number(),
                    },
                    { additionalProperties: false },
                  ),
                ),
              ),
            },
            { additionalProperties: false },
          ),
        ),
        sort: Type.Optional(
          Type.Object(
            {
              field: Type.Union(
                ["created_at", "completed_at", "primary"].map((value) =>
                  Type.Literal(value),
                ),
              ),
              key: Type.Optional(Type.String()),
              direction: Type.Optional(
                Type.Union([Type.Literal("asc"), Type.Literal("desc")]),
              ),
            },
            { additionalProperties: false },
          ),
        ),
        limit: Type.Optional(
          Type.Integer({
            minimum: 1,
            maximum: 100,
            description: "Maximum workers per page; defaults to 30.",
          }),
        ),
        cursor: Type.Optional(Type.String()),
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
        "Read one worker with its assignment, ancestry, metrics, review/execution records and Git/file evidence references. as_of is an optional history sequence.",
      parameters: Type.Object({
        worker_id: Type.String(),
        as_of: Type.Optional(Type.Number()),
        cursor: Type.Optional(Type.String()),
      }),
      async execute(_id, input) {
        const args = input as Record<string, unknown>;
        return output(
          q.get(
            args.worker_id as string,
            args.as_of as number | undefined,
            args.cursor as string | undefined,
          ),
        );
      },
    },
    {
      name: "get_result_frontier",
      label: "Result frontier",
      description:
        "Compare the prepared baseline and completed Workers: return all tied best results or the full Pareto front, paginated without choosing parents. Each item has source baseline/worker; baseline has worker_id null.",
      parameters: Type.Object({ cursor: Type.Optional(Type.String()) }),
      async execute(_id, input) {
        const args = input as Record<string, unknown>;
        return output(q.frontier(args.cursor as string | undefined));
      },
    },
  ];
}
