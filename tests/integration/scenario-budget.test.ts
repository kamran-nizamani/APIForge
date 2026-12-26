import { describe, expect, it } from "vitest";
import { compile, ExampleFactory, generateScenarios, runScenarios } from "@/compiler";
import type { IRSchema } from "@/compiler/ir/types";
import { compileOk } from "../compile-helpers";

const source = (fields: string) =>
  `API T VERSION "1.0.0"\nENDPOINT E { METHOD POST PATH "/x" ${fields} RESPONSE 200 }`;

describe("bounded scenario generation", () => {
  it("bounds nested examples without allocating large payloads; subsequent calls start fresh", () => {
    const schema: IRSchema = { kind: "array", minItems: 4, items: {
      kind: "array", minItems: 4, items: { kind: "string", minLength: 30 },
    } };
    const factory = new ExampleFactory([], 150);
    expect(() => factory.example(schema, "full")).toThrow(/example generation budget/i);
    expect(factory.example({ kind: "string" }, "full")).toBe("example-value");
    expect(factory.example({ kind: "string" }, "full")).toBe("example-value");
  });

  it("caps cumulative example and clone work across generated scenarios", () => {
    const result = compileOk(source("FIELD a STRING MIN_LENGTH 30 REQUIRED FIELD b INTEGER RANGE 0 TO 10 REQUIRED"));
    const ir = result.ir!;
    expect(() => generateScenarios(ir, { maxSuiteUnits: 300 })).toThrow(/scenario generation budget/i);
    const normal = generateScenarios(ir);
    expect(normal).toEqual(result.artifacts!.scenarios);
    expect(runScenarios(normal, result.artifacts!.jsonSchema).every(run => run.passed)).toBe(true);
  });

  it("uses one suite budget across endpoint targets", () => {
    const result = compileOk(`API T VERSION "1.0.0"
       ENDPOINT A { METHOD POST PATH "/a" FIELD a STRING MIN_LENGTH 30 REQUIRED RESPONSE 200 }
       ENDPOINT B { METHOD POST PATH "/b" FIELD a STRING MIN_LENGTH 30 REQUIRED RESPONSE 200 }`);
    const ir = result.ir!;
    const limits = { maxSuiteUnits: 1500 };
    for (const endpoint of ir.endpoints) expect(() => generateScenarios({ ...ir, endpoints: [endpoint] }, limits)).not.toThrow();
    expect(() => generateScenarios(ir, limits)).toThrow(/scenario generation budget/i);
  });

  it("reports an honest generation-stage failure for a semantically valid bounded-size fixture", () => {
    // The individual constraints are valid. Their product is about 300 KB,
    // not an intentionally enormous or crashing test case.
    const contract = `API T VERSION "1.0.0"
      MODEL Cell { FIELD text STRING MIN_LENGTH 30000 REQUIRED }
      ENDPOINT E { METHOD POST PATH "/x" FIELD cells ARRAY OF Cell MIN_ITEMS 10 REQUIRED RESPONSE 200 }`;
    expect(compile(contract, { analyzeOnly: true }).success).toBe(true);
    const result = compile(contract);
    expect(result.success).toBe(false);
    expect(result.diagnostics.some(d => d.code === "GEN001" && /example generation budget/i.test(d.message))).toBe(true);
    expect(result.stages.find(s => s.id === "generate")?.status).toBe("failed");
    expect(result.stages.find(s => s.id === "validate")?.status).toBe("skipped");
    expect(result.artifacts).toBeUndefined();
  });
});
