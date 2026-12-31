import { makeDiagnostic, type Diagnostic, type SourcePosition } from "../diagnostics";
import { isKeyword, type Comment, type Token, type TokenType } from "./tokens";

export interface LexResult {
  tokens: Token[];
  comments: Comment[];
  diagnostics: Diagnostic[];
}

const SINGLE_CHAR_TOKENS: Record<string, TokenType> = {
  "{": "LBRACE",
  "}": "RBRACE",
  "[": "LBRACKET",
  "]": "RBRACKET",
  ",": "COMMA",
};

const ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  n: "\n",
  t: "\t",
  r: "\r",
};

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isIdentStart(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_";
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || isDigit(ch);
}

/**
 * Hand-written, single-pass lexical analyser.
 *
 * Reads the source one character at a time, tracking line/column/offset.
 * Invalid input never throws: it produces a LEX diagnostic and the scanner
 * resumes at the next character so later stages still get a token stream.
 */
export class Lexer {
  private offset = 0;
  private line = 1;
  private column = 1;
  private readonly tokens: Token[] = [];
  private readonly comments: Comment[] = [];
  private readonly diagnostics: Diagnostic[] = [];

  constructor(private readonly source: string) {}

  tokenize(): LexResult {
    while (!this.atEnd()) {
      const ch = this.peek();

      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\v" || ch === "﻿") {
        this.advance();
        continue;
      }

      if (ch === "/" && this.peek(1) === "/") {
        this.scanComment();
        continue;
      }

      const single = SINGLE_CHAR_TOKENS[ch];
      if (single) {
        const start = this.position();
        this.advance();
        this.push(single, start);
        continue;
      }

      if (ch === '"') {
        this.scanString();
        continue;
      }

      if (isDigit(ch) || (ch === "-" && isDigit(this.peek(1)))) {
        this.scanNumber();
        continue;
      }

      if (isIdentStart(ch)) {
        this.scanWord();
        continue;
      }

      this.scanInvalid();
    }

    const eof = this.position();
    this.tokens.push({
      type: "EOF",
      lexeme: "",
      line: eof.line,
      column: eof.column,
      start: eof.offset,
      end: eof.offset,
      endLine: eof.line,
      endColumn: eof.column,
    });

    return { tokens: this.tokens, comments: this.comments, diagnostics: this.diagnostics };
  }

  // ---------------------------------------------------------------- scanners

  private scanComment(): void {
    const start = this.position();
    while (!this.atEnd() && this.peek() !== "\n" && this.peek() !== "\r") this.advance();
    this.comments.push({
      text: this.source.slice(start.offset, this.offset),
      line: start.line,
      column: start.column,
      start: start.offset,
      end: this.offset,
    });
  }

  private scanWord(): void {
    const start = this.position();
    while (!this.atEnd() && isIdentPart(this.peek())) this.advance();
    const text = this.source.slice(start.offset, this.offset);
    this.push(isKeyword(text) ? "KEYWORD" : "IDENTIFIER", start);
  }

  private scanNumber(): void {
    const start = this.position();
    let isFloat = false;
    let malformed = false;
    if (this.peek() === "-") this.advance();
    while (isDigit(this.peek())) this.advance();

    if (this.peek() === ".") {
      isFloat = true;
      this.advance();
      malformed = !isDigit(this.peek());
      while (isDigit(this.peek())) this.advance();
    }

    if (this.peek() === "e" || this.peek() === "E") {
      isFloat = true;
      this.advance();
      if (this.peek() === "+" || this.peek() === "-") this.advance();
      if (!isDigit(this.peek())) malformed = true;
      while (isDigit(this.peek())) this.advance();
    }

    // Keep a malformed numeric run together, including a sign immediately
    // after an exponent marker. Do not swallow a neighboring signed number.
    while (!this.atEnd()) {
      const ch = this.peek();
      const previous = this.source.charAt(this.offset - 1);
      if (!isIdentPart(ch) && ch !== "." &&
          !((ch === "+" || ch === "-") && (previous === "e" || previous === "E"))) break;
      malformed = true;
      this.advance();
    }

    if (malformed) {
      const text = this.source.slice(start.offset, this.offset);
      this.diagnostics.push(
        makeDiagnostic("LEX003", "lexer", `Malformed number literal '${text}'`, this.rangeFrom(start), {
          explanation: "Numbers are written as digits with an optional leading '-', fraction and exponent, e.g. 42, -3, 9.99, 1e6.",
        }),
      );
      return;
    }

    const text = this.source.slice(start.offset, this.offset);
    const value = Number(text);
    // Number() also rounds sufficiently small nonzero magnitudes to zero.
    // Examine only the significand: 0e-999 is still exactly zero.
    if (value === 0 && /[1-9]/.test(text.split(/[eE]/, 1)[0])) {
      this.diagnostics.push(
        makeDiagnostic("LEX003", "lexer", `Number literal '${text}' underflows to zero`, this.rangeFrom(start), {
          explanation: "A nonzero decimal literal must remain nonzero in the compiler's finite JavaScript number representation.",
          suggestion: "Use a representable nonzero value (for example 5e-324) or write zero explicitly if intended.",
        }),
      );
      return;
    }
    if (!Number.isFinite(value) || (!isFloat && !Number.isSafeInteger(value))) {
      this.diagnostics.push(
        makeDiagnostic("LEX003", "lexer", `Number literal '${text}' is out of range`, this.rangeFrom(start), {
          explanation: `Integers must be between ${Number.MIN_SAFE_INTEGER} and ${Number.MAX_SAFE_INTEGER}; other numbers must be finite.`,
        }),
      );
      return;
    }
    this.push(isFloat ? "NUMBER" : "INTEGER", start, value);
  }

  private scanString(): void {
    const start = this.position();
    this.advance(); // opening quote
    let value = "";
    let valid = true;

    while (true) {
      if (this.atEnd() || this.peek() === "\n" || this.peek() === "\r") {
        this.diagnostics.push(
          makeDiagnostic("LEX002", "lexer", "Unterminated string literal", this.rangeFrom(start), {
            explanation: "String literals must be closed with a double quote on the same line.",
            suggestion: 'Add a closing " before the end of the line.',
          }),
        );
        return;
      }
      const ch = this.peek();
      if (ch === '"') {
        this.advance();
        break;
      }
      if (ch === "\\") {
        const escStart = this.position();
        this.advance();
        const next = this.atEnd() ? "" : this.peek();
        if (next in ESCAPES) {
          value += ESCAPES[next];
          this.advance();
        } else {
          if (next !== "" && next !== "\n" && next !== "\r") this.advance();
          valid = false;
          this.diagnostics.push(
            makeDiagnostic("LEX004", "lexer", `Invalid escape sequence '\\${next}'`, this.rangeFrom(escStart), {
              explanation: 'Supported escapes are \\" \\\\ \\/ \\n \\t \\r.',
            }),
          );
        }
        continue;
      }
      value += ch;
      this.advance();
    }

    if (valid) this.push("STRING", start, value);
  }

  private scanInvalid(): void {
    const start = this.position();
    // Consume one full code point so surrogate pairs are reported once.
    const cp = this.source.codePointAt(this.offset) ?? 0;
    const char = String.fromCodePoint(cp);
    this.advance(char.length);
    const shown = cp < 0x20 ? `U+${cp.toString(16).toUpperCase().padStart(4, "0")}` : char;
    this.diagnostics.push(
      makeDiagnostic("LEX001", "lexer", `Invalid character '${shown}'`, this.rangeFrom(start), {
        explanation: "This character is not part of the APIForge language. Only identifiers, keywords, numbers, double-quoted strings, { } [ ] , and // comments are allowed.",
      }),
    );
  }

  // ---------------------------------------------------------------- helpers

  private push(type: TokenType, start: SourcePosition, value?: string | number): void {
    const token: Token = {
      type,
      lexeme: this.source.slice(start.offset, this.offset),
      line: start.line,
      column: start.column,
      start: start.offset,
      end: this.offset,
      endLine: this.line,
      endColumn: this.column,
    };
    if (value !== undefined) token.value = value;
    this.tokens.push(token);
  }

  private rangeFrom(start: SourcePosition) {
    return { start, end: this.position() };
  }

  private position(): SourcePosition {
    return { line: this.line, column: this.column, offset: this.offset };
  }

  private atEnd(): boolean {
    return this.offset >= this.source.length;
  }

  private peek(ahead = 0): string {
    return this.source.charAt(this.offset + ahead);
  }

  private advance(count = 1): void {
    for (let i = 0; i < count && !this.atEnd(); i++) {
      const ch = this.source.charAt(this.offset);
      this.offset++;
      // LF, and a CR not followed by LF, end a line (CRLF counts once, at its LF) — the same rule Monaco uses.
      if (ch === "\n" || (ch === "\r" && this.source.charAt(this.offset) !== "\n")) {
        this.line++;
        this.column = 1;
      } else {
        this.column++;
      }
    }
  }
}

export function tokenize(source: string): LexResult {
  return new Lexer(source).tokenize();
}
