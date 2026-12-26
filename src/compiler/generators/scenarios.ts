import type { IRDocument, IRModel, IRObjectSchema, IRSchema } from "../ir/types";
import { collectNamedSchemas, type NamedSchema } from "./naming";
import { MAX_SCHEMA_DEPTH } from "../limits";

export type ScenarioCategory =
  | "valid-full"
  | "valid-minimal"
  | "missing-required"
  | "wrong-type"
  | "non-integer"
  | "invalid-email"
  | "below-minimum"
  | "above-maximum"
  | "too-short"
  | "too-long"
  | "invalid-enum"
  | "too-few-items"
  | "too-many-items"
  | "unknown-property";

export interface ScenarioTarget {
  kind: "request" | "parameters" | "response";
  status?: number;
}

export interface TestScenario {
  id: string;
  endpoint: string;
  method: string;
  path: string;
  target: ScenarioTarget;
  /** Name of the JSON Schema ($defs entry) the input is checked against. */
  schema: string;
  category: ScenarioCategory;
  description: string;
  input: unknown;
  expect: "valid" | "invalid";
  /** For invalid scenarios: the violation a validator is expected to report. */
  violation?: { instancePath: string; keyword: string };
}

export interface ScenarioSuite {
  format: "apiforge-test-scenarios";
  version: 1;
  api: { name: string; version: string };
  note: string;
  scenarios: TestScenario[];
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/** Recursion guard. Semantic analysis already rejects schemas deeper than MAX_SCHEMA_DEPTH; the margin covers arrays of objects. */
const MAX_DEPTH = 2 * MAX_SCHEMA_DEPTH + 2;
/** Scenarios that would need larger payloads than this are skipped (documented limitation). */
export const MAX_GENERATED_LENGTH = 4096;
export const MAX_GENERATED_ITEMS = 50;

// Weighted work units, not a byte-accurate memory estimate. Each value costs
// at least 16 units, plus key/text lengths. The suite also charges every clone.
export const MAX_EXAMPLE_UNITS = 250_000;
export const MAX_SCENARIO_SUITE_UNITS = 2_000_000;
const VALUE_UNITS = 16;

class WorkBudget {
  private remaining: number;
  constructor(private readonly label: string, limit: number) {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new Error("Invalid generation budget");
    this.remaining = limit;
  }
  spend(units: number): void {
    if (units > this.remaining) {
      throw new Error(`${this.label} generation budget exceeded; reduce nested array minimums, string lengths or the number of fields/endpoints.`);
    }
    this.remaining -= units;
  }
}

function jsonUnits(value: Json | undefined): number {
  if (value === undefined) return 0;
  if (typeof value === "string") return VALUE_UNITS + value.length;
  if (Array.isArray(value)) return VALUE_UNITS + value.reduce<number>((sum, item) => sum + jsonUnits(item), 0);
  if (value !== null && typeof value === "object") {
    return VALUE_UNITS + Object.entries(value).reduce((sum, [key, item]) => sum + key.length + jsonUnits(item), 0);
  }
  return VALUE_UNITS;
}

/** Builds example values that satisfy an IR schema. */
export class ExampleFactory {
  private readonly models: Map<string, IRModel>;

  constructor(models: readonly IRModel[], private readonly maxExampleUnits = MAX_EXAMPLE_UNITS,
              private readonly chargeSuite?: (units: number) => void) {
    this.models = new Map(models.map((m) => [m.name, m]));
  }

  resolve(schema: IRSchema): IRSchema {
    let current = schema;
    for (let i = 0; i < 32 && current.kind === "ref"; i++) {
      const model = this.models.get(current.model);
      if (!model) throw new Error(`Unknown model ${current.model}`);
      current = model.schema;
    }
    return current;
  }

  example(schema: IRSchema, mode: "full" | "minimal", hint = "value", depth = 0): Json {
    const local = new WorkBudget("Example", this.maxExampleUnits);
    const charge = (units: number) => { local.spend(units); this.chargeSuite?.(units); };
    return this.build(schema, mode, hint, depth, charge);
  }

  private build(schema: IRSchema, mode: "full" | "minimal", hint: string, depth: number,
                charge: (units: number) => void): Json {
    if (depth > MAX_DEPTH) throw new Error("Schema nesting too deep for example generation");
    charge(VALUE_UNITS);
    const s = this.resolve(schema);
    switch (s.kind) {
      case "string": {
        if (s.enum && s.enum.length > 0) { charge(s.enum[0].length); return s.enum[0]; }
        if (s.format === "email") {
          const length = clamp(16, s.minLength ?? 0, s.maxLength ?? Infinity);
          charge(length);
          return emailOfLength(length);
        }
        const length = clamp(`example-${hint}`.length, s.minLength ?? 0, s.maxLength ?? Infinity);
        charge(length);
        return stringOfLength(`example-${hint}`, length);
      }
      case "integer":
      case "number": {
        if (s.enum && s.enum.length > 0) return s.enum[0];
        const fallback = s.kind === "integer" ? 1 : 1.5;
        if (s.minimum !== undefined || s.maximum !== undefined) {
          return clamp(fallback, s.minimum ?? -Infinity, s.maximum ?? Infinity);
        }
        return fallback;
      }
      case "boolean":
        return true;
      case "array": {
        const count = clamp(1, s.minItems ?? 0, s.maxItems ?? Infinity);
        return Array.from({ length: count }, () => this.build(s.items, mode, hint, depth + 1, charge));
      }
      case "object": {
        const out: { [key: string]: Json } = {};
        for (const p of s.properties) {
          if (mode === "minimal" && !p.required) continue;
          charge(p.name.length);
          out[p.name] = this.build(p.schema, mode, p.name, depth + 1, charge);
        }
        return out;
      }
      default:
        throw new Error("unreachable");
    }
  }
}

function clamp(n: number, min: number, max: number): number {
  return Math.min(Math.max(n, min), max);
}

/** Preserve the usual +/-1 example, but move one representable float if
 * rounding makes that arithmetic a no-op. Infinity cannot be serialized as
 * a JSON number, so omit a boundary for which no finite value exists.
 */
function outsideBound(bound: number, direction: -1 | 1): number | undefined {
  const candidate = bound + direction;
  if (Number.isFinite(candidate) && candidate !== bound) return candidate;
  if (!Number.isFinite(candidate)) return undefined;
  const bytes = new DataView(new ArrayBuffer(8));
  bytes.setFloat64(0, bound);
  const high = bytes.getUint32(0);
  const low = bytes.getUint32(4);
  const increment = (bound > 0) === (direction > 0);
  bytes.setUint32(4, increment ? low + 1 : low - 1);
  if (increment && low === 0xffffffff) bytes.setUint32(0, high + 1);
  if (!increment && low === 0) bytes.setUint32(0, high - 1);
  const adjacent = bytes.getFloat64(0);
  return Number.isFinite(adjacent) ? adjacent : undefined;
}

function outsideNumericEnum(values: readonly number[]): number {
  const listed = new Set(values);
  const max = values.reduce((a, b) => Math.max(a, b), -Infinity);
  const usual = max + 1;
  if (Number.isFinite(usual) && !listed.has(usual)) return usual;
  // N distinct listed values cannot cover all N+1 integers from 0 to N.
  let candidate = 0;
  while (listed.has(candidate)) candidate++;
  return candidate;
}

function stringOfLength(base: string, length: number): string {
  if (length <= base.length) return base.slice(0, length);
  return base + "x".repeat(length - base.length);
}

/** Produces a syntactically valid email address of exactly `length` characters (length >= 3). */
function emailOfLength(length: number): string {
  const domain = length >= 16 ? "example.com" : length >= 6 ? "b.co" : "b";
  const local = Math.max(1, length - domain.length - 1);
  return `${stringOfLength("user", local)}@${domain}`;
}

function pointer(segments: (string | number)[]): string {
  return segments.map((s) => "/" + String(s).replace(/~/g, "~0").replace(/\//g, "~1")).join("");
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function setAt(root: Json, segments: (string | number)[], value: Json | undefined): Json {
  const copy = clone(root);
  if (segments.length === 0) return value as Json;
  let cursor: Json = copy;
  for (const seg of segments.slice(0, -1)) cursor = (cursor as Record<string, Json>)[seg as string];
  const last = segments[segments.length - 1];
  if (value === undefined) delete (cursor as Record<string, Json>)[last as string];
  else (cursor as Record<string, Json>)[last as string] = value;
  return copy;
}

interface Mutation {
  category: ScenarioCategory;
  description: string;
  input: Json;
  violation: { instancePath: string; keyword: string };
}

/**
 * Walks a schema alongside a valid example and produces one invalid mutation
 * per applicable constraint.
 */
function mutations(factory: ExampleFactory, schema: IRSchema, base: Json, budget: WorkBudget, metadataUnits: number): Mutation[] {
  const out: Mutation[] = [];
  const baseUnits = jsonUnits(base);
  const mutate = (segments: (string | number)[], value: Json | undefined): Json => {
    // Reserve the work of cloning the full input before structuredClone runs.
    budget.spend(baseUnits + jsonUnits(value) + 64);
    return setAt(base, segments, value);
  };

  const add = (mutation: Mutation) => {
    budget.spend(mutation.description.length + mutation.violation.instancePath.length + metadataUnits);
    out.push(mutation);
  };

  const walk = (sch: IRSchema, segments: (string | number)[], label: string, depth: number) => {
    if (depth > MAX_DEPTH) throw new Error("Schema nesting too deep for scenario generation");
    const s = factory.resolve(sch);
    const path = pointer(segments);
    const at = label || "body";

    switch (s.kind) {
      case "object": {
        const declared = new Set(s.properties.map((p) => p.name));
        let extra = "unexpectedField";
        for (let i = 2; declared.has(extra); i++) extra = `unexpectedField${i}`;
        add({
          category: "unknown-property",
          description: `Unknown property '${extra}' added to ${at}`,
          input: mutate([...segments, extra], true),
          violation: { instancePath: path, keyword: "additionalProperties" },
        });
        for (const p of s.properties) {
          const childLabel = label ? `${label}.${p.name}` : p.name;
          if (p.required) {
            add({
              category: "missing-required",
              description: `Required field '${childLabel}' is missing`,
              input: mutate([...segments, p.name], undefined),
              violation: { instancePath: path, keyword: "required" },
            });
          }
          walk(p.schema, [...segments, p.name], childLabel, depth + 1);
        }
        return;
      }
      case "array": {
        const wrong: Json = "not-an-array";
        add({ category: "wrong-type", description: `'${at}' is a string instead of an array`, input: mutate(segments, wrong), violation: { instancePath: path, keyword: "type" } });
        if (s.minItems !== undefined && s.minItems > 0) {
          const items = Array.from({ length: s.minItems - 1 }, () => factory.example(s.items, "full", at));
          add({ category: "too-few-items", description: `'${at}' has ${s.minItems - 1} items, fewer than MIN_ITEMS ${s.minItems}`, input: mutate(segments, items), violation: { instancePath: path, keyword: "minItems" } });
        }
        if (s.maxItems !== undefined && s.maxItems <= MAX_GENERATED_ITEMS) {
          const items = Array.from({ length: s.maxItems + 1 }, () => factory.example(s.items, "full", at));
          add({ category: "too-many-items", description: `'${at}' has ${s.maxItems + 1} items, more than MAX_ITEMS ${s.maxItems}`, input: mutate(segments, items), violation: { instancePath: path, keyword: "maxItems" } });
        }
        // Descend into the first element when the example has one.
        const current = segments.reduce<Json>((acc, seg) => (acc as Record<string, Json>)[seg as string], base);
        if (Array.isArray(current) && current.length > 0) walk(s.items, [...segments, 0], `${at}[0]`, depth + 1);
        return;
      }
      case "string": {
        add({ category: "wrong-type", description: `'${at}' is a number instead of a string`, input: mutate(segments, 12345), violation: { instancePath: path, keyword: "type" } });
        if (s.format === "email") {
          add({ category: "invalid-email", description: `'${at}' is not a valid email address`, input: mutate(segments, "not-an-email"), violation: { instancePath: path, keyword: "format" } });
        }
        if (s.minLength !== undefined && s.minLength > 0) {
          add({ category: "too-short", description: `'${at}' is shorter than MIN_LENGTH ${s.minLength}`, input: mutate(segments, "x".repeat(s.minLength - 1)), violation: { instancePath: path, keyword: "minLength" } });
        }
        if (s.maxLength !== undefined && s.maxLength <= MAX_GENERATED_LENGTH) {
          add({ category: "too-long", description: `'${at}' is longer than MAX_LENGTH ${s.maxLength}`, input: mutate(segments, "x".repeat(s.maxLength + 1)), violation: { instancePath: path, keyword: "maxLength" } });
        }
        if (s.enum && s.enum.length > 0) {
          let bad = "not-a-listed-value";
          while (s.enum.includes(bad)) bad += "-x";
          add({ category: "invalid-enum", description: `'${at}' is not one of ${s.enum.map((v) => JSON.stringify(v)).join(", ")}`, input: mutate(segments, bad), violation: { instancePath: path, keyword: "enum" } });
        }
        return;
      }
      case "integer":
      case "number": {
        add({ category: "wrong-type", description: `'${at}' is a string instead of a ${s.kind}`, input: mutate(segments, "not-a-number"), violation: { instancePath: path, keyword: "type" } });
        if (s.kind === "integer") {
          // May additionally break RANGE when min == max; the "type" violation is reported regardless.
          const nearMinimum = (s.minimum ?? 0) + 0.5;
          const frac = Number.isInteger(nearMinimum) ? 0.5 : nearMinimum;
          add({ category: "non-integer", description: `'${at}' is a fractional number instead of an integer`, input: mutate(segments, frac), violation: { instancePath: path, keyword: "type" } });
        }
        if (s.minimum !== undefined) {
          const bad = outsideBound(s.minimum, -1);
          if (bad !== undefined) add({ category: "below-minimum", description: `'${at}' is below the RANGE minimum ${s.minimum}`, input: mutate(segments, bad), violation: { instancePath: path, keyword: "minimum" } });
        }
        if (s.maximum !== undefined) {
          const bad = outsideBound(s.maximum, 1);
          if (bad !== undefined) add({ category: "above-maximum", description: `'${at}' is above the RANGE maximum ${s.maximum}`, input: mutate(segments, bad), violation: { instancePath: path, keyword: "maximum" } });
        }
        if (s.enum && s.enum.length > 0) {
          const bad = outsideNumericEnum(s.enum);
          add({ category: "invalid-enum", description: `'${at}' is not one of ${s.enum.join(", ")}`, input: mutate(segments, bad), violation: { instancePath: path, keyword: "enum" } });
        }
        return;
      }
      case "boolean":
        add({ category: "wrong-type", description: `'${at}' is a string instead of a boolean`, input: mutate(segments, "true"), violation: { instancePath: path, keyword: "type" } });
        return;
    }
  };

  walk(schema, [], "", 0);
  return out;
}

function targetOf(named: NamedSchema): ScenarioTarget {
  if (named.role === "response") return { kind: "response", status: named.status };
  return { kind: named.role === "parameters" ? "parameters" : "request" };
}

function targetLabel(t: ScenarioTarget): string {
  return t.kind === "response" ? `response.${t.status}` : t.kind;
}

/** Generates test scenarios for every request, parameter set and response body in the IR. */
export function generateScenarios(doc: IRDocument, limits: { maxExampleUnits?: number; maxSuiteUnits?: number } = {}): ScenarioSuite {
  const budget = new WorkBudget("Scenario", limits.maxSuiteUnits ?? MAX_SCENARIO_SUITE_UNITS);
  const factory = new ExampleFactory(doc.models, limits.maxExampleUnits ?? MAX_EXAMPLE_UNITS, units => budget.spend(units));
  const endpoints = new Map(doc.endpoints.map((e) => [e.name, e]));
  const scenarios: TestScenario[] = [];

  for (const named of collectNamedSchemas(doc)) {
    if (named.role === "model" || !named.endpoint) continue;
    const endpoint = endpoints.get(named.endpoint)!;
    const target = targetOf(named);
    const prefix = `${endpoint.name}.${targetLabel(target)}`;
    const common = { endpoint: endpoint.name, method: endpoint.method.toUpperCase(), path: endpoint.path, target, schema: named.name };

    const metadataUnits = 64 + named.name.length + endpoint.name.length + endpoint.path.length;
    const full = factory.example(named.schema, "full");
    budget.spend(metadataUnits);
    scenarios.push({ ...common, id: `${prefix}.valid-full`, category: "valid-full", description: "All declared fields with valid values", input: full, expect: "valid" });

    const minimal = factory.example(named.schema, "minimal");
    if (JSON.stringify(minimal) !== JSON.stringify(full)) {
      budget.spend(metadataUnits);
      scenarios.push({ ...common, id: `${prefix}.valid-minimal`, category: "valid-minimal", description: "Only required fields", input: minimal, expect: "valid" });
    }

    const counts = new Map<string, number>();
    for (const m of mutations(factory, named.schema, full, budget, metadataUnits)) {
      const n = (counts.get(m.category) ?? 0) + 1;
      counts.set(m.category, n);
      scenarios.push({
        ...common,
        id: `${prefix}.${m.category}.${n}`,
        category: m.category,
        description: m.description,
        input: m.input,
        expect: "invalid",
        violation: m.violation,
      });
    }
  }

  return {
    format: "apiforge-test-scenarios",
    version: 1,
    api: { name: doc.api.name, version: doc.api.version },
    note: "Generated from the contract's intermediate representation. These scenarios describe inputs and expected outcomes; they have not been executed until a runner reports results. Numeric boundary scenarios are omitted when no finite JavaScript number can represent a value outside that bound.",
    scenarios,
  };
}

/** Utility for UI and tests: the IR object schema of a named target, if it is an object. */
export function isObjectSchema(schema: IRSchema): schema is IRObjectSchema {
  return schema.kind === "object";
}
