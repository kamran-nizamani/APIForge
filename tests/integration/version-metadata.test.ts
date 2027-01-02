import { describe, expect, it } from "vitest";
import ts from "typescript";
import { compileOk } from "../compile-helpers";

describe("generated TypeScript metadata", () => {
  it.each([
    ["escaped LF", "\\n", "\n"],
    ["escaped CR", "\\r", "\r"],
    ["escaped CRLF", "\\r\\n", "\r\n"],
    ["Unicode line separator", "\u2028", "\u2028"],
    ["Unicode paragraph separator", "\u2029", "\u2029"],
  ])("keeps %s inside the generated header", (_, encoded, decoded) => {
    const endpoint = 'ENDPOINT List { METHOD GET PATH "/items" RESPONSE 200 }';
    const baseline = compileOk('API Demo VERSION "1.0.0"\n' + endpoint);
    const result = compileOk('API Demo VERSION "1.0.0' + encoded + 'release candidate"\n' + endpoint);
    expect(result.artifacts!.openapi.info.version).toBe("1.0.0" + decoded + "release candidate");
    expect(result.diagnostics.some((d) => d.code === "SEM103")).toBe(true);
    for (const id of ["typescript", "validators"]) {
      const original = baseline.artifacts!.files.find((f) => f.id === id)!.content;
      const generated = result.artifacts!.files.find((f) => f.id === id)!;
      expect(generated.content.split(/[\r\n\u2028\u2029]/, 1)[0]).toContain("release candidate");
      const parse = (content: string) => ts.createSourceFile(generated.fileName, content, ts.ScriptTarget.Latest, true);
      expect(ts.transpileModule(generated.content, { reportDiagnostics: true }).diagnostics).toEqual([]);
      expect(parse(generated.content).statements.map((s) => s.kind)).toEqual(parse(original).statements.map((s) => s.kind));
    }
  });
});
