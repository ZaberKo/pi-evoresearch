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
  const groups = (result = false) => ({
    primary: object(
      Object.fromEntries(
        Object.keys(objectives).map((key) => [key, { type: "number" }]),
      ),
    ),
    auxiliary: object(
      Object.fromEntries(
        auxiliary.map((key) => [
          key,
          key in auxiliaryDirections
            ? { type: "number" }
            : result
              ? { type: "array", items: {} }
              : {},
        ]),
      ),
      result
        ? auxiliary
        : auxiliary.filter((key) => key in auxiliaryDirections),
    ),
  });
  return {
    directions: { ...objectives, ...auxiliaryDirections },
    metrics_schema: object(groups()),
    result_schema: object({
      ...groups(true),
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
  auxiliaryDirections: Record<string, "min" | "max"> = {},
): TaskSpec["spec"] {
  const document = researchSpecDocument(
    objectives,
    auxiliary,
    auxiliaryDirections,
  );
  return {
    path: "/fixture/research_spec.json",
    raw: JSON.stringify(document),
    metrics_schema: document.metrics_schema,
    result_schema: document.result_schema,
  };
}

/** Valid frozen documents for synthetic Research fixtures. Not used by production start. */
export function researchFixtureDocuments(
  task: Omit<Partial<TaskSpec>, "primary" | "auxiliary"> & {
    primary?: Array<{
      key: string;
      direction: "min" | "max";
      description?: string;
    }>;
    auxiliary?: Array<{
      key: string;
      direction?: "min" | "max";
      description?: string;
    }>;
  } = {},
) {
  const repo = task.repo ?? "/fixture";
  const file = task.path ?? repo + "/research.md";
  const primary = task.primary?.length
    ? task.primary
    : [{ key: "loss", direction: "min" as const, description: "Loss" }];
  const auxiliary = task.auxiliary ?? [];
  const document = researchSpecDocument(
    Object.fromEntries(primary.map((o) => [o.key, o.direction])),
    auxiliary.map((o) => o.key),
    Object.fromEntries(
      auxiliary.filter((o) => o.direction).map((o) => [o.key, o.direction!]),
    ),
  );
  for (const group of ["primary", "auxiliary"] as const) {
    const observations = group === "primary" ? primary : auxiliary;
    for (const o of observations) {
      (
        (
          document.metrics_schema.properties[group] as {
            properties: Record<string, Record<string, unknown>>;
          }
        ).properties[o.key] as Record<string, unknown>
      ).description = o.description ?? o.key;
      (
        (
          document.result_schema.properties[group] as {
            properties: Record<string, Record<string, unknown>>;
          }
        ).properties[o.key] as Record<string, unknown>
      ).description = o.description ?? o.key;
    }
  }
  const content = task.raw?.startsWith("---\n")
    ? task.raw
    : "---\nrepo: " +
      JSON.stringify(repo) +
      "\ntitle: " +
      JSON.stringify(task.title ?? "Fixture") +
      "\nbase_branch: " +
      (task.base_branch ?? "evo-baseline-aaaaaaa") +
      "\n" +
      Object.entries(task.limits ?? {})
        .map(([key, value]) => key + ": " + JSON.stringify(value))
        .join("\n") +
      "\n---\n# " +
      (task.title ?? "Fixture") +
      "\n## Goal\n" +
      "Measure the declared objectives." +
      "\n" +
      (task.raw ?? "") +
      "\n";
  return {
    research_instructions: { file_path: file, content },
    research_specification: {
      file_path: task.spec?.path ?? file.replace(/\.md$/i, "_spec.json"),
      content:
        task.spec?.raw && task.spec.raw !== "{}"
          ? task.spec.raw
          : JSON.stringify(document),
    },
  };
}
