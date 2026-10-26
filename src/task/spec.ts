import path from "node:path";
import { Compile, type Validator } from "typebox/compile";
import type { Objective, Observation, TaskSpec } from "../protocol/index.js";

type Schema = Record<string, any>;
type Direction = "min" | "max";
const object = (
  properties: Schema,
  required = Object.keys(properties),
): Schema => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});
const researchSpecSchema = object({
  directions: {
    type: "object",
    additionalProperties: { type: "string", enum: ["min", "max"] },
  },
  metrics_schema: { type: "object" },
  result_schema: { type: "object" },
});

const isSchema = (value: unknown): value is Schema =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isCount = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isFinite = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value);
const TYPES = new Set([
  "object",
  "array",
  "string",
  "number",
  "integer",
  "boolean",
  "null",
]);
/**
 * Accepted JSON Schema vocabulary. Measurement schemas describe shape and
 * types; references, dialect switches, formats, defaults and custom keywords
 * are rejected so a typo cannot silently turn a schema vacuous.
 */
const KEYWORDS: Record<string, (value: unknown) => boolean> = {
  type: (v) =>
    typeof v === "string"
      ? TYPES.has(v)
      : Array.isArray(v) &&
        v.length > 0 &&
        v.every((t) => typeof t === "string" && TYPES.has(t)),
  properties: isSchema,
  required: (v) => Array.isArray(v) && v.every((s) => typeof s === "string"),
  additionalProperties: (v) => typeof v === "boolean" || isSchema(v),
  items: isSchema,
  enum: (v) => Array.isArray(v) && v.length > 0,
  const: () => true,
  minimum: isFinite,
  maximum: isFinite,
  exclusiveMinimum: isFinite,
  exclusiveMaximum: isFinite,
  multipleOf: (v) => isFinite(v) && (v as number) > 0,
  minItems: isCount,
  maxItems: isCount,
  minLength: isCount,
  maxLength: isCount,
  minProperties: isCount,
  maxProperties: isCount,
  uniqueItems: (v) => typeof v === "boolean",
  pattern: (v) => {
    if (typeof v !== "string") return false;
    try {
      new RegExp(v, "u");
      return true;
    } catch {
      return false;
    }
  },
  anyOf: (v) => Array.isArray(v) && v.length > 0 && v.every(isSchema),
  oneOf: (v) => Array.isArray(v) && v.length > 0 && v.every(isSchema),
  allOf: (v) => Array.isArray(v) && v.length > 0 && v.every(isSchema),
  not: isSchema,
  title: (v) => typeof v === "string",
  description: (v) => typeof v === "string",
};
function checkVocabulary(schema: unknown, at: string): void {
  if (!isSchema(schema))
    throw new Error(`schema is invalid: ${at || "/"} must be an object`);
  for (const [keyword, value] of Object.entries(schema)) {
    const here = `${at}/${keyword}`;
    if (keyword === "$ref")
      throw new Error(
        `${here}: references are unsupported; inline the definition`,
      );
    if (!Object.hasOwn(KEYWORDS, keyword))
      throw new Error(`unknown keyword "${keyword}" at ${here}`);
    const accepts = KEYWORDS[keyword]!;
    if (!accepts(value))
      throw new Error(`schema is invalid: ${here} has an unsupported value`);
    if (keyword === "properties")
      for (const [name, sub] of Object.entries(value as Schema))
        checkVocabulary(sub, `${here}/${name}`);
    else if (
      ["items", "not"].includes(keyword) ||
      (keyword === "additionalProperties" && isSchema(value))
    )
      checkVocabulary(value, here);
    else if (["anyOf", "oneOf", "allOf"].includes(keyword))
      (value as unknown[]).forEach((sub, i) =>
        checkVocabulary(sub, `${here}/${i}`),
      );
  }
}

/** Strict vocabulary check, then exact validation without coercion or defaults. */
function validator(schema: Schema): Validator {
  checkVocabulary(schema, "");
  return Compile(schema);
}
const validateResearchSpec = validator(researchSpecSchema);
function check(validate: Validator, value: unknown, label: string): void {
  const errors = validate.Errors(value);
  if (errors.length)
    throw new Error(
      label +
        ": " +
        errors
          .map(
            (error) =>
              `${error.instancePath || "/"} [${error.keyword}] ${error.message} (${JSON.stringify(error.params)})`,
          )
          .join("; "),
    );
}
const validators = new WeakMap<
  object,
  { metrics: Validator; result: Validator }
>();
export function validateMeasurement(
  value: unknown,
  task: TaskSpec,
  kind: "metrics" | "result",
): void {
  let cached = validators.get(task.spec);
  if (!cached) {
    cached = {
      metrics: validator(task.spec.metrics_schema),
      result: validator(task.spec.result_schema),
    };
    validators.set(task.spec, cached);
  }
  check(cached[kind], value, `${kind}.json (schema: ${task.spec.path})`);
}
export function researchSpecPath(file: string): string {
  const parsed = path.parse(path.resolve(file));
  return path.join(parsed.dir, parsed.name + "_spec.json");
}
const sameKeys = (a: string[], b: string[]) =>
  JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const declaredTypes = (definition: Schema | undefined): string[] =>
  definition === undefined
    ? []
    : Array.isArray(definition.type)
      ? definition.type
      : typeof definition.type === "string"
        ? [definition.type]
        : [];
function isNumeric(definition: Schema | undefined): boolean {
  const types = declaredTypes(definition);
  if (types.length)
    return types.some((type) => type === "number" || type === "integer");
  // Inspect only this value's alternatives, not nested properties or items.
  return ["anyOf", "oneOf", "allOf"].some((keyword) =>
    definition?.[keyword]?.some((branch: Schema) => isNumeric(branch)),
  );
}

/** Check representation support, leaving detailed value constraints to the validator. */
function permitsType(schema: Schema, type: string): boolean {
  const types = declaredTypes(schema);
  if (types.length && !types.includes(type)) return false;
  if (
    schema.anyOf &&
    !schema.anyOf.some((branch: Schema) => permitsType(branch, type))
  )
    return false;
  if (
    schema.oneOf &&
    !schema.oneOf.some((branch: Schema) => permitsType(branch, type))
  )
    return false;
  if (
    schema.allOf &&
    !schema.allOf.every((branch: Schema) => permitsType(branch, type))
  )
    return false;
  return true;
}

/** Fixed envelope, freely authored field schemas. Never read prose. */
function metricProperties(
  schema: Schema,
  name: "metrics_schema" | "result_schema",
): { primary: Schema; auxiliary: Schema } {
  const envelope =
    name === "result_schema"
      ? ["primary", "auxiliary", "selected_runs"]
      : ["primary", "auxiliary"];
  if (
    schema.type !== "object" ||
    schema.additionalProperties !== false ||
    !sameKeys(Object.keys(schema.properties ?? {}), envelope) ||
    !sameKeys(schema.required ?? [], envelope)
  )
    throw new Error(
      `${name} must require exactly ${envelope.join(", ")} and set additionalProperties: false`,
    );
  if (name === "result_schema") {
    const runs = schema.properties.selected_runs;
    if (
      runs.type !== "array" ||
      runs.items?.type !== "integer" ||
      !(runs.items.minimum >= 1) ||
      !(runs.minItems >= 1) ||
      runs.uniqueItems !== true
    )
      throw new Error(
        "result_schema selected_runs must declare a nonempty array of unique positive integers (type: array, minItems: 1, uniqueItems: true, items: {type: integer, minimum: 1})",
      );
  }
  for (const group of ["primary", "auxiliary"]) {
    const sub = schema.properties[group];
    if (
      !sub ||
      sub.type !== "object" ||
      sub.additionalProperties !== false ||
      !sub.properties ||
      typeof sub.properties !== "object" ||
      Array.isArray(sub.properties)
    )
      throw new Error(
        `${name}/properties/${group} must declare object properties and additionalProperties: false`,
      );
  }
  const { primary, auxiliary } = schema.properties;
  const keys = Object.keys(primary.properties);
  if (!keys.length)
    throw new Error(`${name} must declare at least one primary objective`);
  if (!sameKeys(primary.required ?? [], keys))
    throw new Error(`${name} must require every primary objective`);
  const allowed =
    name === "metrics_schema" ? ["number", "integer"] : ["number"];
  for (const [key, definition] of Object.entries(primary.properties) as [
    string,
    Schema,
  ][])
    if (!definition || !allowed.includes(definition.type))
      throw new Error(
        `${name} primary.${key} must declare type: ${name === "metrics_schema" ? "number or integer" : "number (means may be fractional)"}`,
      );
  return { primary: primary.properties, auxiliary: auxiliary.properties };
}
export function parseResearchSpec(raw: string, file: string) {
  try {
    const data = JSON.parse(raw);
    check(validateResearchSpec, data, "spec");
    // The validator reads fields with ordinary property access, so keys that
    // exist on Object.prototype would be confused with inherited members.
    for (const key of [
      ...Object.keys(data.metrics_schema.properties?.primary?.properties ?? {}),
      ...Object.keys(
        data.metrics_schema.properties?.auxiliary?.properties ?? {},
      ),
      ...Object.keys(data.directions),
    ])
      if (key in Object.prototype)
        throw new Error(
          `Reserved metric key ${key} is unsupported by the schema validator; choose another output key.`,
        );
    // Validate schema syntax before inspecting our fixed envelope. Malformed
    // properties/required declarations should produce a schema path, not a TypeError.
    for (const name of ["metrics_schema", "result_schema"] as const) {
      try {
        validator(data[name]);
      } catch (error) {
        throw new Error(`${name}: ${(error as Error).message}`, {
          cause: error,
        });
      }
    }
    const metrics = metricProperties(data.metrics_schema, "metrics_schema");
    const result = metricProperties(data.result_schema, "result_schema");
    const keys = Object.keys(metrics.primary);
    if (
      !sameKeys(Object.keys(result.primary), keys) ||
      !sameKeys(data.result_schema.properties.primary.required ?? [], keys)
    )
      throw new Error(
        "result_schema must declare the same primary objectives as metrics_schema",
      );
    if (
      !sameKeys(Object.keys(metrics.auxiliary), Object.keys(result.auxiliary))
    )
      throw new Error(
        "metrics_schema and result_schema must declare the same auxiliary keys",
      );
    if (keys.some((key) => Object.hasOwn(metrics.auxiliary, key)))
      throw new Error("Primary and auxiliary keys must be distinct");
    const directions = data.directions as Record<string, Direction>;
    for (const key of keys)
      if (!Object.hasOwn(directions, key))
        throw new Error(
          `directions must declare "min" or "max" for primary objective ${key}`,
        );
    for (const [key, definition] of Object.entries(metrics.auxiliary)) {
      if (!isNumeric(definition)) continue;
      if (!declaredTypes(definition).length)
        throw new Error(
          `metrics_schema auxiliary.${key} must declare its numeric type directly (type: number or integer), not only inside schema combinations`,
        );
      if (!Object.hasOwn(directions, key))
        throw new Error(
          `directions must declare "min" or "max" for numeric observation ${key}`,
        );
    }
    for (const key of Object.keys(directions)) {
      if (Object.hasOwn(metrics.primary, key)) continue;
      if (!Object.hasOwn(metrics.auxiliary, key))
        throw new Error(
          `directions.${key} is not a declared primary or auxiliary key`,
        );
      if (!isNumeric(metrics.auxiliary[key]))
        throw new Error(
          `directions.${key} requires a numeric auxiliary type (number or integer) in metrics_schema`,
        );
    }
    const requiredAuxiliary =
      data.metrics_schema.properties.auxiliary.required ?? [];
    for (const [key, definition] of Object.entries(metrics.auxiliary)) {
      if (isNumeric(definition)) {
        if (!requiredAuxiliary.includes(key))
          throw new Error(
            `metrics_schema must require numeric observation ${key}`,
          );
        if (
          declaredTypes(definition).some(
            (type) => type !== "number" && type !== "integer",
          )
        )
          throw new Error(
            `metrics_schema auxiliary.${key} must declare only number or integer, without null`,
          );
        if (result.auxiliary[key].type !== "number")
          throw new Error(
            `result_schema auxiliary.${key} must declare type number for its mean`,
          );
      } else if (!permitsType(result.auxiliary[key], "array")) {
        throw new Error(
          `result_schema auxiliary.${key} must allow a list of original run values (missing values use null)`,
        );
      }
    }
    const primary: Objective[] = keys.map((key) => ({
      key,
      direction: directions[key]!,
      description: metrics.primary[key].description ?? key,
    }));
    const auxiliary: Observation[] = Object.keys(metrics.auxiliary).map(
      (key) => ({
        key,
        description: metrics.auxiliary[key]?.description ?? key,
        ...(Object.hasOwn(directions, key)
          ? { direction: directions[key]! }
          : {}),
      }),
    );
    return {
      primary,
      auxiliary,
      metrics_schema: data.metrics_schema as Schema,
      result_schema: data.result_schema as Schema,
    };
  } catch (error) {
    throw new Error(
      `Invalid research spec ${file}: ${(error as Error).message}`,
      { cause: error },
    );
  }
}
