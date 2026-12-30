import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import addFormats from "ajv-formats";
import type {
  ConstraintNode,
  EndpointNode,
  FieldNode,
  ModelNode,
  ModifierNode,
  ParameterNode,
  ProgramNode,
  TypeNode,
} from "../ast/nodes";
import { makeDiagnostic, type Diagnostic, type DiagnosticCode, type SourceLocation } from "../diagnostics";
import { MAX_SCHEMA_DEPTH, RESERVED_IDENTIFIERS } from "../limits";

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

/** Methods for which a request body is unusual (warning, not error). */
const BODYLESS_METHODS = new Set<string>(["GET", "HEAD", "DELETE", "OPTIONS"]);
const NO_CONTENT_STATUSES = new Set([204, 205, 304]);

/** Names the generators derive from an endpoint name; models may not use them. */
export function derivedSchemaNames(endpoint: string, statuses: number[]): string[] {
  return [
    `${endpoint}Request`,
    `${endpoint}Parameters`,
    `${endpoint}PathParams`,
    `${endpoint}QueryParams`,
    ...statuses.map((s) => `${endpoint}Response${s}`),
  ];
}

// ------------------------------------------------------------------ symbols

export interface ModelSymbol {
  name: string;
  fieldCount: number;
  references: string[];
  referencedBy: string[];
  location: SourceLocation;
}

export interface EndpointSymbol {
  name: string;
  method?: string;
  path?: string;
  pathParams: string[];
  queryParams: string[];
  requestFields: number;
  responses: number[];
  location: SourceLocation;
}

export interface SymbolTable {
  api?: { name: string; version: string };
  models: ModelSymbol[];
  endpoints: EndpointSymbol[];
}

export interface SemanticResult {
  diagnostics: Diagnostic[];
  symbols: SymbolTable;
}

/** Facts gathered from a field's / parameter's modifier list. */
export interface ModifierFacts {
  required: boolean;
  explicitOptional: boolean;
  description?: string;
  constraints: ConstraintNode[];
}

export function collectModifierFacts(modifiers: readonly ModifierNode[]): ModifierFacts {
  const facts: ModifierFacts = { required: false, explicitOptional: false, constraints: [] };
  for (const m of modifiers) {
    if (m.type === "Required") facts.required = true;
    else if (m.type === "Optional") facts.explicitOptional = true;
    else if (m.type === "Description") facts.description ??= m.text.value;
    else facts.constraints.push(m);
  }
  return facts;
}

// ------------------------------------------------------------------ helpers

function levenshtein(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  return dp[a.length][b.length];
}

function closest(name: string, candidates: readonly string[]): string | undefined {
  const exactCase = candidates.find((c) => c.toLowerCase() === name.toLowerCase());
  if (exactCase) return exactCase;
  let best: string | undefined;
  let bestDistance = 3;
  for (const c of candidates) {
    const d = levenshtein(name.toLowerCase(), c.toLowerCase());
    if (d < bestDistance) {
      bestDistance = d;
      best = c;
    }
  }
  return best;
}

/** Names that cannot serve as both exported declarations and bare type references. */
const TS_RESERVED = new Set([
  "any", "unknown", "never", "void", "undefined", "null", "string", "number", "boolean", "object", "symbol", "bigint",
  "break", "case", "catch", "class", "const", "continue", "debugger", "default", "delete", "do", "else", "enum",
  "export", "extends", "false", "finally", "for", "function", "if", "import", "in", "instanceof", "new", "return",
  "super", "switch", "this", "throw", "true", "try", "typeof", "var", "while", "with", "implements", "interface",
  "let", "package", "private", "protected", "public", "static", "yield", "type", "as", "operations", "OperationName",
  // In an ES module, await is not a valid declaration name. The other
  // contextual keywords parse as type operators in bare model references.
  "await", "infer", "keyof", "readonly", "unique",
]);

/** Implementation limits (documented in DSL_SPECIFICATION.md). */
export const MAX_LENGTH_LIMIT = 65535;
export const MAX_MIN_ITEMS = 100;
export const MAX_ITEMS_LIMIT = 10000;
export const MIN_EMAIL_LENGTH = 6;

// Use the same full ajv-formats email check as RuntimeValidator and the
// exported validators, not a looser approximation. Compile once on demand.
let emailValidator: ValidateFunction<string> | undefined;
function validEmail(value: string): boolean {
  if (!emailValidator) {
    const ajv = new Ajv2020({ strict: true });
    addFormats(ajv, ["email"]);
    emailValidator = ajv.compile<string>({ type: "string", format: "email" });
  }
  return emailValidator(value);
}

function constraintLabel(c: ConstraintNode): string {
  switch (c.type) {
    case "EmailConstraint":
      return "EMAIL";
    case "RangeConstraint":
      return `RANGE ${c.min.raw} TO ${c.max.raw}`;
    case "LengthConstraint":
      return `${c.kind} ${c.value.raw}`;
    case "ItemsConstraint":
      return `${c.kind} ${c.value.raw}`;
    case "EnumConstraint":
      return "ENUM";
  }
}

function constraintKey(c: ConstraintNode): string {
  if (c.type === "LengthConstraint" || c.type === "ItemsConstraint") return c.kind;
  return c.type;
}

function typeLabel(t: TypeNode): string {
  switch (t.type) {
    case "PrimitiveType":
      return t.name;
    case "TypeReference":
      return t.name;
    case "ObjectType":
      return "OBJECT";
    case "ArrayType":
      return `ARRAY OF ${typeLabel(t.element)}`;
  }
}

/** Matches `{name}` placeholders in a path. */
export function pathPlaceholders(path: string): string[] {
  const out: string[] = [];
  const re = /\{([^{}]*)\}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(path)) !== null) out.push(m[1]);
  return out;
}

// ------------------------------------------------------------------ analyser

type Context = Record<string, string>;

/**
 * Semantic analyser: walks the AST, builds the symbol table and reports
 * grammatically valid but logically invalid definitions.
 */
export class SemanticAnalyzer {
  private readonly diagnostics: Diagnostic[] = [];
  private readonly models = new Map<string, ModelNode>();
  private readonly modelRefs = new Map<string, Set<string>>();
  private readonly referencedModels = new Map<string, Set<string>>();
  private readonly pathTemplates = new Map<string, string>();

  constructor(private readonly program: ProgramNode) {}

  analyze(): SemanticResult {
    const { program } = this;
    this.checkApi();
    this.checkReservedIdentifiers();

    // Pass 1: declare models so references can be resolved in any order.
    for (const model of program.models) {
      const existing = this.models.get(model.name.name);
      if (existing) {
        this.report("SEM013", `Duplicate model '${model.name.name}'`, model.name.location, {
          explanation: `A model with this name is already declared on line ${existing.name.location.start.line}.`,
          suggestion: "Rename or remove one of the models.",
        });
      } else {
        this.models.set(model.name.name, model);
      }
    }

    // Pass 2: model bodies.
    for (const model of program.models) {
      if (this.models.get(model.name.name) !== model) continue;
      const refs = new Set<string>();
      this.modelRefs.set(model.name.name, refs);
      this.checkFields(model.fields, { Model: model.name.name }, refs, `model ${model.name.name}`);
      for (const r of refs) this.markReferenced(r, model.name.name);
    }
    this.checkRecursion();
    for (const model of program.models) {
      if (this.models.get(model.name.name) === model) this.checkDepth(model.fields, 1, { Model: model.name.name });
    }

    // Pass 3: endpoints.
    const endpointNames = new Map<string, EndpointNode>();
    const operations = new Map<string, EndpointNode>();
    for (const endpoint of program.endpoints) {
      const prior = endpointNames.get(endpoint.name.name);
      if (prior) {
        this.report("SEM001", `Duplicate endpoint '${endpoint.name.name}'`, endpoint.name.location, {
          explanation: `An endpoint with this name is already declared on line ${prior.name.location.start.line}. Endpoint names become OpenAPI operationIds and must be unique.`,
          suggestion: "Rename one of the endpoints.",
        });
      } else {
        endpointNames.set(endpoint.name.name, endpoint);
      }
      this.checkEndpoint(endpoint, operations);
    }

    // Model names must not collide with names derived from endpoints.
    const derived = new Map<string, string>();
    for (const e of program.endpoints) {
      for (const n of derivedSchemaNames(e.name.name, e.responses.map((r) => r.status.value))) derived.set(n, e.name.name);
    }
    for (const model of this.models.values()) {
      if (TS_RESERVED.has(model.name.name)) {
        this.report("SEM021", `Model name '${model.name.name}' is a reserved word in generated TypeScript`, model.name.location, {
          suggestion: `Use a PascalCase name such as '${model.name.name[0].toUpperCase()}${model.name.name.slice(1)}Model'.`,
        });
        continue;
      }
      const owner = derived.get(model.name.name);
      if (owner) {
        this.report("SEM021", `Model name '${model.name.name}' is reserved for a schema generated from endpoint '${owner}'`, model.name.location, {
          suggestion: "Choose a different model name.",
        });
      }
    }

    for (const model of this.models.values()) {
      if (!this.referencedModels.has(model.name.name)) {
        this.report("SEM104", `Model '${model.name.name}' is never used`, model.name.location, {
          explanation: "Unused models are still emitted as component schemas, but are probably a mistake.",
        });
      }
    }

    return { diagnostics: this.diagnostics, symbols: this.buildSymbols() };
  }

  // ----------------------------------------------------------- declarations

  private checkApi(): void {
    const api = this.program.api;
    if (!api) return; // PAR003 already reported
    const version = api.version.value;
    if (version.trim() === "") {
      this.report("SEM022", "API version must not be empty", api.version.location, { suggestion: 'VERSION "1.0.0"' });
    } else if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)) {
      this.report("SEM103", `Version "${version}" is not a semantic version (MAJOR.MINOR.PATCH)`, api.version.location, {
        explanation: "OpenAPI accepts any version string, but semantic versions communicate compatibility.",
      });
    }
  }

  private checkEndpoint(endpoint: EndpointNode, operations: Map<string, EndpointNode>): void {
    const ctx: Context = { Endpoint: endpoint.name.name };
    const refs = new Set<string>();

    let method: string | undefined;
    if (!endpoint.method) {
      this.report("SEM018", `Endpoint '${endpoint.name.name}' has no METHOD statement`, endpoint.name.location, {
        context: ctx,
        suggestion: "Add METHOD GET (or another HTTP method) as the first statement.",
      });
    } else {
      const raw = endpoint.method.value.name;
      if ((HTTP_METHODS as readonly string[]).includes(raw)) {
        method = raw;
      } else {
        const suggestion = closest(raw, HTTP_METHODS);
        this.report("SEM007", `Invalid HTTP method '${raw}'`, endpoint.method.value.location, {
          context: ctx,
          explanation: `Supported methods are ${HTTP_METHODS.join(", ")}. Methods are written in upper case.`,
          suggestion: suggestion ? `METHOD ${suggestion}` : undefined,
        });
      }
    }

    let placeholders: string[] = [];
    let pathValid = false;
    if (!endpoint.path) {
      this.report("SEM018", `Endpoint '${endpoint.name.name}' has no PATH statement`, endpoint.name.location, {
        context: ctx,
        suggestion: 'Add PATH "/resource" after the METHOD statement.',
      });
    } else {
      const result = this.checkPath(endpoint.path.value.value, endpoint.path.value.location, ctx);
      placeholders = result.placeholders;
      pathValid = result.valid;
    }

    if (endpoint.path && pathValid) {
      const template = endpoint.path.value.value.replace(/\{[^}]*\}/g, "{}");
      const prior = this.pathTemplates.get(template);
      if (prior !== undefined && prior !== endpoint.path.value.value) {
        this.report("SEM011", `Path "${endpoint.path.value.value}" conflicts with "${prior}"`, endpoint.path.value.location, {
          context: ctx,
          explanation: "OpenAPI forbids two paths that differ only in parameter names, because a server cannot tell them apart.",
          suggestion: `Use the same parameter names as "${prior}".`,
        });
        pathValid = false;
      } else if (prior === undefined) {
        this.pathTemplates.set(template, endpoint.path.value.value);
      }
    }

    if (method && endpoint.path && pathValid) {
      const key = `${method} ${endpoint.path.value.value.replace(/\{[^}]*\}/g, "{}")}`;
      const prior = operations.get(key);
      if (prior) {
        this.report("SEM019", `Operation ${method} ${endpoint.path.value.value} is already defined by endpoint '${prior.name.name}'`, endpoint.path.location, {
          context: ctx,
          explanation: "Two endpoints with the same method and path template are indistinguishable to clients.",
        });
      } else {
        operations.set(key, endpoint);
      }
    }

    // Parameters
    const seenParams = new Map<string, ParameterNode>();
    for (const p of endpoint.parameters) {
      const pctx = { ...ctx, Parameter: p.name.name };
      const prior = seenParams.get(p.name.name);
      if (prior) {
        this.report("SEM006", `Duplicate parameter '${p.name.name}'`, p.name.location, {
          context: pctx,
          explanation: `A parameter named '${p.name.name}' is already declared on line ${prior.name.location.start.line}.`,
        });
      } else {
        seenParams.set(p.name.name, p);
      }
      if (p.dataType.type !== "PrimitiveType") {
        this.report("SEM023", `Parameter '${p.name.name}' must have a primitive type, not ${typeLabel(p.dataType)}`, p.dataType.location, {
          context: pctx,
          explanation: "Path and query parameters are serialised as plain strings, so only STRING, INTEGER, NUMBER and BOOLEAN are supported.",
        });
        if (p.dataType.type === "TypeReference") this.resolveReference(p.dataType, pctx, refs);
      }
      const facts = this.checkModifiers(p.modifiers, p.dataType, pctx);
      if (p.in === "path") {
        if (facts.explicitOptional) {
          const opt = p.modifiers.find((m) => m.type === "Optional")!;
          this.report("SEM020", `Path parameter '${p.name.name}' cannot be OPTIONAL`, opt.location, {
            context: pctx,
            explanation: "A path parameter is part of the URL template, so it is always required.",
            suggestion: "Remove OPTIONAL, or declare it with QUERY instead.",
          });
        }
        if (endpoint.path && pathValid && !placeholders.includes(p.name.name)) {
          this.report("SEM010", `Path parameter '${p.name.name}' does not appear in path "${endpoint.path.value.value}"`, p.name.location, {
            context: pctx,
            suggestion: `Add {${p.name.name}} to the path, or declare '${p.name.name}' with QUERY.`,
          });
        }
      }
    }
    if (endpoint.path && pathValid) {
      for (const name of placeholders) {
        const param = seenParams.get(name);
        if (!param || param.in !== "path") {
          this.report("SEM002", `Path parameter '{${name}}' is not declared`, endpoint.path.value.location, {
            context: ctx,
            explanation: "Every {placeholder} in the path needs a matching PARAM declaration with its type.",
            suggestion: `PARAM ${name} STRING REQUIRED`,
          });
        }
      }
    }

    // Request body
    if (endpoint.fields.length > 0) {
      this.checkFields(endpoint.fields, { ...ctx, Scope: "request body" }, refs, `endpoint ${endpoint.name.name}`);
      this.checkDepth(endpoint.fields, 1, { ...ctx, Scope: "request body" });
      if (method && BODYLESS_METHODS.has(method)) {
        this.report("SEM101", `${method} endpoint '${endpoint.name.name}' declares a request body`, endpoint.fields[0].location, {
          context: ctx,
          explanation: `Request bodies on ${method} requests have no defined semantics in HTTP and many clients drop them. The body is still generated.`,
          suggestion: "Use QUERY parameters, or change the method to POST/PUT/PATCH.",
        });
      }
    }

    // Responses
    if (endpoint.responses.length === 0) {
      this.report("SEM024", `Endpoint '${endpoint.name.name}' declares no RESPONSE`, endpoint.name.location, {
        context: ctx,
        explanation: "OpenAPI requires every operation to document at least one response.",
        suggestion: "RESPONSE 200",
      });
    }
    const statuses = new Map<number, number>();
    let hasSuccess = false;
    for (const r of endpoint.responses) {
      const status = r.status.value;
      const rctx = { ...ctx, Response: r.status.raw };
      if (!Number.isInteger(status) || status < 100 || status > 599) {
        this.report("SEM008", `Invalid HTTP status code ${r.status.raw}`, r.status.location, {
          context: rctx,
          explanation: "HTTP status codes are integers from 100 to 599.",
        });
      } else {
        if (status >= 200 && status < 300) hasSuccess = true;
        const priorLine = statuses.get(status);
        if (priorLine !== undefined) {
          this.report("SEM015", `Duplicate response status ${status}`, r.status.location, {
            context: rctx,
            explanation: `Status ${status} is already described on line ${priorLine}.`,
          });
        } else {
          statuses.set(status, r.status.location.start.line);
        }
        if (r.body && (NO_CONTENT_STATUSES.has(status) || status < 200)) {
          this.report("SEM106", `Status ${status} responses do not carry a body`, r.body.location, {
            context: rctx,
            explanation: "HTTP forbids a message body for 1xx, 204, 205 and 304 responses. The body is still generated.",
          });
        }
      }
      if (r.body) {
        this.checkFields(r.body.fields, rctx, refs, `response ${r.status.raw}`);
        this.checkDepth(r.body.fields, r.body.isArray ? 2 : 1, rctx);
        if (method === "HEAD") {
          this.report("SEM106", "HEAD responses do not carry a body", r.body.location, {
            context: rctx,
            explanation: "A response to HEAD has headers only. The body is still generated.",
          });
        }
      }
    }
    if (endpoint.responses.length > 0 && !hasSuccess) {
      this.report("SEM102", `Endpoint '${endpoint.name.name}' has no 2xx success response`, endpoint.name.location, {
        context: ctx,
      });
    }

    for (const r of refs) this.markReferenced(r, endpoint.name.name);
  }

  private checkPath(path: string, location: SourceLocation, ctx: Context): { valid: boolean; placeholders: string[] } {
    const fail = (message: string, suggestion?: string) => {
      this.report("SEM011", message, location, {
        context: ctx,
        explanation: 'Paths start with "/", use segments of letters, digits, "-", "_", ".", "~", and {name} placeholders. Query strings and fragments are not part of a path.',
        suggestion,
      });
      return { valid: false, placeholders: [] };
    };
    if (!path.startsWith("/")) return fail(`Path "${path}" must start with "/"`, `"/${path}"`);
    if (/[?#]/.test(path)) return fail(`Path "${path}" must not contain a query string or fragment`, "Declare query values with QUERY.");
    if (/\s/.test(path)) return fail(`Path "${path}" must not contain whitespace`);
    if (path.length > 1 && path.endsWith("/")) return fail(`Path "${path}" must not end with "/"`, `"${path.replace(/\/+$/, "")}"`);
    if (path.includes("//")) return fail(`Path "${path}" contains an empty segment`);

    let depth = 0;
    for (const ch of path) {
      if (ch === "{") depth++;
      if (ch === "}") depth--;
      if (depth < 0 || depth > 1) return fail(`Path "${path}" has unbalanced or nested braces`);
    }
    if (depth !== 0) return fail(`Path "${path}" has an unclosed '{'`);

    const placeholders = pathPlaceholders(path);
    for (const segment of path.split("/").slice(1)) {
      const stripped = segment.replace(/\{[^}]*\}/g, "");
      if (!/^[A-Za-z0-9\-._~]*$/.test(stripped)) return fail(`Path segment "${segment}" contains invalid characters`);
    }
    const seen = new Set<string>();
    for (const name of placeholders) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return fail(`Path placeholder "{${name}}" is not a valid identifier`);
      if (seen.has(name)) return fail(`Path placeholder "{${name}}" appears more than once`);
      seen.add(name);
    }
    return { valid: true, placeholders };
  }

  // ----------------------------------------------------------- fields & types

  private checkFields(fields: readonly FieldNode[], ctx: Context, refs: Set<string>, scope: string): void {
    const seen = new Map<string, FieldNode>();
    for (const field of fields) {
      const fctx = { ...ctx, Field: field.name.name };
      const prior = seen.get(field.name.name);
      if (prior) {
        this.report("SEM005", `Duplicate field '${field.name.name}' in ${scope}`, field.name.location, {
          context: fctx,
          explanation: `A field with this name is already declared on line ${prior.name.location.start.line} in the same scope.`,
        });
      } else {
        seen.set(field.name.name, field);
      }
      this.checkType(field.dataType, fctx, refs);
      this.checkModifiers(field.modifiers, field.dataType, fctx);
    }
  }

  private checkType(type: TypeNode, ctx: Context, refs: Set<string>): void {
    switch (type.type) {
      case "PrimitiveType":
        return;
      case "TypeReference":
        this.resolveReference(type, ctx, refs);
        return;
      case "ObjectType":
        this.checkFields(type.fields, ctx, refs, "object");
        return;
      case "ArrayType":
        this.checkType(type.element, ctx, refs);
        return;
    }
  }

  private resolveReference(type: Extract<TypeNode, { type: "TypeReference" }>, ctx: Context, refs: Set<string>): void {
    if (this.models.has(type.name)) {
      refs.add(type.name);
      return;
    }
    const candidates = ["STRING", "INTEGER", "NUMBER", "BOOLEAN", ...this.models.keys()];
    const suggestion = closest(type.name, candidates);
    this.report("SEM012", `Undefined type '${type.name}'`, type.location, {
      context: ctx,
      explanation: "Types are STRING, INTEGER, NUMBER, BOOLEAN, OBJECT { ... }, ARRAY OF <type>, or a declared MODEL name. Keywords are case-sensitive.",
      suggestion: suggestion ? `Did you mean ${suggestion}?` : undefined,
    });
  }

  /**
   * Validates modifiers against the declared type. For arrays, MIN_ITEMS /
   * MAX_ITEMS apply to the array itself and all other constraints apply to the
   * element type.
   */
  private checkModifiers(modifiers: readonly ModifierNode[], type: TypeNode, ctx: Context): ModifierFacts {
    const facts = collectModifierFacts(modifiers);

    const required = modifiers.filter((m) => m.type === "Required");
    const optional = modifiers.filter((m) => m.type === "Optional");
    if (required.length > 0 && optional.length > 0) {
      this.report("SEM016", "A field cannot be both REQUIRED and OPTIONAL", optional[0].location, {
        context: ctx,
        suggestion: "Keep only one of REQUIRED or OPTIONAL.",
      });
    }
    for (const dup of [...required.slice(1), ...optional.slice(1)]) {
      this.report("SEM105", `Repeated ${dup.type === "Required" ? "REQUIRED" : "OPTIONAL"} modifier`, dup.location, { context: ctx });
    }
    const descriptions = modifiers.filter((m) => m.type === "Description");
    for (const dup of descriptions.slice(1)) {
      this.report("SEM017", "DESCRIPTION is declared more than once", dup.location, { context: ctx });
    }

    const seen = new Map<string, ConstraintNode>();
    for (const c of facts.constraints) {
      const key = constraintKey(c);
      if (seen.has(key)) {
        this.report("SEM017", `Constraint ${constraintLabel(c).split(" ")[0]} is declared more than once`, c.location, {
          context: ctx,
          suggestion: "Remove the duplicate constraint.",
        });
        continue;
      }
      seen.set(key, c);
    }

    const isArray = type.type === "ArrayType";
    const elementType = isArray ? type.element : type;
    const primitive = elementType.type === "PrimitiveType" ? elementType.name : undefined;
    const target = isArray ? `array elements of type ${typeLabel(elementType)}` : typeLabel(type);

    const invalid = (c: ConstraintNode, allowed: string) =>
      this.report("SEM003", `Constraint ${constraintLabel(c)} cannot be applied to ${target}`, c.location, {
        context: ctx,
        explanation: `${constraintLabel(c).split(" ")[0]} applies only to ${allowed}.`,
      });

    let range: { min: number; max: number } | undefined;
    let minLength: number | undefined;
    let maxLength: number | undefined;
    let isEmail = false;

    for (const c of seen.values()) {
      switch (c.type) {
        case "ItemsConstraint": {
          if (!isArray) {
            invalid(c, "ARRAY fields");
            break;
          }
          this.checkNonNegativeInteger(c.value, c.kind, ctx);
          break;
        }
        case "EmailConstraint":
          if (primitive !== "STRING") invalid(c, "STRING fields");
          else isEmail = true;
          break;
        case "LengthConstraint":
          if (primitive !== "STRING") {
            invalid(c, "STRING fields");
            break;
          }
          if (this.checkNonNegativeInteger(c.value, c.kind, ctx)) {
            if (c.kind === "MIN_LENGTH") minLength = c.value.value;
            else maxLength = c.value.value;
          }
          break;
        case "RangeConstraint": {
          if (primitive !== "INTEGER" && primitive !== "NUMBER") {
            invalid(c, "INTEGER and NUMBER fields");
            break;
          }
          let ok = true;
          if (primitive === "INTEGER" && (!c.min.isInteger || !c.max.isInteger)) {
            ok = false;
            this.report("SEM004", `RANGE bounds for an INTEGER must be integers (got ${c.min.raw} TO ${c.max.raw})`, c.location, {
              context: ctx,
            });
          }
          if (c.min.value > c.max.value) {
            ok = false;
            this.report("SEM004", `Invalid constraint: ${constraintLabel(c)}`, c.location, {
              context: ctx,
              explanation: "The minimum value cannot exceed the maximum value.",
              suggestion: `RANGE ${c.max.raw} TO ${c.min.raw}`,
            });
          }
          if (ok) range = { min: c.min.value, max: c.max.value };
          break;
        }
        case "EnumConstraint":
          if (primitive !== "STRING" && primitive !== "INTEGER" && primitive !== "NUMBER") {
            invalid(c, "STRING, INTEGER and NUMBER fields");
          }
          break;
      }
    }

    if (isEmail && maxLength !== undefined && maxLength < MIN_EMAIL_LENGTH) {
      this.report("SEM004", `MAX_LENGTH ${maxLength} is too small for an EMAIL field`, seen.get("MAX_LENGTH")!.location, {
        context: ctx,
        explanation: `APIForge requires MAX_LENGTH of at least ${MIN_EMAIL_LENGTH} on EMAIL fields so a valid address (e.g. "a@b.co") fits.`,
      });
    }
    if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
      const c = seen.get("MIN_LENGTH")!;
      this.report("SEM004", `MIN_LENGTH ${minLength} is greater than MAX_LENGTH ${maxLength}`, c.location, {
        context: ctx,
        explanation: "The minimum length cannot exceed the maximum length.",
      });
    }
    const minItems = seen.get("MIN_ITEMS");
    const maxItems = seen.get("MAX_ITEMS");
    if (
      minItems?.type === "ItemsConstraint" &&
      maxItems?.type === "ItemsConstraint" &&
      isArray &&
      minItems.value.value > maxItems.value.value
    ) {
      this.report("SEM004", `MIN_ITEMS ${minItems.value.raw} is greater than MAX_ITEMS ${maxItems.value.raw}`, minItems.location, {
        context: ctx,
        explanation: "The minimum item count cannot exceed the maximum item count.",
      });
    }

    const enumNode = seen.get("EnumConstraint");
    if (enumNode?.type === "EnumConstraint" && primitive && primitive !== "BOOLEAN") {
      this.checkEnum(enumNode, primitive, ctx, { range, minLength, maxLength, isEmail });
    }

    return facts;
  }

  private checkNonNegativeInteger(value: { value: number; isInteger: boolean; raw: string; location: SourceLocation }, what: string, ctx: Context): boolean {
    if (!value.isInteger || value.value < 0) {
      this.report("SEM004", `${what} must be a non-negative integer (got ${value.raw})`, value.location, { context: ctx });
      return false;
    }
    const limit = what.endsWith("ITEMS") ? (what === "MIN_ITEMS" ? MAX_MIN_ITEMS : MAX_ITEMS_LIMIT) : MAX_LENGTH_LIMIT;
    if (value.value > limit) {
      this.report("SEM004", `${what} ${value.raw} exceeds the supported limit of ${limit}`, value.location, {
        context: ctx,
        explanation: "APIForge limits length and item-count constraints so examples and test data stay bounded.",
      });
      return false;
    }
    return true;
  }

  private checkEnum(
    node: Extract<ConstraintNode, { type: "EnumConstraint" }>,
    primitive: "STRING" | "INTEGER" | "NUMBER",
    ctx: Context,
    bounds: { range?: { min: number; max: number }; minLength?: number; maxLength?: number; isEmail: boolean },
  ): void {
    if (node.values.length === 0) {
      this.report("SEM009", "ENUM must list at least one value", node.location, { context: ctx });
      return;
    }
    const seen = new Set<string>();
    for (const v of node.values) {
      const key = `${v.type}:${String(v.value)}`;
      if (seen.has(key)) {
        this.report("SEM009", `Duplicate ENUM value ${v.type === "StringLiteral" ? `"${v.value}"` : String(v.value)}`, v.location, { context: ctx });
        continue;
      }
      seen.add(key);
      if (primitive === "STRING") {
        if (v.type !== "StringLiteral") {
          this.report("SEM009", `ENUM value ${String(v.value)} must be a string for a STRING field`, v.location, {
            context: ctx,
            suggestion: `"${String(v.value)}"`,
          });
          continue;
        }
        const len = [...v.value].length;
        if ((bounds.minLength !== undefined && len < bounds.minLength) || (bounds.maxLength !== undefined && len > bounds.maxLength)) {
          this.report("SEM009", `ENUM value "${v.value}" violates the declared length constraints`, v.location, { context: ctx });
        }
        if (bounds.isEmail && !validEmail(v.value)) {
          this.report("SEM009", `ENUM value "${v.value}" is not an email address`, v.location, { context: ctx });
        }
      } else {
        if (v.type !== "NumberLiteral") {
          this.report("SEM009", `ENUM value "${String(v.value)}" must be a number for a ${primitive} field`, v.location, { context: ctx });
          continue;
        }
        if (primitive === "INTEGER" && !v.isInteger) {
          this.report("SEM009", `ENUM value ${v.raw} must be an integer for an INTEGER field`, v.location, { context: ctx });
          continue;
        }
        if (bounds.range && (v.value < bounds.range.min || v.value > bounds.range.max)) {
          this.report("SEM009", `ENUM value ${v.raw} is outside RANGE ${bounds.range.min} TO ${bounds.range.max}`, v.location, { context: ctx });
        }
      }
    }
  }

  // ----------------------------------------------------------- limits

  private checkReservedIdentifiers(): void {
    const names: { name: string; location: SourceLocation; what: string }[] = [];
    const visitFields = (fields: readonly FieldNode[]) => {
      for (const f of fields) {
        names.push({ name: f.name.name, location: f.name.location, what: "Field" });
        visitType(f.dataType);
      }
    };
    const visitType = (t: TypeNode) => {
      if (t.type === "ObjectType") visitFields(t.fields);
      else if (t.type === "ArrayType") visitType(t.element);
    };
    const { program } = this;
    if (program.api) names.push({ name: program.api.name.name, location: program.api.name.location, what: "API" });
    for (const m of program.models) {
      names.push({ name: m.name.name, location: m.name.location, what: "Model" });
      visitFields(m.fields);
    }
    for (const e of program.endpoints) {
      names.push({ name: e.name.name, location: e.name.location, what: "Endpoint" });
      for (const p of e.parameters) names.push({ name: p.name.name, location: p.name.location, what: "Parameter" });
      visitFields(e.fields);
      for (const r of e.responses) if (r.body) visitFields(r.body.fields);
    }
    for (const n of names) {
      if (RESERVED_IDENTIFIERS.has(n.name)) {
        this.report("SEM026", `${n.what} name '${n.name}' is reserved`, n.location, {
          explanation: `'${n.name}' has special meaning on JavaScript objects and would be lost in generated schemas.`,
          suggestion: "Choose a different name.",
        });
      }
    }
  }

  private readonly modelDepth = new Map<string, number>();

  /** Nesting depth contributed by a type: OBJECT and ARRAY add one level each; MODEL references add the model's depth. */
  private typeDepth(t: TypeNode, visiting: Set<string>): number {
    switch (t.type) {
      case "PrimitiveType":
        return 0;
      case "ObjectType":
        return 1 + this.fieldsDepth(t.fields, visiting);
      case "ArrayType":
        return 1 + this.typeDepth(t.element, visiting);
      case "TypeReference": {
        const model = this.models.get(t.name);
        if (!model || visiting.has(t.name)) return 0; // undefined (SEM012) or recursive (SEM014): reported elsewhere
        const cached = this.modelDepth.get(t.name);
        if (cached !== undefined) return cached;
        visiting.add(t.name);
        const d = 1 + this.fieldsDepth(model.fields, visiting);
        visiting.delete(t.name);
        this.modelDepth.set(t.name, d);
        return d;
      }
    }
  }

  private fieldsDepth(fields: readonly FieldNode[], visiting: Set<string>): number {
    let max = 0;
    for (const f of fields) max = Math.max(max, this.typeDepth(f.dataType, visiting));
    return max;
  }

  /** Reports fields whose schema, including referenced models, nests deeper than MAX_SCHEMA_DEPTH. */
  private checkDepth(fields: readonly FieldNode[], containerDepth: number, ctx: Context): void {
    for (const f of fields) {
      const depth = containerDepth + this.typeDepth(f.dataType, new Set());
      if (depth > MAX_SCHEMA_DEPTH) {
        this.report("SEM025", `Field '${f.name.name}' nests ${depth} levels deep; the limit is ${MAX_SCHEMA_DEPTH}`, f.name.location, {
          context: { ...ctx, Field: f.name.name },
          explanation: "Nesting counts every OBJECT and ARRAY level, including levels inside referenced models.",
          suggestion: "Flatten the structure.",
        });
      }
    }
  }

  // ----------------------------------------------------------- model graph

  private markReferenced(model: string, by: string): void {
    let set = this.referencedModels.get(model);
    if (!set) {
      set = new Set();
      this.referencedModels.set(model, set);
    }
    set.add(by);
  }

  private checkRecursion(): void {
    const state = new Map<string, "visiting" | "done">();
    const reported = new Set<string>();
    const visit = (name: string, stack: string[]) => {
      state.set(name, "visiting");
      for (const ref of this.modelRefs.get(name) ?? []) {
        if (state.get(ref) === "visiting") {
          const cycle = [...stack.slice(stack.indexOf(ref)), name, ref];
          const model = this.models.get(name)!;
          if (!reported.has(name)) {
            reported.add(name);
            this.report("SEM014", `Model '${name}' is recursive (${cycle.join(" -> ")})`, model.name.location, {
              explanation: "Recursive models cannot be given finite examples or test data, so APIForge does not support them.",
            });
          }
        } else if (!state.has(ref)) {
          visit(ref, [...stack, name]);
        }
      }
      state.set(name, "done");
    };
    for (const name of this.modelRefs.keys()) if (!state.has(name)) visit(name, []);
  }

  // ----------------------------------------------------------- output

  private buildSymbols(): SymbolTable {
    const { program } = this;
    return {
      api: program.api ? { name: program.api.name.name, version: program.api.version.value } : undefined,
      models: [...this.models.values()].map((m) => ({
        name: m.name.name,
        fieldCount: m.fields.length,
        references: [...(this.modelRefs.get(m.name.name) ?? [])],
        referencedBy: [...(this.referencedModels.get(m.name.name) ?? [])],
        location: m.name.location,
      })),
      endpoints: program.endpoints.map((e) => ({
        name: e.name.name,
        method: e.method?.value.name,
        path: e.path?.value.value,
        pathParams: e.parameters.filter((p) => p.in === "path").map((p) => p.name.name),
        queryParams: e.parameters.filter((p) => p.in === "query").map((p) => p.name.name),
        requestFields: e.fields.length,
        responses: e.responses.map((r) => r.status.value),
        location: e.name.location,
      })),
    };
  }

  private report(
    code: DiagnosticCode,
    message: string,
    location: SourceLocation,
    extra: Partial<Pick<Diagnostic, "explanation" | "suggestion" | "context">> = {},
  ): void {
    this.diagnostics.push(makeDiagnostic(code, "semantic", message, location, extra));
  }
}

export function analyze(program: ProgramNode): SemanticResult {
  return new SemanticAnalyzer(program).analyze();
}
