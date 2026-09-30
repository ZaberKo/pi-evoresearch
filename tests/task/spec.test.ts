import { describe, expect, it } from "vitest";
import {
  researchSpecDocument,
  researchSpecFixture,
} from "../../src/dev/fixture-spec.js";
import { parseResearchSpec } from "../../src/task/spec.js";
import { readMetrics } from "../../src/evaluation/metrics.js";
import { parseResult, aggregateResult } from "../../src/evaluation/result.js";
import { parseTaskText } from "../../src/task/index.js";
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
      { memory: "min" },
    );
    (data.metrics_schema.properties.auxiliary as any).properties.epochs = {
      type: ["integer", "null"],
    };
    (data.result_schema.properties.auxiliary as any).properties.epochs = {
      type: ["number", "null"],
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
      aggregateResult(
        parseResult(
          '{"primary":{"loss":0.5},"auxiliary":{},"selected_runs":[1,2]}',
          task,
        ),
        task,
        [
          { number: 1, metrics: { primary: { loss: 0.4 }, auxiliary: {} } },
          { number: 2, metrics: { primary: { loss: 0.6 }, auxiliary: {} } },
        ],
      ),
    ).toEqual({ primary: { loss: 0.5 }, auxiliary: {}, selected_runs: [1, 2] });
    expect(() =>
      readMetrics('{"primary":{"loss":0.5},"auxiliary":{"extra":1}}', research),
    ).toThrow();
  });
  it("validates a different result representation for qualitative repeated observations", () => {
    const data = researchSpecDocument({ loss: "min" }, ["note"]);
    (data.metrics_schema.properties.auxiliary as any).properties.note = {
      type: "string",
      enum: ["good", "bad"],
    };
    (data.result_schema.properties.auxiliary as any).properties.note = {
      type: "string",
    };
    const task = spec(data);
    const result = parseResult(
      '{"primary":{"loss":2},"auxiliary":{"note":"One good, one bad"},"selected_runs":[1,2]}',
      task,
    );
    const measured = ["good", "bad"].map((note, i) => ({
      number: i + 1,
      metrics: readMetrics(
        JSON.stringify({ primary: { loss: i * 2 + 1 }, auxiliary: { note } }),
        { task },
      ),
    }));
    expect(aggregateResult(result, task, measured).auxiliary.note).toBe(
      "One good, one bad",
    );
    expect(() =>
      aggregateResult(
        { ...result, selected_runs: [1], primary: { loss: 1 } },
        task,
        [measured[0]!],
      ),
    ).toThrow("single selected run");
  });
  it("checks result constraints again after recomputing the authoritative mean", () => {
    const data = researchSpecDocument();
    (data.result_schema.properties.primary as any).properties.loss.maximum = 1;
    const task = spec(data);
    const result = parseResult(
      '{"primary":{"loss":1},"auxiliary":{},"selected_runs":[1]}',
      task,
    );
    expect(() =>
      aggregateResult(result, task, [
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
