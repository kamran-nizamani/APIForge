import { describe, expect, it } from "vitest";
import { tokenize } from "@/compiler/lexer/lexer";
import { KEYWORDS } from "@/compiler/lexer/tokens";

const types = (src: string) => tokenize(src).tokens.map((t) => t.type);

describe("lexer", () => {
  it("recognises every keyword", () => {
    const { tokens, diagnostics } = tokenize(KEYWORDS.join(" "));
    expect(diagnostics).toEqual([]);
    expect(tokens.slice(0, -1).map((t) => [t.type, t.lexeme])).toEqual(KEYWORDS.map((k) => ["KEYWORD", k]));
    expect(tokens.at(-1)!.type).toBe("EOF");
  });

  it("treats keywords as case-sensitive and lowers others to identifiers", () => {
    const { tokens } = tokenize("api Api API studentId _x9");
    expect(tokens.map((t) => t.type)).toEqual(["IDENTIFIER", "IDENTIFIER", "KEYWORD", "IDENTIFIER", "IDENTIFIER", "EOF"]);
  });

  it("decodes strings and escapes", () => {
    const { tokens, diagnostics } = tokenize('"a\\"b\\\\c\\n" "/students/{id}"');
    expect(diagnostics).toEqual([]);
    expect(tokens[0]).toMatchObject({ type: "STRING", lexeme: '"a\\"b\\\\c\\n"', value: 'a"b\\c\n' });
    expect(tokens[1]).toMatchObject({ type: "STRING", value: "/students/{id}" });
  });

  it("distinguishes integers from numbers, including negatives and exponents", () => {
    const { tokens, diagnostics } = tokenize("16 -3 9.99 1e3 -2.5E-2 0");
    expect(diagnostics).toEqual([]);
    expect(tokens.slice(0, -1).map((t) => [t.type, t.value])).toEqual([
      ["INTEGER", 16],
      ["INTEGER", -3],
      ["NUMBER", 9.99],
      ["NUMBER", 1000],
      ["NUMBER", -0.025],
      ["INTEGER", 0],
    ]);
  });

  it("tokenises punctuation", () => {
    expect(types('{ } [ "a", "b" ]')).toEqual(["LBRACE", "RBRACE", "LBRACKET", "STRING", "COMMA", "STRING", "RBRACKET", "EOF"]);
  });

  it("skips whitespace and // comments but records comments", () => {
    const result = tokenize("// header\nAPI // trailing\n\tX");
    expect(result.tokens.map((t) => t.lexeme)).toEqual(["API", "X", ""]);
    expect(result.comments.map((c) => [c.text, c.line, c.column])).toEqual([
      ["// header", 1, 1],
      ["// trailing", 2, 5],
    ]);
  });

  it("tracks line, column and offsets", () => {
    const src = 'API X\n  VERSION "1"\r\nENDPOINT';
    const { tokens } = tokenize(src);
    expect(tokens.map((t) => [t.lexeme, t.line, t.column, t.start, t.end])).toEqual([
      ["API", 1, 1, 0, 3],
      ["X", 1, 5, 4, 5],
      ["VERSION", 2, 3, 8, 15],
      ['"1"', 2, 11, 16, 19],
      ["ENDPOINT", 3, 1, 21, 29],
      ["", 3, 9, 29, 29],
    ]);
    for (const t of tokens) expect(src.slice(t.start, t.end)).toBe(t.lexeme);
  });

  it("reports invalid characters with exact positions and keeps scanning", () => {
    const { tokens, diagnostics } = tokenize("API @ X\n  $");
    expect(diagnostics.map((d) => [d.code, d.location!.start.line, d.location!.start.column])).toEqual([
      ["LEX001", 1, 5],
      ["LEX001", 2, 3],
    ]);
    expect(tokens.map((t) => t.lexeme)).toEqual(["API", "X", ""]);
  });

  it("reports parentheses as invalid characters (not part of the grammar)", () => {
    expect(tokenize("(").diagnostics[0].code).toBe("LEX001");
  });

  it("reports unterminated strings", () => {
    const { diagnostics } = tokenize('PATH "/students\nMETHOD');
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ code: "LEX002", location: { start: { line: 1, column: 6 } } });
  });

  it("reports invalid escapes", () => {
    expect(tokenize('"\\q"').diagnostics.map((d) => d.code)).toEqual(["LEX004"]);
  });

  it("reports malformed and out-of-range numbers", () => {
    expect(tokenize("12abc").diagnostics[0]).toMatchObject({ code: "LEX003", message: "Malformed number literal '12abc'" });
    expect(tokenize("1.2.3").diagnostics[0].code).toBe("LEX003");
    expect(tokenize("99999999999999999999").diagnostics[0].code).toBe("LEX003");
    expect(tokenize("1e999").diagnostics[0].code).toBe("LEX003");
  });

  it.each(["1e+", "1e-", "-2.5E+", "1E-abc", "1.e+2", "1.2.3e-4"])(
    "reports the full malformed numeric literal %s once and resumes after it",
    (literal) => {
      const source = `API X\r\n  ${literal}, -3 // tail\r\nVERSION "1"`;
      const { tokens, diagnostics, comments } = tokenize(source);
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]).toMatchObject({
        code: "LEX003",
        message: `Malformed number literal '${literal}'`,
        location: {
          start: { line: 2, column: 3, offset: 9 },
          end: { line: 2, column: 3 + literal.length, offset: 9 + literal.length },
        },
      });
      expect(tokens.map((t) => t.lexeme)).toEqual(["API", "X", ",", "-3", "VERSION", '"1"', ""]);
      expect(comments.map((c) => c.text)).toEqual(["// tail"]);
    },
  );

  it("keeps neighboring signed numbers and valid exponent signs separate", () => {
    const { tokens, diagnostics } = tokenize("1e+2,-3 1e-2 1-2 1e+-3");
    expect(diagnostics.map((d) => d.code)).toEqual(["LEX003"]);
    expect(tokens.map((t) => t.lexeme)).toEqual(["1e+2", ",", "-3", "1e-2", "1", "-2", "-3", ""]);
  });

  it("never throws on arbitrary input", () => {
    const junk = ["", "\u0000", "\"", "\\", "-", "😀", "}{][", "\"\\", "-x", "1e", "1e+"];
    for (const s of junk) expect(() => tokenize(s)).not.toThrow();
    expect(tokenize("😀").diagnostics).toHaveLength(1);
  });
});

describe("numeric underflow", () => {
  it.each(["1e-999", "-1e-999", "2e-324", "-0.0001e-999"])(
    "rejects nonzero %s rounded to zero and resumes scanning",
    (literal) => {
      const source = `  ${literal}, 5e-324`;
      const result = tokenize(source);
      expect(result.diagnostics).toHaveLength(1);
      expect(result.diagnostics[0]).toMatchObject({
        code: "LEX003",
        message: `Number literal '${literal}' underflows to zero`,
        location: {
          start: { line: 1, column: 3, offset: 2 },
          end: { line: 1, column: 3 + literal.length, offset: 2 + literal.length },
        },
      });
      expect(result.tokens.map(t => t.lexeme)).toEqual([",", "5e-324", ""]);
      expect(result.tokens[1].value).toBe(Number.MIN_VALUE);
    },
  );

  it("preserves literal zero and representable subnormal numbers", () => {
    const result = tokenize("0e-999 -0.000e-999 0e999 5e-324 -5e-324 3e-324 1e-308");
    expect(result.diagnostics).toEqual([]);
    expect(result.tokens.slice(0, -1).map(t => t.value)).toEqual([
      0, -0, 0, Number.MIN_VALUE, -Number.MIN_VALUE, Number.MIN_VALUE, 1e-308,
    ]);
  });
});
