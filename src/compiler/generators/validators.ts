import type { IRDocument } from "../ir/types";
import { apiSlug, collectNamedSchemas, generatedTypeScriptHeader, schemaBundleId } from "./naming";

/**
 * Generates a TypeScript module that validates payloads at runtime with Ajv
 * against the generated JSON Schema bundle. The module is emitted as text for
 * the user's project; APIForge itself never executes it. The in-app playground
 * performs the same validation through src/compiler/validation/runtime.ts.
 */
export function generateValidators(doc: IRDocument): string {
  const slug = apiSlug(doc);
  const named = collectNamedSchemas(doc);
  const typed = new Set(named.filter((n) => n.role !== "parameters").map((n) => n.name));

  const lines: string[] = [
    generatedTypeScriptHeader(doc),
    "// Runtime validators backed by Ajv and the generated JSON Schema (draft 2020-12).",
    "// Requires: npm install ajv ajv-formats",
    "",
    'import Ajv2020 from "ajv/dist/2020";',
    'import addFormats from "ajv-formats";',
    `import schema from "./${slug}.schema.json";`,
  ];
  if (typed.size > 0) {
    // Namespace imports avoid collisions with runtime helpers and validator names.
    lines.push(`import type * as ContractTypes from "./${slug}.types";`);
  }
  lines.push(
    "",
    "// ownProperties: inherited members such as toString must not count as present properties.",
    "const ajv = new Ajv2020({ allErrors: true, strict: true, ownProperties: true });",
    "addFormats(ajv);",
    "ajv.addSchema(schema);",
    "",
    `const BUNDLE_ID = ${JSON.stringify(schemaBundleId(doc))};`,
    "",
  );

  for (const n of named) {
    const generic = typed.has(n.name) ? `<ContractTypes.${n.name}>` : "";
    lines.push(`export const validate${n.name} = ajv.compile${generic}({ $ref: \`\${BUNDLE_ID}#/$defs/${n.name}\` });`);
  }
  if (named.length === 0) lines.push("// The contract declares no schemas, so there is nothing to validate.");
  lines.push("");
  return lines.join("\n");
}
