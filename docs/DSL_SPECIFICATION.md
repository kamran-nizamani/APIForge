# APIForge DSL Specification

Version 1 of the APIForge contract language. This document describes exactly what the compiler in `src/compiler` accepts. Anything not described here is rejected with a diagnostic; there is no undocumented syntax.

## 1. Overview

A contract file (conventionally `*.apif`) declares one API, any number of reusable models, and any number of endpoints:

```text
API University VERSION "1.0.0"

ENDPOINT CreateStudent {
    METHOD POST
    PATH "/students"

    FIELD name STRING REQUIRED
    FIELD email STRING EMAIL REQUIRED
    FIELD age INTEGER RANGE 16 TO 60

    RESPONSE 201
}
```

## 2. Lexical structure

The lexer (`src/compiler/lexer/lexer.ts`) reads the source one character at a time.

| Element | Rule |
|---|---|
| Whitespace | space, tab, CR, LF, form feed, vertical tab, BOM. Not significant except as a separator. LF, CRLF and a lone CR each end a line (the same rule the editor uses). |
| Comments | `//` to end of line. Recorded but not part of the token stream. There are no block comments. |
| Keywords | Upper-case reserved words (list below). Case-sensitive: `api` is an identifier. |
| Identifiers | `[A-Za-z_][A-Za-z0-9_]*`, excluding keywords. |
| Strings | Double-quoted, single line. Escapes: `\"` `\\` `\/` `\n` `\t` `\r`. |
| Integers | `-?[0-9]+`, must be a safe integer (±9007199254740991). |
| Numbers | Integer followed by a fraction and/or exponent: `9.99`, `1e3`, `-2.5E-2`. Must be finite. Nonzero literals that round to zero in JavaScript number representation are rejected (LEX003); literal zero and representable subnormal values are supported. Other decimal rounding follows JavaScript numbers. |
| Punctuation | `{` `}` `[` `]` `,` |

Parentheses, `=`, `:` and every other character are invalid (LEX001).

**Keywords:** `API VERSION DESCRIPTION ENDPOINT MODEL METHOD PATH PARAM QUERY FIELD RESPONSE STRING INTEGER NUMBER BOOLEAN OBJECT ARRAY OF REQUIRED OPTIONAL EMAIL RANGE TO MIN_LENGTH MAX_LENGTH MIN_ITEMS MAX_ITEMS ENUM`

HTTP method names (`GET`, `POST`, …) are **identifiers**, not keywords; the semantic analyser validates them, which allows a precise diagnostic and suggestion for `get` or `FETCH`.

Every token records its type, exact lexeme, 1-based line and column, 0-based start/end offsets and its end line/column.

## 3. Grammar

ISO 14977-style EBNF. `{ x }` is zero or more, `[ x ]` is optional, `|` is alternation. The parser (`src/compiler/parser/parser.ts`) is recursive descent with one method per non-terminal.

```ebnf
program        = api_decl , { model_decl | endpoint_decl } , EOF ;

api_decl       = "API" , IDENTIFIER , "VERSION" , STRING , [ "DESCRIPTION" , STRING ] ;

model_decl     = "MODEL" , IDENTIFIER , "{" , [ "DESCRIPTION" , STRING ] , { field_stmt } , "}" ;

endpoint_decl  = "ENDPOINT" , IDENTIFIER , "{" , endpoint_body , "}" ;
endpoint_body  = method_stmt , path_stmt , [ "DESCRIPTION" , STRING ] ,
                 { param_stmt | query_stmt } , { field_stmt } , { response_stmt } ;

method_stmt    = "METHOD" , IDENTIFIER ;          (* GET POST PUT PATCH DELETE HEAD OPTIONS *)
path_stmt      = "PATH" , STRING ;
param_stmt     = "PARAM" , IDENTIFIER , type , { modifier } ;
query_stmt     = "QUERY" , IDENTIFIER , type , { modifier } ;
field_stmt     = "FIELD" , IDENTIFIER , type , { modifier } ;
response_stmt  = "RESPONSE" , INTEGER , [ "DESCRIPTION" , STRING ] ,
                 [ [ "ARRAY" ] , object_block ] ;

type           = primitive_type
               | "OBJECT" , object_block
               | "ARRAY" , "OF" , type
               | IDENTIFIER ;                     (* name of a MODEL *)
primitive_type = "STRING" | "INTEGER" | "NUMBER" | "BOOLEAN" ;
object_block   = "{" , { field_stmt } , "}" ;

modifier       = "REQUIRED" | "OPTIONAL" | "EMAIL"
               | "RANGE" , number , "TO" , number
               | "MIN_LENGTH" , number | "MAX_LENGTH" , number
               | "MIN_ITEMS" , number | "MAX_ITEMS" , number
               | "ENUM" , "[" , [ literal , { "," , literal } ] , "]"
               | "DESCRIPTION" , STRING ;

literal        = STRING | number ;
number         = INTEGER | DECIMAL ;

(* Lexical rules *)
IDENTIFIER     = letter_ , { letter_ | digit } ;  (* not a keyword *)
INTEGER        = [ "-" ] , digit , { digit } ;
DECIMAL        = [ "-" ] , digit , { digit } , ( fraction , [ exponent ] | exponent ) ;
fraction       = "." , digit , { digit } ;
exponent       = ( "e" | "E" ) , [ "+" | "-" ] , digit , { digit } ;
STRING         = '"' , { character - ( '"' | "\\" | newline ) | escape } , '"' ;
escape         = "\\" , ( '"' | "\\" | "/" | "n" | "t" | "r" ) ;
letter_        = "A" .. "Z" | "a" .. "z" | "_" ;
digit          = "0" .. "9" ;
comment        = "//" , { character - newline } ;  (* ignored *)
```

### 3.1 Statement ordering

Inside an endpoint, statements must appear in this order: `METHOD`, `PATH`, `DESCRIPTION`, `PARAM`/`QUERY` (interleaved freely), `FIELD`, `RESPONSE`. A statement that appears after a later-ranked one is a syntax error (PAR004) but is still parsed, so later stages see the full structure. `METHOD`, `PATH` and `DESCRIPTION` may appear at most once (PAR004). Missing `METHOD` or `PATH` is reported by the semantic analyser (SEM018).

### 3.2 Block structures

| Block | Opened by | Contains |
|---|---|---|
| Model | `MODEL Name {` | optional `DESCRIPTION`, then `FIELD`s |
| Endpoint | `ENDPOINT Name {` | endpoint statements |
| Object type | `OBJECT {` | `FIELD`s |
| Response body | `RESPONSE code [DESCRIPTION "..."] [ARRAY] {` | `FIELD`s |

Modifiers follow the complete type, so an object field reads `FIELD address OBJECT { ... } REQUIRED`.

## 4. Declarations

### 4.1 API

`API Name VERSION "x.y.z" [DESCRIPTION "..."]` — exactly one, first in the file (PAR003 if missing, PAR005 if repeated). An empty version is SEM022; a non-semantic version (e.g. `"v1"`) is warning SEM103.

### 4.2 Models

`MODEL Name { [DESCRIPTION "..."] FIELD... }` declares a named object type. Models can be referenced by name as a field type from anywhere in the file (declaration order does not matter). Rules: unique names (SEM013); no recursion, direct or indirect (SEM014); not a TypeScript reserved word and not equal to a generated name such as `<Endpoint>Request`, `<Endpoint>Parameters`, `<Endpoint>PathParams`, `<Endpoint>QueryParams`, `<Endpoint>Response<status>` (SEM021). Unused models are warning SEM104. Type names also cannot be `await`, `infer`, `keyof`, `readonly` or `unique`: these are reserved in exported TypeScript modules or interpreted as type operators in model references. This restriction applies to model names, not field or endpoint names.

### 4.3 Endpoints

`ENDPOINT Name { ... }`. Names are unique (SEM001) and become OpenAPI `operationId`s.

- **METHOD** — one of `GET POST PUT PATCH DELETE HEAD OPTIONS` (SEM007 otherwise). A request body on `GET`, `HEAD`, `DELETE` or `OPTIONS` is warning SEM101.
- **PATH** — a string that starts with `/`, has no trailing `/`, no empty segments, no whitespace, no `?` or `#`, and segments made of `A-Z a-z 0-9 - . _ ~` plus `{name}` placeholders where `name` is an identifier, used once (SEM011). Two endpoints may not share a method and path template (SEM019); two paths that differ only in placeholder names are rejected (SEM011).
- **PARAM** `name TYPE modifiers` — a path parameter. Must appear in the path (SEM010); every placeholder needs one (SEM002); always required, `OPTIONAL` is SEM020.
- **QUERY** `name TYPE modifiers` — a query parameter, optional unless `REQUIRED`.
- Parameter names are unique per endpoint across PARAM and QUERY (SEM006) and must have a primitive type (SEM023).
- **FIELD** — request body fields (see §5). Any FIELD makes the endpoint accept a JSON object body.
- **RESPONSE** `code [DESCRIPTION "..."] [[ARRAY] { FIELD... }]` — at least one per endpoint (SEM024). `code` is an integer 100–599 (SEM008), unique per endpoint (SEM015). Without `DESCRIPTION` the standard reason phrase is used (e.g. `201 Created`). A block makes the body a JSON object; `ARRAY { ... }` makes it a JSON array of such objects. A body on 1xx, 204, 205 or 304, or on any response of a `HEAD` endpoint, is warning SEM106. No 2xx response is warning SEM102.

## 5. Fields and types

`FIELD name TYPE modifier*`. Field names are unique within their object (SEM005); the same name may be used in different objects.

| Type | Meaning |
|---|---|
| `STRING` | JSON string |
| `INTEGER` | JSON number with no fractional part |
| `NUMBER` | any JSON number |
| `BOOLEAN` | `true` / `false` |
| `OBJECT { FIELD... }` | inline closed object |
| `ARRAY OF T` | JSON array of `T` (nesting allowed) |
| `Name` | reference to a `MODEL` (SEM012 if undefined, with a suggestion for near misses such as `string` → `STRING`) |

All objects are **closed**: properties not declared in the contract are rejected (`additionalProperties: false`).

## 6. Modifiers and constraints

| Modifier | Valid on | Semantics | Checks |
|---|---|---|---|
| `REQUIRED` | fields, parameters | property must be present | with `OPTIONAL`: SEM016; repeated: SEM105 (warning) |
| `OPTIONAL` | fields, query parameters | default; explicit for readability | on PARAM: SEM020 |
| `EMAIL` | STRING | JSON Schema `format: "email"` | `MAX_LENGTH` must be ≥ 6 (SEM004) |
| `RANGE a TO b` | INTEGER, NUMBER | inclusive minimum and maximum | `a ≤ b` (SEM004); integer bounds for INTEGER (SEM004) |
| `MIN_LENGTH n` | STRING | minimum length in characters | integer, 0 ≤ n ≤ 65535, ≤ `MAX_LENGTH` (SEM004) |
| `MAX_LENGTH n` | STRING | maximum length | integer, 0 ≤ n ≤ 65535 (SEM004) |
| `MIN_ITEMS n` | ARRAY | minimum number of elements | integer, 0 ≤ n ≤ 100, ≤ `MAX_ITEMS` (SEM004) |
| `MAX_ITEMS n` | ARRAY | maximum number of elements | integer, 0 ≤ n ≤ 10000 (SEM004) |
| `ENUM [v, ...]` | STRING, INTEGER, NUMBER | value must be one of the list | non-empty, no duplicates, literal type matches, integers for INTEGER, every value satisfies the field's other constraints (SEM009) |
| `DESCRIPTION "..."` | fields, parameters | documentation | once (SEM017) |

For EMAIL enums, each listed string must satisfy the same full ajv-formats email validator used by the generated runtime validators; invalid values are SEM009 at the literal. This checks syntax, not address existence or deliverability.

A constraint on an incompatible type is SEM003. Declaring the same constraint twice is SEM017.

**Arrays:** on an `ARRAY OF T` field, `MIN_ITEMS`/`MAX_ITEMS` (and `DESCRIPTION`, `REQUIRED`, `OPTIONAL`) apply to the array; every other constraint applies to the elements. Example: `FIELD tags ARRAY OF STRING MAX_ITEMS 5 MAX_LENGTH 16` — at most 5 tags, each at most 16 characters.

**Limits:** the length and item limits above exist so generated examples and test data stay bounded. A schema may nest at most 32 `OBJECT`/`ARRAY` levels, counting the request/response object itself and levels reached through `MODEL` references: deeper type syntax is PAR007, deeper schemas are SEM025. Automatic examples and scenarios also have generation-only work budgets: 250,000 units per example and 2,000,000 across a suite (at least 16 per JSON value plus key/text length, including repeated clones and scenario metadata). If the budget is exceeded, generation fails with GEN001 and no partial artifact bundle. This does not make the contract syntactically or semantically invalid; reduce generated payload sizes or split the contract. These are conservative work limits, not exact byte or memory measures.

**Reserved identifier:** `__proto__` may not be used as any name (SEM026); it would be lost when the contract is turned into JavaScript objects. Other names that exist on `Object.prototype` (`constructor`, `toString`, …) are ordinary names: generated validators use Ajv's `ownProperties` option so inherited members never count as present properties.

## 7. Diagnostics

Every diagnostic has a code, severity, stage, message, and — for source-related problems — a source range with 1-based line/column. Many carry an explanation, context (endpoint/field names) and a deterministic suggestion.

| Code | Stage | Severity | Meaning |
|---|---|---|---|
| `LEX001` | Lexer | error | Invalid character |
| `LEX002` | Lexer | error | Unterminated string literal |
| `LEX003` | Lexer | error | Malformed number literal |
| `LEX004` | Lexer | error | Invalid escape sequence |
| `PAR001` | Parser | error | Unexpected token |
| `PAR002` | Parser | error | Missing closing brace |
| `PAR003` | Parser | error | Missing API declaration |
| `PAR004` | Parser | error | Invalid statement ordering |
| `PAR005` | Parser | error | Duplicate API declaration |
| `PAR006` | Parser | error | Expected value |
| `PAR007` | Parser | error | Nesting too deep |
| `SEM001` | Semantic | error | Duplicate endpoint |
| `SEM002` | Semantic | error | Undeclared path parameter |
| `SEM003` | Semantic | error | Invalid constraint for type |
| `SEM004` | Semantic | error | Invalid bounds |
| `SEM005` | Semantic | error | Duplicate field |
| `SEM006` | Semantic | error | Duplicate parameter |
| `SEM007` | Semantic | error | Invalid HTTP method |
| `SEM008` | Semantic | error | Invalid status code |
| `SEM009` | Semantic | error | Invalid enumeration |
| `SEM010` | Semantic | error | Path parameter not used in path |
| `SEM011` | Semantic | error | Invalid path |
| `SEM012` | Semantic | error | Undefined type |
| `SEM013` | Semantic | error | Duplicate model |
| `SEM014` | Semantic | error | Recursive model |
| `SEM015` | Semantic | error | Duplicate response status |
| `SEM016` | Semantic | error | Conflicting modifiers |
| `SEM017` | Semantic | error | Duplicate constraint |
| `SEM018` | Semantic | error | Missing METHOD or PATH |
| `SEM019` | Semantic | error | Duplicate operation |
| `SEM020` | Semantic | error | Optional path parameter |
| `SEM021` | Semantic | error | Reserved schema name |
| `SEM022` | Semantic | error | Invalid API declaration |
| `SEM023` | Semantic | error | Unsupported parameter type |
| `SEM024` | Semantic | error | Missing response |
| `SEM025` | Semantic | error | Schema nesting too deep |
| `SEM026` | Semantic | error | Reserved identifier |
| `SEM101` | Semantic | warning | Request body on body-less method |
| `SEM102` | Semantic | warning | No success response |
| `SEM103` | Semantic | warning | Version is not semantic |
| `SEM104` | Semantic | warning | Unused model |
| `SEM105` | Semantic | warning | Redundant modifier |
| `SEM106` | Semantic | warning | Body on no-content response |
| `GEN001` | Generation/validation | error | Artifact generation failed |
| `GEN002` | Generation/validation | error | Generated artifact failed validation |

### 7.1 Error recovery

- The lexer reports an invalid character and continues with the next one.
- The parser synchronises at the next statement keyword, `}`, or top-level declaration after an error, so one mistake does not hide the rest of the file. A block that reaches end of file or a new `ENDPOINT`/`MODEL` without `}` reports PAR002 at its opening brace.
- Semantic analysis runs only on input with no lexical or syntax errors, to avoid cascades of misleading errors.
- IR construction and code generation run only when there are no semantic errors. Warnings never block generation.

## 8. Mapping to generated artifacts

| DSL | OpenAPI 3.1 / JSON Schema 2020-12 | TypeScript |
|---|---|---|
| `REQUIRED` | listed in `required` | `name: T` |
| optional | not in `required` | `name?: T` |
| `EMAIL` | `format: "email"` | `string` + `@format email` |
| `RANGE a TO b` | `minimum: a`, `maximum: b` | `number` + `@minimum`/`@maximum` |
| `MIN_LENGTH`/`MAX_LENGTH` | `minLength`/`maxLength` | JSDoc |
| `ENUM` | `enum` | union of literals |
| `ARRAY OF T` | `type: array`, `items` | `T[]` / `({...})[]` |
| `MODEL M` | `#/components/schemas/M` / `#/$defs/M` | `interface M` |
| request FIELDs | `requestBody` (`required: true`, even when every field is optional) → `<Endpoint>Request` | `interface <Endpoint>Request` |
| PARAM / QUERY | OpenAPI `parameters`; JSON Schema `<Endpoint>Parameters` | `<Endpoint>PathParams` / `<Endpoint>QueryParams` |
| RESPONSE body | `responses.<code>.content` → `<Endpoint>Response<code>` | `<Endpoint>Response<code>` |

## 9. Unsupported features

Headers, cookies, security schemes, servers, non-JSON media types, nullable values, unions, maps/dictionaries, string patterns, formats other than email, default values, examples, array-valued parameters and recursive models are not part of version 1.
