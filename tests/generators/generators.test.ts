import { describe, expect, it } from "vitest";
import SwaggerParser from "@apidevtools/swagger-parser";
import ts from "typescript";
import {
  compile,
  generateJsonSchema,
  generateOpenApi,
  generateScenarios,
  generateTypeScript,
  generateValidators,
  openApiToYaml,
} from "@/compiler";
import { buildIR } from "@/compiler/ir/builder";
import { parse as parseYaml } from "yaml";
import { validateOpenApi } from "@/compiler/validation/artifacts";
import { API, parseSource } from "../helpers";

const SOURCE = `${API}MODEL Student {
  FIELD id STRING REQUIRED
  FIELD email STRING EMAIL REQUIRED
  FIELD age INTEGER RANGE 16 TO 60
}
ENDPOINT CreateStudent {
  METHOD POST
  PATH "/students"
  FIELD name STRING REQUIRED MIN_LENGTH 3 MAX_LENGTH 30
  FIELD email STRING EMAIL REQUIRED
  FIELD age INTEGER RANGE 16 TO 60
  FIELD role STRING ENUM ["admin", "student", "teacher"]
  FIELD tags ARRAY OF STRING MAX_ITEMS 3
  FIELD address OBJECT { FIELD city STRING REQUIRED } REQUIRED
  RESPONSE 201 { FIELD student Student REQUIRED }
  RESPONSE 422
}
ENDPOINT GetStudent {
  METHOD GET
  PATH "/students/{studentId}"
  PARAM studentId STRING REQUIRED
  QUERY verbose BOOLEAN
  RESPONSE 200 { FIELD student Student REQUIRED }
}
ENDPOINT ListStudents {
  METHOD GET
  PATH "/students"
  RESPONSE 200 ARRAY { FIELD id STRING REQUIRED }
}`;

const doc = buildIR(parseSource(SOURCE).ast);

describe("OpenAPI generator", () => {
  const api = generateOpenApi(doc);

  it("emits OpenAPI 3.1 metadata, paths and methods", () => {
    expect(api.openapi).toBe("3.1.0");
    expect(api.info).toEqual({ title: "Test", version: "1.0.0" });
    expect(Object.keys(api.paths)).toEqual(["/students", "/students/{studentId}"]);
    expect(Object.keys(api.paths["/students"])).toEqual(["post", "get"]);
    expect(api.paths["/students"].post.operationId).toBe("CreateStudent");
  });

  it("emits request bodies, parameters and responses", () => {
    const post = api.paths["/students"].post as Record<string, any>;
    expect(post.requestBody).toEqual({ required: true, content: { "application/json": { schema: { $ref: "#/components/schemas/CreateStudentRequest" } } } });
    expect(post.responses["422"]).toEqual({ description: "Unprocessable Content" });
    const get = api.paths["/students/{studentId}"].get as Record<string, any>;
    expect(get.parameters).toEqual([
      { name: "studentId", in: "path", required: true, schema: { type: "string" } },
      { name: "verbose", in: "query", required: false, schema: { type: "boolean" } },
    ]);
  });

  it("emits component schemas with constraints and required lists", () => {
    const req = api.components.schemas.CreateStudentRequest as Record<string, any>;
    expect(req.required).toEqual(["name", "email", "address"]);
    expect(req.additionalProperties).toBe(false);
    expect(req.properties.name).toEqual({ type: "string", minLength: 3, maxLength: 30 });
    expect(req.properties.email).toEqual({ type: "string", format: "email" });
    expect(req.properties.age).toEqual({ type: "integer", minimum: 16, maximum: 60 });
    expect(req.properties.role).toEqual({ type: "string", enum: ["admin", "student", "teacher"] });
    expect(req.properties.tags).toEqual({ type: "array", items: { type: "string" }, maxItems: 3 });
    expect((api.components.schemas.CreateStudentResponse201 as any).properties.student).toEqual({ $ref: "#/components/schemas/Student" });
    expect(api.components.schemas.ListStudentsResponse200).toMatchObject({ type: "array", items: { type: "object" } });
  });

  it("passes the bundled OpenAPI 3.1 schema validator", () => {
    expect(validateOpenApi(api)).toMatchObject({ status: "passed", errors: [] });
  });

  it("passes @apidevtools/swagger-parser validation (independent validator)", async () => {
    await expect(SwaggerParser.validate(structuredClone(api) as any)).resolves.toBeTruthy();
  });

  it("detects invalid documents (the validator is not a no-op)", () => {
    const broken = structuredClone(api) as any;
    delete broken.info;
    broken.paths["/students/{studentId}"].get.parameters[0].required = false;
    const check = validateOpenApi(broken);
    expect(check.status).toBe("failed");
    expect(check.errors.join("\n")).toContain("must be required");
  });

  it("round-trips through YAML", () => {
    expect(parseYaml(openApiToYaml(api))).toEqual(api);
  });
});

describe("JSON Schema generator", () => {
  const bundle = generateJsonSchema(doc);

  it("emits a draft 2020-12 bundle", () => {
    expect(bundle.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(bundle.$id).toBe("urn:apiforge:test:1.0.0");
    expect(Object.keys(bundle.$defs)).toEqual([
      "Student",
      "CreateStudentRequest",
      "CreateStudentResponse201",
      "GetStudentParameters",
      "GetStudentResponse200",
      "ListStudentsResponse200",
    ]);
  });

  it("keeps every DSL constraint", () => {
    const s = bundle.$defs.Student as any;
    expect(s).toEqual({
      type: "object",
      properties: {
        id: { type: "string" },
        email: { type: "string", format: "email" },
        age: { type: "integer", minimum: 16, maximum: 60 },
      },
      required: ["id", "email"],
      additionalProperties: false,
    });
    expect((bundle.$defs.CreateStudentRequest as any).properties.address).toEqual({
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
      additionalProperties: false,
    });
    expect(bundle.$defs.GetStudentParameters).toEqual({
      type: "object",
      properties: { studentId: { type: "string" }, verbose: { type: "boolean" } },
      required: ["studentId"],
      additionalProperties: false,
    });
    expect((bundle.$defs.GetStudentResponse200 as any).properties.student).toEqual({ $ref: "#/$defs/Student" });
  });
});

function typeCheck(code: string): string[] {
  const fileName = "generated.ts";
  const options: ts.CompilerOptions = { strict: true, noEmit: true, target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext, lib: ["lib.es2020.d.ts"], types: [] };
  const host = ts.createCompilerHost(options);
  const original = host.getSourceFile;
  host.getSourceFile = (name, lang, ...rest) =>
    name === fileName ? ts.createSourceFile(name, code, lang) : original.call(host, name, lang, ...rest);
  const program = ts.createProgram([fileName], options, host);
  return ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
}

describe("TypeScript generator", () => {
  const code = generateTypeScript(doc);

  it("maps required and optional fields correctly", () => {
    expect(code).toContain("export interface CreateStudentRequest {");
    expect(code).toMatch(/\n  name: string;/);
    expect(code).toMatch(/\n  age\?: number;/);
    expect(code).toMatch(/\n  role\?: "admin" \| "student" \| "teacher";/);
    expect(code).toMatch(/\n  tags\?: string\[\];/);
    expect(code).toMatch(/\n  address: \{\n    city: string;\n  \};/);
    expect(code).toContain("export type ListStudentsResponse200 = ({");
    expect(code).toContain("export interface GetStudentPathParams {\n  studentId: string;\n}");
    expect(code).toContain("export interface GetStudentQueryParams {\n  verbose?: boolean;\n}");
    expect(code).toContain('CreateStudent: { method: "POST", path: "/students" },');
  });

  it("documents constraints in JSDoc", () => {
    expect(code).toContain("   * @minLength 3\n   * @maxLength 30");
    expect(code).toContain("/** @format email */");
  });

  it("type-checks with the TypeScript compiler in strict mode", () => {
    expect(typeCheck(code)).toEqual([]);
  });

  it.each([
    ["escaped LF", 'release\\npreview', "release\npreview"],
    ["escaped CR", 'release\\rpreview', "release\rpreview"],
    ["Unicode line separator", "release\u2028preview", "release\u2028preview"],
    ["Unicode paragraph separator", "release\u2029preview", "release\u2029preview"],
  ])("keeps %s in version metadata out of generated TypeScript source lines", (_label, version, decoded) => {
    const result = compile(`API Test VERSION "${version}"\nENDPOINT E { METHOD GET PATH "/" RESPONSE 200 }`);
    expect(result.success).toBe(true);
    expect(result.artifacts!.openapi.info.version).toBe(decoded);
    const types = result.artifacts!.files.find((f) => f.id === "typescript")!.content;
    const validators = result.artifacts!.files.find((f) => f.id === "validators")!.content;
    expect(typeCheck(types)).toEqual([]);
    expect(ts.transpileModule(validators, { reportDiagnostics: true }).diagnostics).toEqual([]);
    expect(types.split(/\r\n|[\r\n\u2028\u2029]/)[1]).toBe("// Do not edit by hand: change the contract and recompile.");
    expect(validators.split(/\r\n|[\r\n\u2028\u2029]/)[1]).toContain("// Runtime validators");
  });

  it("escapes comment terminators in descriptions", () => {
    const evil = buildIR(parseSource(`${API}MODEL M { DESCRIPTION "end */ here" FIELD a STRING DESCRIPTION "x */ y" }\nENDPOINT E { METHOD GET PATH "/" RESPONSE 200 { FIELD m M } }`).ast);
    const out = generateTypeScript(evil);
    expect(out).not.toContain("end */ here");
    expect(typeCheck(out)).toEqual([]);
  });
});

describe("validators generator", () => {
  it("emits an Ajv module that references the schema bundle and the types", () => {
    const code = generateValidators(doc);
    expect(code).toContain('import Ajv2020 from "ajv/dist/2020";');
    expect(code).toContain('import schema from "./test.schema.json";');
    expect(code).toContain('import type * as ContractTypes from "./test.types";');
    expect(code).toContain("export const validateCreateStudentRequest = ajv.compile<ContractTypes.CreateStudentRequest>({ $ref: `${BUNDLE_ID}#/$defs/CreateStudentRequest` });");
    expect(code).toContain("export const validateGetStudentParameters = ajv.compile({ $ref: `${BUNDLE_ID}#/$defs/GetStudentParameters` });");
    expect(ts.transpileModule(code, { reportDiagnostics: true }).diagnostics).toEqual([]);
  });
});

describe("test scenario generator", () => {
  const suite = generateScenarios(doc);
  const by = (id: string) => suite.scenarios.find((s) => s.id === id)!;

  it("derives scenarios from every request, parameter set and response body", () => {
    const schemas = new Set(suite.scenarios.map((s) => s.schema));
    expect([...schemas]).toEqual(["CreateStudentRequest", "CreateStudentResponse201", "GetStudentParameters", "GetStudentResponse200", "ListStudentsResponse200"]);
  });

  it("produces valid full and minimal examples", () => {
    expect(by("CreateStudent.request.valid-full").input).toEqual({
      name: "example-name",
      email: "user@example.com",
      age: 16,
      role: "admin",
      tags: ["example-tags"],
      address: { city: "example-city" },
    });
    expect(by("CreateStudent.request.valid-minimal").input).toEqual({ name: "example-name", email: "user@example.com", address: { city: "example-city" } });
  });

  it("covers missing fields, wrong types, email, boundaries and enums", () => {
    const categories = new Set(suite.scenarios.filter((s) => s.schema === "CreateStudentRequest").map((s) => s.category));
    for (const c of ["missing-required", "wrong-type", "non-integer", "invalid-email", "below-minimum", "above-maximum", "too-short", "too-long", "invalid-enum", "too-many-items", "unknown-property"]) {
      expect(categories, c).toContain(c);
    }
    expect(suite.scenarios.find((s) => s.description === "'age' is above the RANGE maximum 60")!.input).toMatchObject({ age: 61 });
    expect(suite.scenarios.find((s) => s.description === "Required field 'address.city' is missing")).toMatchObject({
      expect: "invalid",
      violation: { instancePath: "/address", keyword: "required" },
    });
  });

  it("generates response structure checks, including array bodies", () => {
    expect(by("ListStudents.response.200.valid-full").input).toEqual([{ id: "example-id" }]);
    expect(suite.scenarios.some((s) => s.schema === "ListStudentsResponse200" && s.violation?.instancePath === "/0" && s.violation.keyword === "required")).toBe(true);
  });

  it("labels scenarios as generated, not executed", () => {
    expect(suite.note).toMatch(/not been executed/);
  });
});
