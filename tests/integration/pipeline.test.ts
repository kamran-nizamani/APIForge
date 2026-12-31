import { afterAll, describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import SwaggerParser from "@apidevtools/swagger-parser";
import {
  analyze,
  buildIR,
  compile,
  generateJsonSchema,
  generateOpenApi,
  generateScenarios,
  generateTypeScript,
  parse,
  runScenarios,
  tokenize,
} from "@/compiler";
import { SAMPLES } from "@/config/samples";
import { compileOk } from "../compile-helpers";

describe("full pipeline on bundled samples", () => {
  for (const sample of SAMPLES.filter((s) => s.valid)) {
    describe(sample.name, () => {
      const result = compileOk(sample.source);

      it("passes every stage", () => {
        expect(result.stages.map((s) => [s.id, s.status])).toEqual([
          ["lexer", "passed"],
          ["parser", "passed"],
          ["semantic", "passed"],
          ["ir", "passed"],
          ["generate", "passed"],
          ["validate", "passed"],
        ]);
        expect(result.diagnostics.filter((d) => d.severity !== "info")).toEqual([]);
      });

      it("produces OpenAPI accepted by swagger-parser", async () => {
        await expect(SwaggerParser.validate(structuredClone(result.artifacts!.openapi) as never)).resolves.toBeTruthy();
      });

      it("executes every generated scenario with the expected outcome", () => {
        const runs = runScenarios(result.artifacts!.scenarios, result.artifacts!.jsonSchema);
        expect(runs.length).toBeGreaterThan(20);
        const failures = runs.filter((r) => !r.passed).map((r) => `${r.scenario.id}: expected ${r.scenario.expect}, got ${r.actual} ${JSON.stringify(r.issues)}`);
        expect(failures).toEqual([]);
      });
    });
  }

  it("blocks artifact generation and exposes one exact diagnostic for an incomplete exponent", () => {
    const source = 'API T VERSION "1.0.0"\r\nENDPOINT E { METHOD POST PATH "/x" FIELD value NUMBER RANGE 1e+ TO 2 REQUIRED RESPONSE 200 }';
    const result = compile(source);
    expect(result.success).toBe(false);
    expect(result.artifacts).toBeUndefined();
    const lexical = result.diagnostics.filter(d => d.stage === "lexer");
    expect(lexical.map(d => d.code)).toEqual(["LEX003"]);
    const range = lexical[0].location!;
    expect(source.slice(range.start.offset, range.end.offset)).toBe("1e+");
    expect(result.stages[0].status).toBe("failed");
    // Parser recovery intentionally still runs after lexical errors.
    expect(result.stages[1].status).toBe("failed");
    expect(result.stages.slice(2).every(stage => stage.status === "skipped")).toBe(true);
    expect(result.tokens.some(token => token.lexeme === "TO")).toBe(true);
  });

  it("reports the documented diagnostics for the invalid sample", () => {
    const broken = SAMPLES.find((s) => !s.valid)!;
    const result = compile(broken.source);
    expect(result.success).toBe(false);
    expect(result.diagnostics.map((d) => d.code)).toEqual([
      "SEM103",
      "SEM004",
      "SEM003",
      "SEM005",
      "SEM009",
      "SEM102",
      "SEM007",
      "SEM002",
      "SEM008",
      "SEM001",
      "SEM002",
      "SEM010",
      "SEM012",
    ]);
    expect(result.stages.map((s) => s.status)).toEqual(["passed", "passed", "failed", "skipped", "skipped", "skipped"]);
    expect(result.ir).toBeUndefined();
    expect(result.artifacts).toBeUndefined();
    // Every diagnostic location must point at real source text.
    for (const d of result.diagnostics) {
      const { start, end } = d.location!;
      const line = broken.source.split("\n")[start.line - 1];
      expect(line, d.code).toBeDefined();
      expect(broken.source.slice(start.offset, end.offset).length).toBeGreaterThan(0);
      expect(broken.source.slice(0, start.offset).split("\n").length).toBe(start.line);
    }
  });
});

describe("stage hand-off", () => {
  const source = SAMPLES[0].source;
  const result = compileOk(source);

  it("feeds each stage's output into the next", () => {
    const lex = tokenize(source);
    expect(result.tokens).toEqual(lex.tokens);
    const parsed = parse(lex.tokens);
    expect(result.ast).toEqual(parsed.ast);
    expect(analyze(parsed.ast).diagnostics).toEqual([]);
    const ir = buildIR(parsed.ast);
    expect(result.ir).toEqual(ir);
    expect(result.artifacts!.openapi).toEqual(generateOpenApi(ir));
    expect(result.artifacts!.jsonSchema).toEqual(generateJsonSchema(ir));
    expect(result.artifacts!.files.find((f) => f.id === "typescript")!.content).toBe(generateTypeScript(ir));
    expect(result.artifacts!.scenarios).toEqual(generateScenarios(ir));
  });

  it("generators reflect source changes (no hardcoded output)", () => {
    const changed = compileOk(source.replace("RANGE 16 TO 60", "RANGE 18 TO 65"));
    const age = (changed.artifacts!.jsonSchema.$defs.Student as { properties: Record<string, unknown> }).properties.age;
    expect(age).toEqual({ type: "integer", minimum: 18, maximum: 65 });
    expect(changed.sourceHash).not.toBe(result.sourceHash);
  });

  it("records measured stage durations only for stages that ran", () => {
    const failed = compile("API X VERSION");
    expect(failed.stages.find((s) => s.id === "parser")!.status).toBe("failed");
    for (const s of failed.stages) {
      if (s.status === "skipped") expect(s.durationMs).toBeUndefined();
      else expect(typeof s.durationMs).toBe("number");
    }
  });
});

describe("robustness", () => {
  it("never throws for malformed input and never reports success with errors", () => {
    let seed = 42;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const alphabet = ['API', 'ENDPOINT', 'FIELD', 'METHOD', 'GET', 'PATH', '"/a/{x}"', 'PARAM', 'x', 'STRING', '{', '}', '[', ']', ',', 'RANGE', '1', 'TO', '-2.5', 'REQUIRED', 'ENUM', 'RESPONSE', '200', 'OBJECT', 'ARRAY', 'OF', 'MODEL', '@', '"', '\n'];
    for (let i = 0; i < 400; i++) {
      const src = Array.from({ length: 1 + Math.floor(rand() * 40) }, () => alphabet[Math.floor(rand() * alphabet.length)]).join(" ");
      const r = compile(src);
      if (r.success) expect(r.diagnostics.some((d) => d.severity === "error")).toBe(false);
      else expect(r.diagnostics.length).toBeGreaterThan(0);
    }
  });

  it("handles a large contract quickly", () => {
    const endpoints = Array.from({ length: 300 }, (_, i) => `ENDPOINT E${i} {\n  METHOD POST\n  PATH "/r${i}/{id}"\n  PARAM id STRING\n  FIELD name STRING REQUIRED MIN_LENGTH 1 MAX_LENGTH 40\n  FIELD n INTEGER RANGE 0 TO 9\n  RESPONSE 201 { FIELD id STRING REQUIRED }\n}`).join("\n");
    const t = performance.now();
    const r = compileOk(`API Big VERSION "1.0.0"\n${endpoints}`);
    const ms = performance.now() - t;
    expect(r.ir!.endpoints).toHaveLength(300);
    expect(ms).toBeLessThan(5000);
  });
});

describe("generated TypeScript artifacts compile together", () => {
  const dir = path.join(process.cwd(), "tests", ".tmp-generated");
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  // The original generator successfully compiled these DSL contracts, but the
  // resulting module had TS1262, TS1003 or TS1110 when checked by TypeScript.
  it.each(["await", "infer", "keyof", "readonly", "unique"])(
    "rejects model name %s before emitting invalid TypeScript",
    (name) => {
      const source = `API Reserved VERSION "1.0.0"
MODEL ${name} { FIELD value STRING }
ENDPOINT Inspect { METHOD POST PATH "/inspect" FIELD item ${name} RESPONSE 200 }`;
      const result = compile(source);
      expect(result.success).toBe(false);
      expect(result.artifacts).toBeUndefined();
      const diagnostic = result.diagnostics.find(d => d.code === "SEM021");
      expect(diagnostic?.location?.start).toMatchObject({ line: 2, column: 7 });
      expect(source.slice(diagnostic!.location!.start.offset, diagnostic!.location!.end.offset)).toBe(name);
      expect(result.stages.find(s => s.id === "generate")?.status).toBe("skipped");
    },
  );

  it("types + validators + schema type-check when model names collide with helper identifiers", () => {
    fs.mkdirSync(dir, { recursive: true });
    const source = `API Collision VERSION "1.0.0"
MODEL Array { FIELD value STRING }
MODEL Record { FIELD value STRING }
MODEL Ajv2020 { FIELD value STRING }
MODEL addFormats { FIELD value STRING }
MODEL schema { FIELD value STRING }
MODEL ajv { FIELD value STRING }
MODEL BUNDLE_ID { FIELD value STRING }
MODEL ContractTypes { FIELD value STRING }
MODEL validateArray { FIELD value STRING }
MODEL intrinsic { FIELD value STRING }
MODEL abstract { FIELD value STRING }
ENDPOINT infer {
  METHOD POST PATH "/inspect"
  FIELD arrayModel Array
  FIELD recordModel Record
  FIELD ajvModel Ajv2020
  FIELD formatsModel addFormats
  FIELD schemaModel schema
  FIELD instanceModel ajv
  FIELD bundleModel BUNDLE_ID
  FIELD typesModel ContractTypes
  FIELD validatorModel validateArray
  FIELD intrinsicModel intrinsic
  FIELD abstractModel abstract
  FIELD await STRING
  FIELD infer STRING
  FIELD keyof STRING
  FIELD readonly STRING
  FIELD unique STRING
  FIELD items ARRAY OF OBJECT { FIELD value STRING }
  FIELD empty OBJECT {}
  RESPONSE 200 ARRAY { FIELD value STRING }
}`;
    const result = compileOk(source);
    for (const f of result.artifacts!.files) fs.writeFileSync(path.join(dir, f.fileName), f.content);
    const files = result.artifacts!.files.filter((f) => f.fileName.endsWith(".ts")).map((f) => path.join(dir, f.fileName));
    const program = ts.createProgram(files, {
      strict: true, noEmit: true, target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler, resolveJsonModule: true, esModuleInterop: true, skipLibCheck: true, types: [],
    });
    expect(ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"))).toEqual([]);
  });

  it("types + validators + schema type-check against real ajv typings", () => {
    fs.mkdirSync(dir, { recursive: true });
    const result = compileOk(SAMPLES.find((s) => s.id === "storefront")!.source);
    for (const f of result.artifacts!.files) fs.writeFileSync(path.join(dir, f.fileName), f.content);
    const files = result.artifacts!.files.filter((f) => f.fileName.endsWith(".ts")).map((f) => path.join(dir, f.fileName));
    const program = ts.createProgram(files, {
      strict: true,
      noEmit: true,
      target: ts.ScriptTarget.ES2020,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      resolveJsonModule: true,
      esModuleInterop: true,
      skipLibCheck: true,
      types: [],
    });
    const diagnostics = ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n"));
    expect(diagnostics).toEqual([]);
  });
});

describe("nonzero numeric literals must not disappear into zero", () => {
  it.each(["RANGE 1e-999 TO 1", "RANGE -1e-999 TO 1", "ENUM [2e-324]"])(
    "blocks artifact generation for %s",
    (constraint) => {
      const source = `API Underflow VERSION "1.0.0"
ENDPOINT Check { METHOD POST PATH "/check" FIELD value NUMBER REQUIRED ${constraint} RESPONSE 200 }`;
      const result = compile(source);
      // A nonzero bound or enum must not silently export the number zero.
      expect(result.success).toBe(false);
      expect(result.artifacts).toBeUndefined();
      expect(result.diagnostics.find(d => d.code === "LEX003")?.message).toMatch(/underflows to zero/);
      expect(result.stages.find(s => s.id === "generate")?.status).toBe("skipped");
    },
  );

  it("exports zero and a minimum positive float without replacing either", () => {
    const result = compileOk(`API Tiny VERSION "1.0.0"
ENDPOINT Check { METHOD POST PATH "/check" FIELD value NUMBER REQUIRED RANGE 0e-999 TO 5e-324 RESPONSE 200 }`);
    expect(result.artifacts!.jsonSchema.$defs.CheckRequest).toMatchObject({
      properties: { value: { minimum: 0, maximum: Number.MIN_VALUE } },
    });
    expect(runScenarios(result.artifacts!.scenarios, result.artifacts!.jsonSchema).every(r => r.passed)).toBe(true);
  });
});
