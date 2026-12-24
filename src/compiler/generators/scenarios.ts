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

/** Builds example values that satisfy an IR schema. */
export class ExampleFactory {
  private readonly models: Map<string, IRModel>;

  constructor(models: readonly IRModel[]) {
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
    if (depth > MAX_DEPTH) throw new Error("Schema nesting too deep for example generation");
    const s = this.resolve(schema);
    switch (s.kind) {
      case "string": {
        if (s.enum && s.enum.length > 0) return s.enum[0];
        if (s.format === "email") return emailOfLength(clamp(16, s.minLength ?? 0, s.maxLength ?? Infinity));
        return stringOfLength(`example-${hint}`, clamp(`example-${hint}`.length, s.minLength ?? 0, s.maxLength ?? Infinity));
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
        return Array.from({ length: count }, () => this.example(s.items, mode, hint, depth + 1));
      }
      case "object": {
        const out: { [key: string]: Json } = {};
        for (const p of s.properties) {
          if (mode === "minimal" && !p.required) continue;
          out[p.name] = this.example(p.schema, mode, p.name, depth + 1);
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
function mutations(factory: ExampleFactory, schema: IRSchema, base: Json): Mutation[] {
  const out: Mutation[] = [];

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
        out.push({
          category: "unknown-property",
          description: `Unknown property '${extra}' added to ${at}`,
          input: setAt(base, [...segments, extra], true),
          violation: { instancePath: path, keyword: "additionalProperties" },
        });
        for (const p of s.properties) {
          const childLabel = label ? `${label}.${p.name}` : p.name;
          if (p.required) {
            out.push({
              category: "missing-required",
              description: `Required field '${childLabel}' is missing`,
              input: setAt(base, [...segments, p.name], undefined),
              violation: { instancePath: path, keyword: "required" },
            });
          }
          walk(p.schema, [...segments, p.name], childLabel, depth + 1);
        }
        return;
      }
      case "array": {
        const wrong: Json = "not-an-array";
        out.push({ category: "wrong-type", description: `'${at}' is a string instead of an array`, input: setAt(base, segments, wrong), violation: { instancePath: path, keyword: "type" } });
        if (s.minItems !== undefined && s.minItems > 0) {
          const items = Array.from({ length: s.minItems - 1 }, () => factory.example(s.items, "full", at));
          out.push({ category: "too-few-items", description: `'${at}' has ${s.minItems - 1} items, fewer than MIN_ITEMS ${s.minItems}`, input: setAt(base, segments, items), violation: { instancePath: path, keyword: "minItems" } });
        }
        if (s.maxItems !== undefined && s.maxItems <= MAX_GENERATED_ITEMS) {
          const items = Array.from({ length: s.maxItems + 1 }, () => factory.example(s.items, "full", at));
          out.push({ category: "too-many-items", description: `'${at}' has ${s.maxItems + 1} items, more than MAX_ITEMS ${s.maxItems}`, input: setAt(base, segments, items), violation: { instancePath: path, keyword: "maxItems" } });
        }
        // Descend into the first element when the example has one.
        const current = segments.reduce<Json>((acc, seg) => (acc as Record<string, Json>)[seg as string], base);
        if (Array.isArray(current) && current.length > 0) walk(s.items, [...segments, 0], `${at}[0]`, depth + 1);
        return;
      }
      case "string": {
        out.push({ category: "wrong-type", description: `'${at}' is a number instead of a string`, input: setAt(base, segments, 12345), violation: { instancePath: path, keyword: "type" } });
        if (s.format === "email") {
          out.push({ category: "invalid-email", description: `'${at}' is not a valid email address`, input: setAt(base, segments, "not-an-email"), violation: { instancePath: path, keyword: "format" } });
        }
        if (s.minLength !== undefined && s.minLength > 0) {
          out.push({ category: "too-short", description: `'${at}' is shorter than MIN_LENGTH ${s.minLength}`, input: setAt(base, segments, "x".repeat(s.minLength - 1)), violation: { instancePath: path, keyword: "minLength" } });
        }
        if (s.maxLength !== undefined && s.maxLength <= MAX_GENERATED_LENGTH) {
          out.push({ category: "too-long", description: `'${at}' is longer than MAX_LENGTH ${s.maxLength}`, input: setAt(base, segments, "x".repeat(s.maxLength + 1)), violation: { instancePath: path, keyword: "maxLength" } });
        }
        if (s.enum && s.enum.length > 0) {
          let bad = "not-a-listed-value";
          while (s.enum.includes(bad)) bad += "-x";
          out.push({ category: "invalid-enum", description: `'${at}' is not one of ${s.enum.map((v) => JSON.stringify(v)).join(", ")}`, input: setAt(base, segments, bad), violation: { instancePath: path, keyword: "enum" } });
        }
        return;
      }
      case "integer":
      case "number": {
        out.push({ category: "wrong-type", description: `'${at}' is a string instead of a ${s.kind}`, input: setAt(base, segments, "not-a-number"), violation: { instancePath: path, keyword: "type" } });
        if (s.kind === "integer") {
          // May additionally break RANGE when min == max; the "type" violation is reported regardless.
          const nearMinimum = (s.minimum ?? 0) + 0.5;
          const frac = Number.isInteger(nearMinimum) ? 0.5 : nearMinimum;
          out.push({ category: "non-integer", description: `'${at}' is a fractional number instead of an integer`, input: setAt(base, segments, frac), violation: { instancePath: path, keyword: "type" } });
        }
        if (s.minimum !== undefined) {
          const bad = outsideBound(s.minimum, -1);
          if (bad !== undefined) out.push({ category: "below-minimum", description: `'${at}' is below the RANGE minimum ${s.minimum}`, input: setAt(base, segments, bad), violation: { instancePath: path, keyword: "minimum" } });
        }
        if (s.maximum !== undefined) {
          const bad = outsideBound(s.maximum, 1);
          if (bad !== undefined) out.push({ category: "above-maximum", description: `'${at}' is above the RANGE maximum ${s.maximum}`, input: setAt(base, segments, bad), violation: { instancePath: path, keyword: "maximum" } });
        }
        if (s.enum && s.enum.length > 0) {
          const bad = outsideNumericEnum(s.enum);
          out.push({ category: "invalid-enum", description: `'${at}' is not one of ${s.enum.join(", ")}`, input: setAt(base, segments, bad), violation: { instancePath: path, keyword: "enum" } });
        }
        return;
      }
      case "boolean":
        out.push({ category: "wrong-type", description: `'${at}' is a string instead of a boolean`, input: setAt(base, segments, "true"), violation: { instancePath: path, keyword: "type" } });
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
export function generateScenarios(doc: IRDocument): ScenarioSuite {
  const factory = new ExampleFactory(doc.models);
  const endpoints = new Map(doc.endpoints.map((e) => [e.name, e]));
  const scenarios: TestScenario[] = [];

  for (const named of collectNamedSchemas(doc)) {
    if (named.role === "model" || !named.endpoint) continue;
    const endpoint = endpoints.get(named.endpoint)!;
    const target = targetOf(named);
    const prefix = `${endpoint.name}.${targetLabel(target)}`;
    const common = { endpoint: endpoint.name, method: endpoint.method.toUpperCase(), path: endpoint.path, target, schema: named.name };

    const full = factory.example(named.schema, "full");
    scenarios.push({ ...common, id: `${prefix}.valid-full`, category: "valid-full", description: "All declared fields with valid values", input: full, expect: "valid" });

    const minimal = factory.example(named.schema, "minimal");
    if (JSON.stringify(minimal) !== JSON.stringify(full)) {
      scenarios.push({ ...common, id: `${prefix}.valid-minimal`, category: "valid-minimal", description: "Only required fields", input: minimal, expect: "valid" });
    }

    const counts = new Map<string, number>();
    for (const m of mutations(factory, named.schema, full)) {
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
