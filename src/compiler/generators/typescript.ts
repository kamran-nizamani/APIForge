import type { IRDocument, IRObjectSchema, IRSchema } from "../ir/types";
import { collectNamedSchemas, generatedTypeScriptHeader, schemaNames } from "./naming";

const INDENT = "  ";

function literal(value: string | number): string {
  return typeof value === "string" ? JSON.stringify(value) : String(value);
}

function docLines(schema: IRSchema): string[] {
  const lines: string[] = [];
  if (schema.description) lines.push(...schema.description.split(/\r?\n/));
  switch (schema.kind) {
    case "string":
      if (schema.format) lines.push(`@format ${schema.format}`);
      if (schema.minLength !== undefined) lines.push(`@minLength ${schema.minLength}`);
      if (schema.maxLength !== undefined) lines.push(`@maxLength ${schema.maxLength}`);
      break;
    case "integer":
    case "number":
      if (schema.kind === "integer") lines.push("@integer");
      if (schema.minimum !== undefined) lines.push(`@minimum ${schema.minimum}`);
      if (schema.maximum !== undefined) lines.push(`@maximum ${schema.maximum}`);
      break;
    case "array":
      if (schema.minItems !== undefined) lines.push(`@minItems ${schema.minItems}`);
      if (schema.maxItems !== undefined) lines.push(`@maxItems ${schema.maxItems}`);
      break;
  }
  // Never let user text terminate the comment early.
  return lines.map((l) => l.replace(/\*\//g, "*\\/"));
}

function jsDoc(lines: string[], indent: string): string {
  if (lines.length === 0) return "";
  if (lines.length === 1) return `${indent}/** ${lines[0]} */\n`;
  return `${indent}/**\n${lines.map((l) => `${indent} * ${l}`).join("\n")}\n${indent} */\n`;
}

/** Renders an IR schema as a TypeScript type expression. */
export function tsType(schema: IRSchema, depth = 0): string {
  switch (schema.kind) {
    case "string":
      return schema.enum ? schema.enum.map(literal).join(" | ") : "string";
    case "integer":
    case "number":
      return schema.enum ? schema.enum.map(literal).join(" | ") : "number";
    case "boolean":
      return "boolean";
    case "ref":
      return schema.model;
    case "array": {
      const inner = tsType(schema.items, depth);
      const needsParens = inner.includes("|") || inner.startsWith("{");
      // Native array syntax cannot be shadowed by a model named Array.
      return needsParens ? `(${inner})[]` : `${inner}[]`;
    }
    case "object":
      return objectBody(schema, depth);
  }
}

function objectBody(schema: IRObjectSchema, depth: number): string {
  if (schema.properties.length === 0) return "{ [key: string]: never }";
  const pad = INDENT.repeat(depth + 1);
  const lines = schema.properties.map((p) => {
    const doc = jsDoc(docLines(p.schema), pad);
    return `${doc}${pad}${p.name}${p.required ? "" : "?"}: ${tsType(p.schema, depth + 1)};`;
  });
  return `{\n${lines.join("\n")}\n${INDENT.repeat(depth)}}`;
}

function declaration(name: string, schema: IRSchema, description?: string): string {
  const header = jsDoc(description ? description.split(/\r?\n/).map((l) => l.replace(/\*\//g, "*\\/")) : [], "");
  if (schema.kind === "object" && schema.properties.length > 0) {
    return `${header}export interface ${name} ${objectBody(schema, 0)}`;
  }
  return `${header}export type ${name} = ${tsType(schema, 0)};`;
}

/** Generates TypeScript declarations (interfaces and type aliases) from IR. */
export function generateTypeScript(doc: IRDocument): string {
  const parts: string[] = [
    generatedTypeScriptHeader(doc),
    "// Do not edit by hand: change the contract and recompile.",
    "",
  ];

  for (const named of collectNamedSchemas(doc)) {
    if (named.role === "parameters") continue; // emitted below as path/query interfaces
    const description =
      named.role === "model"
        ? named.schema.description
        : named.role === "request"
          ? `Request body of ${named.endpoint}.`
          : `Response body of ${named.endpoint} (HTTP ${named.status}).`;
    const schema = named.role === "model" ? { ...named.schema, description: undefined } : named.schema;
    parts.push(declaration(named.name, schema, description), "");
  }

  for (const e of doc.endpoints) {
    const pathParams = e.parameters.filter((p) => p.in === "path");
    const queryParams = e.parameters.filter((p) => p.in === "query");
    if (pathParams.length > 0) {
      const schema: IRObjectSchema = {
        kind: "object",
        properties: pathParams.map((p) => ({ name: p.name, required: true, schema: p.schema })),
      };
      parts.push(declaration(schemaNames.pathParams(e), schema, `Path parameters of ${e.name}.`), "");
    }
    if (queryParams.length > 0) {
      const schema: IRObjectSchema = {
        kind: "object",
        properties: queryParams.map((p) => ({ name: p.name, required: p.required, schema: p.schema })),
      };
      parts.push(declaration(schemaNames.queryParams(e), schema, `Query parameters of ${e.name}.`), "");
    }
  }

  parts.push("/** Method and path of every operation in the contract. */");
  if (doc.endpoints.length === 0) {
    parts.push("export const operations = {} as const;");
  } else {
    parts.push("export const operations = {");
    for (const e of doc.endpoints) {
      parts.push(`${INDENT}${e.name}: { method: ${literal(e.method.toUpperCase())}, path: ${literal(e.path)} },`);
    }
    parts.push("} as const;");
  }
  parts.push("");
  parts.push("export type OperationName = keyof typeof operations;");
  parts.push("");
  return parts.join("\n");
}
