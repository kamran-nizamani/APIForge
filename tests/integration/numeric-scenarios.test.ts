import { describe, expect, it } from "vitest";
import { runScenarios } from "@/compiler";
import { compileOk } from "../compile-helpers";

const contract = (fields: string) =>
  `API T VERSION "1.0.0"\nENDPOINT E { METHOD POST PATH "/x" ${fields} RESPONSE 200 }`;

describe("numeric scenario boundaries", () => {
  it("moves strictly outside large finite bounds and produces a fractional integer violation", () => {
    const result = compileOk(contract(`
      FIELD large NUMBER RANGE 1e20 TO 1e20 REQUIRED
      FIELD negative NUMBER RANGE -1e20 TO -1e20 REQUIRED
      FIELD integral INTEGER RANGE 9007199254740991 TO 9007199254740991 REQUIRED
    `));
    const { scenarios, jsonSchema } = result.artifacts!;
    const runs = runScenarios(scenarios, jsonSchema);
    expect(runs.filter(run => !run.passed).map(run => run.scenario.id)).toEqual([]);
    for (const name of ["large", "negative", "integral"]) {
      expect(scenarios.scenarios.find(s => s.violation?.instancePath === "/" + name && s.category === "below-minimum")).toBeDefined();
      expect(scenarios.scenarios.find(s => s.violation?.instancePath === "/" + name && s.category === "above-maximum")).toBeDefined();
    }
    const fraction = scenarios.scenarios.find(s => s.category === "non-integer");
    expect(Number.isInteger((fraction?.input as { integral: number }).integral)).toBe(false);
  });

  it("uses a finite value absent from a numeric enum even when max + 1 is unchanged", () => {
    const result = compileOk(contract(`
      FIELD extreme NUMBER ENUM [0, 1, 1e20, 1.7976931348623157e308] REQUIRED
    `));
    const { scenarios, jsonSchema } = result.artifacts!;
    const bad = scenarios.scenarios.find(s => s.category === "invalid-enum")!;
    const value = (bad.input as { extreme: number }).extreme;
    expect(Number.isFinite(value)).toBe(true);
    expect([0, 1, 1e20, Number.MAX_VALUE]).not.toContain(value);
    expect(runScenarios(scenarios, jsonSchema).every(run => run.passed)).toBe(true);
    expect(JSON.parse(JSON.stringify(bad.input))).toEqual(bad.input);
  });

  it("omits impossible finite violations at the ends of the finite JavaScript number domain", () => {
    const result = compileOk(contract(`
      FIELD extreme NUMBER RANGE -1.7976931348623157e308 TO 1.7976931348623157e308 REQUIRED
      FIELD justBelow NUMBER RANGE 1.7976931348623155e308 TO 1.7976931348623155e308 REQUIRED
    `));
    const { scenarios, jsonSchema } = result.artifacts!;
    expect(scenarios.scenarios.some(s => s.violation?.instancePath === "/extreme" &&
      (s.category === "below-minimum" || s.category === "above-maximum"))).toBe(false);
    expect(scenarios.scenarios.some(s => s.violation?.instancePath === "/justBelow" && s.category === "above-maximum")).toBe(true);
    expect(runScenarios(scenarios, jsonSchema).every(run => run.passed)).toBe(true);
    expect(JSON.parse(JSON.stringify(scenarios))).toEqual(scenarios);
  });
});
