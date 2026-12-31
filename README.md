# APIForge — API Contract & Integration Compiler

APIForge is a browser-based compiler for HTTP API contracts. You describe endpoints, fields and constraints in a small domain-specific language. The compiler checks the contract and generates:

- an **OpenAPI 3.1** document (YAML and JSON),
- a **JSON Schema (draft 2020-12)** bundle,
- **TypeScript** interfaces and types,
- an **Ajv runtime-validator** module,
- **test scenarios** (valid and invalid inputs with the expected result),
- **diagnostics** with exact source locations.

## Problem

Frontend and backend teams often disagree about an API: a field is a string on one side and an integer on the other, required in one implementation and optional in another, or validated differently. APIForge makes one contract the source of every artifact, so all sides share the same definition.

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

## Features

- **A real compiler.** A hand-written lexer, a recursive-descent parser producing an AST with source locations, semantic analysis with a symbol table, a normalised intermediate representation, and five generators that read only the IR. See [docs/COMPILER_PIPELINE.md](docs/COMPILER_PIPELINE.md).
- **Language.** API metadata, models, endpoints, the seven common HTTP methods, path and query parameters, request and response bodies, `STRING`/`INTEGER`/`NUMBER`/`BOOLEAN`, nested `OBJECT`s, `ARRAY OF`, `REQUIRED`/`OPTIONAL`, `EMAIL`, `RANGE`, `MIN_LENGTH`/`MAX_LENGTH`, `MIN_ITEMS`/`MAX_ITEMS`, `ENUM`, descriptions and comments. Specification: [docs/DSL_SPECIFICATION.md](docs/DSL_SPECIFICATION.md).
- **Workspace.** Monaco editor with APIForge syntax highlighting and live diagnostics, a compile action (Ctrl/⌘+Enter), a Problems list that jumps to the source, and inspectors for the pipeline, tokens, AST, IR, semantic symbols and session history. Panels can be resized and collapsed.
- **Artifacts.** OpenAPI (YAML/JSON plus a readable preview), JSON Schema, TypeScript, validators and test scenarios. Each can be copied or downloaded and carries its validation status. Outputs are marked **outdated** as soon as the source changes.
- **Test runner.** Runs the generated scenarios against the generated schema with Ajv and reports executed results separately from generated ones.
- **Playground.** Pick an endpoint, enter request, parameter or response JSON, and validate it locally against the generated schema. No HTTP request is ever sent.
- **Projects.** Create, rename and delete projects; create, rename, duplicate and delete contract files; save; import and export projects as JSON. Duplicate names reserve space for their numeric suffix within the 64-character limit, retaining ordinary file extensions. Data lives in browser storage; there is no account or server. If initial storage access fails or an unreadable workspace cannot be backed up, the session stays in memory only so changes cannot overwrite the original. Export your working projects before reloading to retry storage. Clean editors follow saved changes received from other tabs. If another tab changes the same file while you have an unsaved draft, saving after that update is received is blocked rather than overwriting the newer version; duplicate the file to preserve your local draft as a separate copy. This protects observed content conflicts, not atomic concurrent writes or deletion recovery. Stored project IDs must be unique, and file IDs must be unique across the entire workspace; inherited JavaScript object keys are not valid IDs. Malformed stored snapshots follow the existing recovery-backup path. If an invalid snapshot arrives from another tab, the current tab keeps its work in memory without overwriting that snapshot; export your work before reloading.
- **Light and dark themes** (follows the OS on first visit, then remembers your choice), keyboard navigation, reduced-motion support, and layouts for desktop, tablet and phone.

APIForge contains no AI features and makes no network requests other than for its own assets.

## Technology

Next.js 16 (App Router) · React 19 · TypeScript · Tailwind CSS 4 · Monaco Editor (self-hosted) · Ajv 8 + ajv-formats · zod · yaml · lucide-react. Tests: Vitest, React Testing Library, Playwright, axe-core, @apidevtools/swagger-parser.

## Getting started

Use Node.js 24 (the CI version) and npm.

```bash
npm ci             # installs the lockfile and copies Monaco assets (postinstall)
npm run dev        # http://localhost:3000
```

The first visit creates a **Samples** project with three valid contracts (students, authentication, e-commerce) and one deliberately invalid contract for exploring diagnostics.

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Development server |
| `npm run build` | Production build |
| `npm start` | Serve the production build |
| `npm run lint` | ESLint |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Vitest: unit, integration, property and component tests |
| `npm run test:e2e` | Playwright end-to-end tests against the production build (run `npm run build` first) |

The first E2E run needs a browser: `npx playwright install chromium`. On Linux without root you may also need the system libraries listed by `npx playwright install-deps chromium`. See [docs/TESTING.md](docs/TESTING.md).

The **Verify APIForge** GitHub Actions workflow runs the locked install, lint, typecheck, Vitest, build and Chromium E2E checks on pull requests and pushes to main. It does not deploy.

## Deploying to Vercel

The app is fully static and client-side: no database, server functions or environment variables.

1. Import the repository in Vercel (framework preset: Next.js).
2. Keep the defaults: install `npm install`, build `npm run build`, output managed by Next.js.
3. Deploy.

`postinstall` and `prebuild` copy Monaco's assets into `public/monaco`, so the editor is served from your own domain. With the CLI: `npx vercel` for a preview and `npx vercel --prod` for production.

## Documentation

- [DSL specification](docs/DSL_SPECIFICATION.md): grammar (EBNF), rules, diagnostic codes, mapping to artifacts
- [Compiler pipeline](docs/COMPILER_PIPELINE.md)
- [Architecture](docs/ARCHITECTURE.md): application, state, storage and security decisions
- [Testing](docs/TESTING.md)
- [Final engineering audit](docs/FINAL_ENGINEERING_AUDIT.md)
- [Class presentation guide](PRESENTATION.md): summary, speaker notes, demo script and likely questions

The same language reference is available in the app under **Documentation**.

## Screenshots

Captured from the production build.

| | |
|---|---|
| ![Workspace, light theme](docs/screenshots/workspace-light.png) | ![Workspace with AST viewer, dark theme](docs/screenshots/workspace-dark.png) |
| Compiled contract with the OpenAPI artifact | AST viewer, dark theme |
| ![Diagnostics](docs/screenshots/diagnostics-light.png) | ![Playground](docs/screenshots/playground-light.png) |
| Diagnostics for the invalid sample | Playground validation errors |

<img src="docs/screenshots/mobile-light.png" alt="Workspace on a 390px-wide phone" width="260">

## Limitations

JSON bodies only. Not modelled: headers, cookies, security schemes, servers, nullable values, unions, maps, string patterns, formats other than email, and recursive models. Projects are stored per browser. See the specification for the full list.
