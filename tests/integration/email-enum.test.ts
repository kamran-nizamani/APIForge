import { describe, expect, it } from "vitest";
import { compile, runScenarios, RuntimeValidator } from "@/compiler";
import { compileOk } from "../compile-helpers";

function source(field: string) {
  return `API T VERSION "1.0.0"\nENDPOINT E { METHOD POST PATH "/x" ${field} RESPONSE 200 }`;
}

describe("EMAIL enumeration consistency", () => {
  it.each(["a..b@example.com", "a@-example.com", "a@example.com.", "a@b..com"])("rejects runtime-invalid email enum %s at its source", (email) => {
    const runtimeContract = compileOk(source("FIELD e STRING EMAIL REQUIRED"));
    const runtime = new RuntimeValidator(runtimeContract.artifacts!.jsonSchema);
    expect(runtime.validate("ERequest", { e: email }).issues.map(issue => issue.keyword)).toContain("format");
    const literal = JSON.stringify(email);
    const text = source(`FIELD e STRING EMAIL ENUM [${literal}] REQUIRED`);
    const result = compile(text);
    expect(result.success).toBe(false);
    expect(result.artifacts).toBeUndefined();
    const errors = result.diagnostics.filter(d => d.severity === "error");
    expect(errors.map(d => d.code)).toEqual(["SEM009"]);
    const range = errors[0].location!;
    expect(text.slice(range.start.offset, range.end.offset)).toBe(literal);
  });

  it("rejects an invalid email after a valid enum entry, including array items", () => {
    const result = compile(source('FIELD e ARRAY OF STRING EMAIL ENUM ["a@example.com", "a..b@example.com"]'));
    expect(result.diagnostics.map(d => d.code)).toEqual(["SEM009"]);
    expect(result.artifacts).toBeUndefined();
  });

  it("accepts runtime-valid dotted and plus-address enums", () => {
    const result = compileOk(source('FIELD e STRING EMAIL ENUM ["a.b+tag@example.com", "A@B.CO"] REQUIRED'));
    expect(runScenarios(result.artifacts!.scenarios, result.artifacts!.jsonSchema).filter(r => !r.passed)).toEqual([]);
    const runtime = new RuntimeValidator(result.artifacts!.jsonSchema);
    expect(runtime.validate("ERequest", { e: "A@B.CO" }).valid).toBe(true);
  });

  it("does not impose EMAIL format on ordinary string enums", () => {
    const result = compileOk(source('FIELD e STRING ENUM ["a..b@example.com"] REQUIRED'));
    expect(runScenarios(result.artifacts!.scenarios, result.artifacts!.jsonSchema).filter(r => !r.passed)).toEqual([]);
  });
});
