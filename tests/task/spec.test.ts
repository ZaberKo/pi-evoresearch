import { describe, expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { researchSpecDocument } from "../../src/dev/fixture-spec.js";
import { readMetrics } from "../../src/evaluation/metrics.js";
import {
  aggregateResult,
  parseResult,
  validateBaselineResult,
  type MeasuredRun,
} from "../../src/evaluation/result.js";
import { parseTaskText } from "../../src/task/index.js";
import { parseResearchSpec } from "../../src/task/spec.js";
const raw =
  "---\nrepo: /project\nbase_branch: evo-baseline-aaaaaaa\n---\n# Research\nAny language is allowed.\n";
const parse = (data: unknown) =>
  parseResearchSpec(JSON.stringify(data), "/project/research_spec.json");
const spec = (
  data = researchSpecDocument({ score: "max", latency: "min" }, ["note"]),
) => parseTaskText(raw, "/project/research.md", JSON.stringify(data));
describe("spec and measurement schemas", () => {
  it.each([
    [
      "missing direction",
      (d: any) => {
        delete d.directions.loss;
      },
      "directions must declare",
    ],
    [
      "inferred direction",
      (d: any) => {
        d.directions.loss = "lower is better";
      },
      "/directions",
    ],
    [
      "schema identifier",
      (d: any) => {
        d.metrics_schema.$id = "https://example.invalid/measurement";
      },
      'unknown keyword "$id"',
    ],
    [
      "direction for an undeclared key",
      (d: any) => {
        d.directions.other = "max";
      },
      "not a declared primary or auxiliary key",
    ],
    [
      "direction for a non-numeric observation",
      (d: any) => {
        d.metrics_schema.properties.auxiliary.properties.note = {
          type: "string",
        };
        d.result_schema.properties.auxiliary.properties.note = {
          type: "string",
        };
        d.directions.note = "min";
      },
      "requires a numeric auxiliary type",
    ],
    [
      "direction keyword inside a schema",
      (d: any) => {
        d.metrics_schema.properties.primary.properties.loss.direction = "min";
      },
      "unknown keyword",
    ],
    [
      "primary mismatch",
      (d: any) => {
        d.result_schema.properties.primary.properties.other = {
          type: "number",
        };
        d.result_schema.properties.primary.required.push("other");
      },
      "same primary objectives",
    ],
    [
      "optional primary",
      (d: any) => {
        d.metrics_schema.properties.primary.required = [];
      },
      "require every primary objective",
    ],
    [
      "no primary",
      (d: any) => {
        d.metrics_schema.properties.primary.properties = {};
        d.metrics_schema.properties.primary.required = [];
      },
      "at least one primary",
    ],
    [
      "untyped primary",
      (d: any) => {
        d.metrics_schema.properties.primary.properties.loss = {};
      },
      "type:",
    ],
    [
      "missing envelope",
      (d: any) => {
        delete d.metrics_schema.properties.auxiliary;
        d.metrics_schema.required = ["primary"];
      },
      "exactly primary, auxiliary",
    ],
    [
      "incompatible run list",
      (d: any) => {
        d.result_schema.properties.selected_runs = { type: "string" };
      },
      "positive integers",
    ],
    [
      "integer mean",
      (d: any) => {
        d.result_schema.properties.primary.properties.loss.type = "integer";
      },
      "fractional",
    ],
    [
      "unknown keyword",
      (d: any) => {
        d.metrics_schema.typo = 1;
      },
      "unknown keyword",
    ],
    [
      "invalid schema",
      (d: any) => {
        d.metrics_schema.properties.primary.properties.loss.minimum = "one";
      },
      "schema is invalid",
    ],
    [
      "unknown spec field",
      (d: any) => {
        d.schema_version = 1;
      },
      "additional properties",
    ],
    [
      "unequal auxiliary",
      (d: any) => {
        d.result_schema.properties.auxiliary.properties.note = {
          type: "string",
        };
      },
      "same auxiliary",
    ],
    [
      "removed scope field",
      (d: any) => {
        d.scope = { allow: ["**"], deny: [] };
      },
      "additional properties",
    ],
    [
      "removed evaluation field",
      (d: any) => {
        d.evaluation = { command: "python3 model.py" };
      },
      "additional properties",
    ],
    [
      "removed hypervolume field",
      (d: any) => {
        d.hypervolume_reference = { loss: 1 };
      },
      "additional properties",
    ],
    [
      "numeric observation without direction",
      (d: any) => {
        d.metrics_schema.properties.auxiliary.properties.memory = {
          type: ["number", "null"],
        };
        d.result_schema.properties.auxiliary.properties.memory = {
          type: ["number", "null"],
        };
      },
      "for numeric observation memory",
    ],
    [
      "async",
      (d: any) => {
        d.metrics_schema.$async = true;
      },
      'unknown keyword "$async"',
    ],
    [
      "dialect switch",
      (d: any) => {
        d.metrics_schema.$schema = "http://json-schema.org/draft-04/schema#";
      },
      'unknown keyword "$schema"',
    ],
    [
      "misspelled type",
      (d: any) => {
        d.metrics_schema.properties.auxiliary.properties.note = {
          type: "strng",
        };
        d.result_schema.properties.auxiliary.properties.note = {
          type: "string",
        };
      },
      "schema is invalid",
    ],
    [
      "remote reference",
      (d: any) => {
        d.metrics_schema.properties.auxiliary.properties.note = {
          $ref: "https://example.invalid/schema",
        };
        d.result_schema.properties.auxiliary.properties.note = {
          type: "string",
        };
      },
      "references are unsupported",
    ],
  ])("rejects %s with spec path and actionable reason", (_, edit, message) => {
    const data = researchSpecDocument();
    edit(data);
    expect(() => parse(data)).toThrow(message);
    expect(() => parse(data)).toThrow("/project/research_spec.json");
  });
  it("uses actual schema bounds and auxiliary types without coercing strings", () => {
    const data = researchSpecDocument({ score: "max", latency: "min" }, [
      "note",
    ]);
    (data.metrics_schema.properties.primary as any).properties.latency.minimum =
      0;
    (data.metrics_schema.properties.auxiliary as any).properties.note = {
      type: "string",
      enum: ["converged", "unstable"],
    };
    const task = spec(data);
    for (const [value, error] of [
      [{ score: "1", latency: 3 }, "/primary/score"],
      [{ score: 1, latency: -1 }, "/primary/latency"],
    ] as const)
      expect(() =>
        readMetrics(JSON.stringify({ primary: value, auxiliary: {} }), {
          task,
        }),
      ).toThrow(error);
    expect(() =>
      readMetrics(
        '{"primary":{"score":1,"latency":3},"auxiliary":{"note":"invented"}}',
        { task },
      ),
    ).toThrow("enum");
    expect(() =>
      readMetrics('{"primary":{"score":1e400,"latency":3},"auxiliary":{}}', {
        task,
      }),
    ).toThrow("/primary/score");
  });
  it("reads every direction from the directions map, including numeric observations", () => {
    const data = researchSpecDocument(
      { score: "max", latency: "min" },
      ["memory", "epochs", "note"],
      { memory: "min", epochs: "min" },
    );
    (data.metrics_schema.properties.auxiliary as any).properties.epochs = {
      type: "integer",
    };
    (data.result_schema.properties.auxiliary as any).properties.epochs = {
      type: "number",
    };
    data.directions.epochs = "min";
    const task = spec(data);
    expect(task.primary.map((o) => [o.key, o.direction])).toEqual([
      ["score", "max"],
      ["latency", "min"],
    ]);
    expect(task.auxiliary).toEqual([
      { key: "memory", description: "memory", direction: "min" },
      { key: "epochs", description: "epochs", direction: "min" },
      { key: "note", description: "note" },
    ]);
  });
  it("accepts a task that declares no auxiliary observations", () => {
    const data = researchSpecDocument({ loss: "min" });
    expect(
      (data.metrics_schema.properties as any).auxiliary.properties,
    ).toEqual({});
    const task = spec(data);
    expect(task.auxiliary).toEqual([]);
    const research = { task } as any;
    const metrics = readMetrics(
      '{"primary":{"loss":0.5},"auxiliary":{}}',
      research,
    );
    expect(metrics).toEqual({ primary: { loss: 0.5 }, auxiliary: {} });
    expect(
      aggregateResult(task, [
        { number: 1, metrics: { primary: { loss: 0.4 }, auxiliary: {} } },
        { number: 2, metrics: { primary: { loss: 0.6 }, auxiliary: {} } },
      ]),
    ).toEqual({ primary: { loss: 0.5 }, auxiliary: {}, selected_runs: [1, 2] });
    expect(() =>
      readMetrics('{"primary":{"loss":0.5},"auxiliary":{"extra":1}}', research),
    ).toThrow();
  });
  it("keeps negative zero measurements consistent through JSON persistence and aggregation", () => {
    const task = spec(researchSpecDocument({ loss: "min" }, ["note"]));
    const metrics = readMetrics(
      '{"primary":{"loss":-0.0},"auxiliary":{"note":{"value":-0,"samples":[-0,1]}}}',
      { task },
    );
    expect(metrics).toEqual(JSON.parse(JSON.stringify(metrics)));
    const runs = [{ number: 1, metrics }];
    const result = aggregateResult(task, runs);
    expect(parseResult(JSON.stringify(result), task)).toEqual(result);
    const baseline = parseResult(
      '{"primary":{"loss":-0},"auxiliary":{"note":[{"value":-0,"samples":[-0,1]}]},"selected_runs":[1]}',
      task,
    );
    expect(validateBaselineResult(baseline, task, runs)).toEqual(result);
  });
  it("accepts changing contents and empty objects for a required object observation", () => {
    const data = researchSpecDocument({ loss: "min" }, ["details"]);
    const observation = { type: "object", additionalProperties: true };
    data.metrics_schema.properties.auxiliary = {
      type: "object",
      additionalProperties: false,
      properties: { details: observation },
      required: ["details"],
    };
    data.result_schema.properties.auxiliary = {
      type: "object",
      additionalProperties: false,
      properties: { details: { type: "array", items: observation } },
      required: ["details"],
    };
    const task = spec(data);
    const values = [
      { category: "a", count: 2 },
      { samples: [1, 2], nested: { ok: true } },
      {},
    ];
    const runs = values.map((details, index) => ({
      number: index + 1,
      metrics: readMetrics(
        JSON.stringify({ primary: { loss: 1 }, auxiliary: { details } }),
        { task },
      ),
    }));
    const result = aggregateResult(task, runs);
    expect(result.auxiliary.details).toEqual(values);
    expect(parseResult(JSON.stringify(result), task)).toEqual(result);
    for (const details of [undefined, null, [], "unavailable"]) {
      expect(() =>
        readMetrics(
          JSON.stringify({ primary: { loss: 1 }, auxiliary: { details } }),
          { task },
        ),
      ).toThrow("details");
    }
  });
  it("preserves original qualitative values instead of accepting summaries", () => {
    const data = researchSpecDocument({ loss: "min" }, ["note"]);
    (data.metrics_schema.properties.auxiliary as any).properties.note = {
      type: "string",
      enum: ["good", "bad"],
    };
    (data.result_schema.properties.auxiliary as any).properties.note = {
      type: "array",
      items: { type: ["string", "null"] },
    };
    const task = spec(data);
    const measured = ["good", "bad"].map((note, i) => ({
      number: i + 1,
      metrics: readMetrics(
        JSON.stringify({ primary: { loss: i * 2 + 1 }, auxiliary: { note } }),
        { task },
      ),
    }));
    expect(aggregateResult(task, measured).auxiliary.note).toEqual([
      "good",
      "bad",
    ]);
    expect(aggregateResult(task, [measured[0]!]).auxiliary.note).toEqual([
      "good",
    ]);
    expect(() =>
      parseResult(
        '{"primary":{"loss":2},"auxiliary":{"note":"One good, one bad"},"selected_runs":[1,2]}',
        task,
      ),
    ).toThrow("array");
  });
  it("rejects scalar-only result schemas for per-run observations before research starts", () => {
    const data = researchSpecDocument({ loss: "min" }, ["note"]);
    (data.metrics_schema.properties.auxiliary as any).properties.note = {
      type: "string",
    };
    (data.result_schema.properties.auxiliary as any).properties.note = {
      type: "string",
    };
    expect(() => parse(data)).toThrow(
      "must allow a list of original run values",
    );
  });
  it.each([
    [
      "optional numeric",
      (data: any) => {
        data.metrics_schema.properties.auxiliary.required = [];
      },
      "must require numeric observation",
    ],
    [
      "nullable numeric",
      (data: any) => {
        data.metrics_schema.properties.auxiliary.properties.latency.type = [
          "number",
          "null",
        ];
      },
      "must declare only number or integer",
    ],
    [
      "mixed numeric",
      (data: any) => {
        data.metrics_schema.properties.auxiliary.properties.latency.type = [
          "number",
          "string",
        ];
      },
      "must declare only number or integer",
    ],
    [
      "list fallback",
      (data: any) => {
        data.result_schema.properties.auxiliary.properties.latency.type = [
          "number",
          "array",
        ];
      },
      "must declare type number",
    ],
  ])("rejects %s before research starts", (_, edit, error) => {
    const data = researchSpecDocument({ loss: "min" }, ["latency"], {
      latency: "min",
    });
    edit(data);
    expect(() => parse(data)).toThrow(error);
  });
  it.each([
    { anyOf: [{ type: "number" }] },
    { oneOf: [{ type: "integer" }, { type: "null" }] },
    { allOf: [{ type: "number" }] },
    { anyOf: [{ allOf: [{ type: "integer" }] }, { type: "null" }] },
  ])("rejects numeric observations hidden in combinations: %j", (schema) => {
    const data = researchSpecDocument({ loss: "min" }, ["latency"]);
    (data.metrics_schema.properties.auxiliary as any).properties.latency =
      schema;
    expect(() => parse(data)).toThrow(
      "metrics_schema auxiliary.latency must declare its numeric type directly",
    );
  });
  it.each([
    { required: true, nullable: false },
    { required: true, nullable: true },
    { required: false, nullable: false },
    { required: false, nullable: true },
  ])(
    "distinguishes omitted and null observations with required=$required, nullable=$nullable",
    ({ required, nullable }) => {
      const data = researchSpecDocument({ loss: "min" }, ["note"]);
      const observation = { type: nullable ? ["string", "null"] : "string" };
      (data.metrics_schema.properties.auxiliary as any).properties.note =
        observation;
      (data.metrics_schema.properties.auxiliary as any).required = required
        ? ["note"]
        : [];
      (data.result_schema.properties.auxiliary as any).properties.note = {
        type: "array",
        items:
          !required && !nullable
            ? { anyOf: [observation, { type: "null" }] }
            : observation,
      };
      const task = spec(data);
      for (const note of ["", null, undefined]) {
        const encoded = JSON.stringify({
          primary: { loss: 0 },
          auxiliary: { note },
        });
        const accepted =
          note === undefined ? !required : note !== null || nullable;
        if (!accepted) {
          expect(() => readMetrics(encoded, { task })).toThrow("note");
          continue;
        }
        const result = aggregateResult(task, [
          { number: 1, metrics: readMetrics(encoded, { task }) },
        ]);
        expect(result.auxiliary.note).toEqual([note ?? null]);
        expect(parseResult(JSON.stringify(result), task)).toEqual(result);
        expect(() =>
          parseResult(
            JSON.stringify({ ...result, auxiliary: { note: null } }),
            task,
          ),
        ).toThrow("note");
      }
    },
  );
  it("keeps nullable object observations with numeric contents as lists", () => {
    const data = researchSpecDocument({ loss: "min" }, ["details"]);
    const observation = {
      anyOf: [
        {
          type: "object",
          additionalProperties: { type: "number" },
        },
        { type: "null" },
      ],
    };
    (data.metrics_schema.properties.auxiliary as any).properties.details =
      observation;
    (data.metrics_schema.properties.auxiliary as any).required = ["details"];
    (data.result_schema.properties.auxiliary as any).properties.details = {
      type: "array",
      items: observation,
    };
    const task = spec(data);
    const values: Array<Record<string, number> | null> = [
      { score: 2 },
      {},
      null,
    ];
    const result = aggregateResult(
      task,
      values.map((details, i) => ({
        number: i + 1,
        metrics: { primary: { loss: 1 }, auxiliary: { details } },
      })),
    );
    expect(result.auxiliary.details).toEqual([{ score: 2 }, {}, null]);
    expect(task.auxiliary[0]).not.toHaveProperty("direction");
  });
  it.each([undefined, null, "1", [], {}])(
    "rejects missing, null and non-numeric primary measurements: %j",
    (loss) => {
      const task = spec(researchSpecDocument({ loss: "min" }));
      const metrics = { primary: { loss }, auxiliary: {} };
      expect(() => readMetrics(JSON.stringify(metrics), { task })).toThrow(
        "loss",
      );
      expect(() =>
        aggregateResult(task, [{ number: 1, metrics } as MeasuredRun]),
      ).toThrow("loss");
    },
  );
  it("averages declared integer observations and rejects missing or null numeric measurements", () => {
    const data = researchSpecDocument({ loss: "min" }, ["epochs"], {
      epochs: "min",
    });
    (data.metrics_schema.properties.auxiliary as any).properties.epochs = {
      type: "integer",
    };
    const task = spec(data);
    const runs = [1, 2].map((epochs) => ({
      number: epochs,
      metrics: { primary: { loss: 1 }, auxiliary: { epochs } },
    }));
    expect(aggregateResult(task, runs).auxiliary.epochs).toBe(1.5);
    for (const value of [undefined, null]) {
      const metrics = { primary: { loss: 1 }, auxiliary: { epochs: value } };
      expect(() => readMetrics(JSON.stringify(metrics), { task })).toThrow(
        "epochs",
      );
      expect(() =>
        aggregateResult(task, [...runs, { number: 3, metrics } as any]),
      ).toThrow("epochs");
    }
  });
  it("validates the shipped preparation example for numeric, missing and nested run observations", async () => {
    const document = JSON.parse(
      await readFile(
        new URL(
          "../../skills/prepare-evoresearch/assets/research_spec_example.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const task = spec(document);
    const runs: MeasuredRun[] = [
      {
        number: 1,
        metrics: {
          primary: { accuracy: 0.8, fid: 10 },
          auxiliary: {
            latency_ms: 5,
            weakest_class: "cat",
            per_class_accuracy: { cat: 0.6, dog: 1 },
            evaluation_note: "Low recognition for cat samples",
            sampling_warnings: {
              repeated_samples: { count: 2, sample_ids: [4, 9] },
            },
          },
        },
      },
      {
        number: 3,
        metrics: {
          primary: { accuracy: 0.9, fid: 8 },
          auxiliary: {
            latency_ms: 7,
            weakest_class: "dog",
            per_class_accuracy: { dog: 0.9 },
            evaluation_note: null,
            sampling_warnings: {},
          },
        },
      },
      {
        number: 5,
        metrics: {
          primary: { accuracy: 0.9, fid: 8 },
          auxiliary: {
            latency_ms: 9,
            weakest_class: "bird",
            per_class_accuracy: { bird: 0.9 },
            sampling_warnings: {
              fallback_sampler: { reason: "preferred kernel unavailable" },
            },
          },
        },
      },
    ];
    const result = aggregateResult(task, runs);
    expect(result.auxiliary).toEqual({
      latency_ms: 7,
      weakest_class: ["cat", "dog", "bird"],
      per_class_accuracy: [{ cat: 0.6, dog: 1 }, { dog: 0.9 }, { bird: 0.9 }],
      evaluation_note: ["Low recognition for cat samples", null, null],
      sampling_warnings: [
        { repeated_samples: { count: 2, sample_ids: [4, 9] } },
        {},
        { fallback_sampler: { reason: "preferred kernel unavailable" } },
      ],
    });
    expect(aggregateResult(task, [runs[0]!]).auxiliary.weakest_class).toEqual([
      "cat",
    ]);
    expect(parseResult(JSON.stringify(result), task)).toEqual(result);
    expect(
      validateBaselineResult(
        parseResult(JSON.stringify(result), task),
        task,
        runs,
      ),
    ).toEqual(result);
    expect(
      aggregateResult(task, [runs[1]!]).auxiliary.sampling_warnings,
    ).toEqual([{}]);
    for (const value of [undefined, null, []]) {
      const invalid = structuredClone(runs[0]!);
      if (value === undefined)
        delete invalid.metrics.auxiliary.sampling_warnings;
      else invalid.metrics.auxiliary.sampling_warnings = value;
      expect(() => aggregateResult(task, [invalid])).toThrow(
        "sampling_warnings",
      );
    }
    const missingLatency = structuredClone(runs[0]!);
    delete missingLatency.metrics.auxiliary.latency_ms;
    expect(() => aggregateResult(task, [missingLatency])).toThrow();
    missingLatency.metrics.auxiliary.latency_ms = null;
    expect(() => aggregateResult(task, [missingLatency])).toThrow();
  });
  it("checks result constraints again after recomputing the authoritative mean", () => {
    const data = researchSpecDocument();
    (data.result_schema.properties.primary as any).properties.loss.maximum = 1;
    const task = spec(data);
    expect(() =>
      aggregateResult(task, [
        {
          number: 1,
          metrics: { primary: { loss: 1.0000000000005 }, auxiliary: {} },
        },
      ]),
    ).toThrow("maximum");
  });
  it("rejects the schema validator's reserved metric key at preparation time", () => {
    const data = researchSpecDocument(
      Object.fromEntries([["__proto__", "min" as const]]),
    );
    expect(() => parse(data)).toThrow("Reserved metric key __proto__");
  });
  it.each(["toString", "constructor", "__proto__"])(
    "rejects the prototype-named schema keyword %s with its location",
    (key) => {
      const data = researchSpecDocument();
      const definition = (data.metrics_schema.properties.primary as any)
        .properties.loss;
      Object.defineProperty(definition, key, { value: {}, enumerable: true });
      expect(() => parse(data)).toThrow(
        `unknown keyword "${key}" at /properties/primary/properties/loss/${key}`,
      );
    },
  );
  it.each(["toString", "constructor", "__proto__"])(
    "rejects the prototype-named observation key %s",
    (key) => {
      const data = researchSpecDocument({ score: "max" }, [key]);
      for (const schema of [data.metrics_schema, data.result_schema])
        (schema.properties.auxiliary as any).properties[key] = {
          type: "string",
        };
      expect(() => spec(data)).toThrow("choose another output key");
    },
  );
  it.each([
    [
      "metrics_schema",
      (schema: any) => {
        schema.required = 1;
      },
      "/required",
    ],
    [
      "result_schema",
      (schema: any) => {
        schema.properties.selected_runs = null;
      },
      "/properties/selected_runs",
    ],
  ])("reports malformed %s with a schema location", (name, edit, location) => {
    const data = researchSpecDocument();
    edit(data[name as "metrics_schema" | "result_schema"]);
    expect(() => parse(data)).toThrow(name);
    expect(() => parse(data)).toThrow(location);
    expect(() => parse(data)).not.toThrow(
      /Cannot read properties|not iterable/,
    );
  });
  it("compiles each task's schemas independently", () => {
    const a = researchSpecDocument(),
      b = researchSpecDocument();
    (b.metrics_schema.properties.primary as any).properties.loss.minimum = 5;
    const first = spec(a),
      second = spec(b),
      measured = '{"primary":{"loss":1},"auxiliary":{}}';
    expect(readMetrics(measured, { task: first }).primary.loss).toBe(1);
    expect(() => readMetrics(measured, { task: second })).toThrow("minimum");
  });
});
