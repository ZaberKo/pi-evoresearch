import type { TaskSpec } from "../protocol/index.js";

/** Synthetic contracts for development fixtures and tests, never inferred from task prose. */
export function researchSpecDocument(
  objectives: Record<string, "min" | "max"> = { loss: "min" },
  auxiliary: string[] = [],
  auxiliaryDirections: Record<string, "min" | "max"> = {},
) {
  const object = (
    properties: Record<string, unknown>,
    required = Object.keys(properties),
  ) => ({ type: "object", properties, required, additionalProperties: false });
  const groups = () => ({
    primary: object(
      Object.fromEntries(
        Object.keys(objectives).map((key) => [key, { type: "number" }]),
      ),
    ),
    auxiliary: object(
      Object.fromEntries(
        auxiliary.map((key) => [
          key,
          key in auxiliaryDirections ? { type: "number" } : {},
        ]),
      ),
      [],
    ),
  });
  return {
    directions: { ...objectives, ...auxiliaryDirections },
    metrics_schema: object(groups()),
    result_schema: object({
      ...groups(),
      selected_runs: {
        type: "array",
        minItems: 1,
        uniqueItems: true,
        items: {
          type: "integer",
          minimum: 1,
          maximum: Number.MAX_SAFE_INTEGER,
        },
      },
    }),
  };
}
export function researchSpecFixture(
  objectives: Record<string, "min" | "max"> = { loss: "min" },
  auxiliary: string[] = [],
): TaskSpec["spec"] {
  const document = researchSpecDocument(objectives, auxiliary);
  return {
    path: "/fixture/research_spec.json",
    raw: JSON.stringify(document),
    metrics_schema: document.metrics_schema,
    result_schema: document.result_schema,
  };
}
