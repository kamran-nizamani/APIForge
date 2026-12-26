# Testing

## Commands

| Command | What runs |
|---|---|
| `npm test` | Vitest: every `tests/**/*.test.ts(x)` except E2E |
| `npm run test:watch` | Vitest in watch mode |
| `npm run test:e2e` | Playwright against `next start` on port 3123 (override with `E2E_PORT`); run `npm run build` first |
| `npm run lint` | ESLint (Next.js core-web-vitals + TypeScript rules) |
| `npm run typecheck` | `tsc --noEmit` |

### Playwright setup

```bash
npx playwright install chromium
```

On Linux, Chromium needs `libnss3`, `libnspr4` and `libasound2`. If they are missing and you cannot install system packages, extract them locally and point `LD_LIBRARY_PATH` at them:

```bash
mkdir -p ~/.cache/chromium-libs && cd ~/.cache/chromium-libs
apt-get download libnspr4 libnss3 libasound2t64
for d in *.deb; do dpkg -x "$d" root; done
export LD_LIBRARY_PATH=$PWD/root/usr/lib/x86_64-linux-gnu
```

That is how the suite was run for this release (WSL2, no root).

## Continuous verification

The [Verify APIForge workflow](../.github/workflows/verify.yml) uses Node 24 and `npm ci`, then runs lint, typecheck, Vitest, the production build and the complete Chromium suite against the build. It runs on pull requests to main, pushes to main and manual dispatch. It needs no app secrets or live service, uses read-only repository permissions, and never deploys. Vercel preview builds are separate from these test results.

## Suites

| Folder | Kind | What it proves |
|---|---|---|
| `tests/lexer` | unit | keywords, case sensitivity, identifiers, strings and escapes, integers/decimals/exponents, punctuation, comments, exact line/column/offsets (LF, CRLF), every LEX error, no throw on junk input |
| `tests/parser` | unit | API, endpoints, all statements, every modifier, models, array responses, node locations; missing API, missing braces (at the open brace and at EOF), unexpected tokens with recovery, keywords as names, statement ordering, duplicate METHOD/API, malformed RANGE/ENUM/RESPONSE, adversarial token streams |
| `tests/semantic` | unit | every SEM rule: duplicates (endpoints, fields, parameters, models), path/parameter agreement, ranges, lengths, items, type/constraint combinations, enums, methods with suggestions, status codes, missing METHOD/PATH/RESPONSE, path syntax, duplicate operations and conflicting templates, references and suggestions, recursion, unused and reserved models, modifier conflicts, parameter types, warnings vs errors |
| `tests/ir` | unit | exact IR for endpoints, parameters, responses, constraints, arrays, nested objects and references; the IR is location-free JSON |
| `tests/generators` | unit | OpenAPI structure, parameters, bodies, responses, components; validation with the bundled OAS 3.1 schema **and** `@apidevtools/swagger-parser`; the validator rejects broken documents; YAML round-trip; JSON Schema bundle and constraints; TypeScript required/optional mapping, JSDoc and **strict compilation with `tsc`**; comment-terminator escaping; single-line metadata headers for CR, LF and Unicode line separators in accepted version strings; validator module; scenario coverage and labelling |
| `tests/validation` | unit | runtime validation of valid objects, missing fields, wrong types, non-integers, invalid emails, both ends of ranges and lengths, enums, unknown properties, JSON parsing |
| `tests/integration/pipeline` | integration | each sample passes all six stages, OpenAPI passes swagger-parser, every generated scenario executes as expected; exact diagnostics for the invalid sample with real source positions; each stage's output equals the next stage's input; outputs follow source edits; skipped stages have no timing; 400 random token soups never crash; a 300-endpoint contract compiles; generated types + validators + schema compile together against real Ajv typings, including legal model names that overlap generator helpers |
| `tests/integration/properties` | property | 60 seeded random **valid** contracts compile, pass swagger-parser and pass every generated scenario; JSON Schema keeps exactly the IR's constraint count; determinism; 500 random strings keep token offsets in bounds, ordered and equal to the source text with correct line/column; 300 mutated contracts never produce an internal error or a false success |
| `tests/integration/regressions` | regression | one test per compiler audit finding (F1–F6) |
| `tests/integration/numeric-scenarios` | regression | large finite numeric bounds use representable values strictly outside the range; integer mutations remain fractional, enum mutations remain finite and absent, and impossible finite boundary violations are omitted |
| `tests/integration/scenario-budget` | regression | bounded nested examples and aggregate clones/endpoint targets, with an explicit generation-stage failure for a valid contract over budget |
| `tests/integration/presentation` | consistency | the class demo contract in `PRESENTATION.md` compiles, and every result the demo script promises (token count, scenario count, each live error with line/column, playground messages) is what the compiler produces |
| `tests/integration/docs` | consistency | every documentation example compiles cleanly; `DSL_SPECIFICATION.md` contains the exact grammar and every diagnostic code |
| `tests/ui/components` | component (jsdom) | diagnostics counts, severity labels and navigation; pipeline never shows skipped stages as complete; token filtering and keyboard access; theme toggle persistence and accessible name; tab keyboard navigation; splitter keyboard resizing |
| `tests/ui/storage` | unit (jsdom) | first-visit samples, round-trip, corrupt data set aside, active-id repair, export/import, hostile import data, name validation, limits enforced before writing (F7) |
| `tests/ui/provider` | component (jsdom) | save and compile use the latest text; stale detection; oversized save rejected (F7); quota error rejects edits but allows switching files; another tab's data adopted without losing drafts (F9); memory-only mode |
| `tests/e2e/workspace.spec.ts` | E2E | load with no console errors or external requests; add sample, edit, compile, inspect artifacts and pipeline; syntax error with exact PAR002 message and location; diagnostic click moves the cursor; fix and recompile; download and inspect JSON Schema; run scenarios; playground valid/invalid/malformed JSON; project and file creation, name validation, persistence across reload, delete with confirmation; export and hostile import; theme persistence; OS theme on first visit; all routes; mobile view switching, no horizontal overflow, drawer accessibility |
| `tests/e2e/audit.spec.ts` | E2E | axe-core scans (no serious/critical violations) of every workspace tab, artifacts, playground and documentation in light and dark themes; rename and duplicate; per-file drafts and compilations while switching files; sidebar artifact links; two-tab persistence; tablet (820px) and 320px layouts; playground after recompile; navigation across all pages without crashes (F12) |

## Results for this release

Recorded on the commit pushed to `main`; see `docs/FINAL_ENGINEERING_AUDIT.md` for the exact commands and outputs.

| Check | Result |
|---|---|
| `npm run lint` | pass (0 problems) |
| `npm run typecheck` | pass |
| `npm test` | 14 files, 151 tests passed |
| `npm run build` | pass; 7 static routes |
| `npm run test:e2e` | 19 tests passed (Chromium) |

## Known gaps

- E2E runs in Chromium only; Firefox and WebKit were not tested.
- axe-core excludes Monaco's internal DOM (third-party widget). Editor colours were checked separately for contrast.
- Generated TypeScript is compiled by the test suite, not in the browser.
- No visual-regression tests; screenshots in the README were reviewed by hand.
