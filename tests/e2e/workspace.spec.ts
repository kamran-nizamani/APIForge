import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";
import fs from "node:fs";
import ts from "typescript";

const VALID = `API Library VERSION "1.0.0"

ENDPOINT CreateBook {
    METHOD POST
    PATH "/books"

    FIELD title STRING REQUIRED MIN_LENGTH 1 MAX_LENGTH 200
    FIELD isbn STRING REQUIRED MIN_LENGTH 10 MAX_LENGTH 13
    FIELD copies INTEGER RANGE 1 TO 50
    FIELD contact STRING EMAIL

    RESPONSE 201 {
        FIELD id STRING REQUIRED
    }
}
`;

/** Same contract with the endpoint's closing brace removed. */
const MISSING_BRACE = VALID.trimEnd().replace(/\}\s*$/, "") + "\n";

async function waitForEditor(page: Page) {
  await expect(page.locator('[data-testid="editor-container"] .monaco-editor')).toBeVisible();
}

/** Replaces the whole editor content. insertText avoids Monaco's auto-closing brackets. */
async function setEditorText(page: Page, text: string) {
  const editor = page.locator('[data-testid="editor-container"] .monaco-editor');
  await editor.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Delete");
  await page.keyboard.insertText(text);
}

async function compile(page: Page) {
  await page.getByTestId("compile-button").click();
  await expect(page.getByTestId("compile-button")).toHaveText("Compile");
}

test("loads the workspace with a sample project", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  const external: string[] = [];
  page.on("request", (r) => {
    const url = r.url();
    if (!url.startsWith("http://localhost") && !url.startsWith("blob:") && !url.startsWith("data:")) external.push(url);
  });

  await page.goto("/");
  await expect(page).toHaveURL(/\/workspace$/);
  await waitForEditor(page);
  await expect(page.getByTestId("active-file-name")).toHaveText("students.apif");
  await expect(page.getByRole("list", { name: "Contract files" }).getByRole("listitem")).toHaveCount(4);
  expect(errors).toEqual([]);
  expect(external).toEqual([]);
});

test("rejects an EMAIL enum that runtime validation would reject, then compiles the correction", async ({ page }) => {
  await page.goto("/workspace");
  await waitForEditor(page);
  const invalid = `API T VERSION "1.0.0"
ENDPOINT E { METHOD POST PATH "/x" FIELD e STRING EMAIL ENUM ["a..b@example.com"] REQUIRED RESPONSE 200 }`;
  await setEditorText(page, invalid);
  await compile(page);
  await expect(page.getByTestId("compile-status")).toHaveText(/Failed/);
  await page.getByRole("tab", { name: /Problems/ }).click();
  await expect(page.getByRole("button", { name: /error SEM009:.*not an email address/ })).toBeVisible();
  await expect(page.getByText("No artifacts: compilation failed")).toBeVisible();

  await setEditorText(page, invalid.replace("a..b@example.com", "a.b@example.com"));
  await compile(page);
  await expect(page.getByTestId("compile-status")).toHaveText(/Compiled/);
  await page.getByRole("tab", { name: "Tests" }).click();
  await page.getByTestId("run-scenarios").click();
  await expect(page.getByTestId("scenario-summary")).toHaveText(/Executed: (\d+)\/\1 passed/);
});

test("reports a reserved TypeScript model name and compiles the corrected model", async ({ page }) => {
  await page.goto("/workspace");
  await waitForEditor(page);
  const invalid = `API T VERSION "1.0.0"
MODEL infer { FIELD value STRING }
ENDPOINT Read { METHOD POST PATH "/x" FIELD value infer RESPONSE 200 }`;
  await setEditorText(page, invalid);
  await compile(page);
  await expect(page.getByTestId("compile-status")).toHaveText(/Failed/);
  await page.getByRole("tab", { name: /Problems/ }).click();
  const diagnostic = page.getByRole("button", { name: /error SEM021: Model name 'infer' is a reserved word in generated TypeScript/ });
  await expect(diagnostic).toBeVisible();
  await diagnostic.click();
  await expect(page.locator('[data-testid="editor-container"] .active-line-number')).toHaveText("2");
  await expect(page.getByText("No artifacts: compilation failed")).toBeVisible();

  await setEditorText(page, invalid.replaceAll("infer", "InferredModel"));
  await compile(page);
  await expect(page.getByTestId("compile-status")).toHaveText(/Compiled/);
  await page.getByRole("tab", { name: "Tests" }).click();
  await page.getByTestId("run-scenarios").click();
  await expect(page.getByTestId("scenario-summary")).toHaveText(/Executed: (\d+)\/\1 passed/);
});

test("edit, compile, diagnose a syntax error, fix it, recompile, download", async ({ page }) => {
  await page.goto("/workspace");
  await waitForEditor(page);

  // Open a sample from the sidebar.
  await page.getByRole("button", { name: "Add sample contract" }).click();
  await page.getByRole("button", { name: /Authentication/ }).click();
  await expect(page.getByTestId("active-file-name")).toHaveText("auth (2).apif");
  await waitForEditor(page);

  // Edit the DSL and compile valid source.
  await setEditorText(page, VALID);
  await expect(page.getByTestId("save-state")).toHaveText(/Unsaved changes/);
  await compile(page);
  await expect(page.getByTestId("compile-status")).toHaveText(/Compiled/);
  await expect(page.getByTestId("error-count")).toHaveText("0 errors");

  // Generated artifacts reflect the edited source.
  const openapi = page.getByTestId("artifact-openapi");
  await expect(openapi.locator(".view-lines")).toContainText("openapi: 3.1.0");
  await expect(openapi.locator(".view-lines")).toContainText("title: Library");
  await expect(page.getByText(/Valid \(Ajv 2020 \+ OpenAPI 3\.1 schema/)).toBeVisible();

  // The pipeline tab shows every stage as complete.
  await page.getByRole("tab", { name: "Pipeline" }).click();
  for (const id of ["lexer", "parser", "semantic", "ir", "generate", "validate"]) {
    await expect(page.getByTestId(`stage-${id}`)).toHaveAttribute("data-status", "passed");
  }

  // Introduce a syntax error: outputs become stale until recompilation.
  await setEditorText(page, MISSING_BRACE);
  await expect(page.getByTestId("stale-indicator")).toBeVisible();
  await compile(page);
  await page.getByRole("tab", { name: /Problems/ }).click();
  await expect(page.getByTestId("compile-status")).toHaveText(/Failed/);
  const diagnostic = page.getByRole("button", { name: /error PAR002: Missing closing '}' for endpoint 'CreateBook', line 3, column 21/ });
  await expect(diagnostic).toBeVisible();
  await page.getByRole("tab", { name: "Pipeline" }).click();
  await expect(page.getByTestId("stage-parser")).toHaveAttribute("data-status", "failed");
  for (const id of ["semantic", "ir", "generate", "validate"]) {
    await expect(page.getByTestId(`stage-${id}`)).toHaveAttribute("data-status", "skipped");
  }
  await expect(page.getByText("No artifacts: compilation failed")).toBeVisible();

  // Clicking the diagnostic moves the editor to its location.
  await page.getByRole("tab", { name: /Problems/ }).click();
  await diagnostic.click();
  await expect(page.locator('[data-testid="editor-container"] .active-line-number')).toHaveText("3");

  // Fix the source and compile again.
  await setEditorText(page, VALID);
  await compile(page);
  await expect(page.getByTestId("compile-status")).toHaveText(/Compiled/);

  // Download the JSON Schema artifact and check its content.
  await page.getByRole("tab", { name: "JSON Schema" }).click();
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("download-artifact").click()]);
  expect(download.suggestedFilename()).toBe("library.schema.json");
  const schema = JSON.parse(fs.readFileSync((await download.path())!, "utf8"));
  expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
  expect(schema.$defs.CreateBookRequest.required).toEqual(["title", "isbn"]);
  expect(schema.$defs.CreateBookRequest.properties.copies).toEqual({ type: "integer", minimum: 1, maximum: 50 });

  // Generated test scenarios can be executed and all pass.
  await page.getByRole("tab", { name: "Tests" }).click();
  await page.getByTestId("run-scenarios").click();
  await expect(page.getByTestId("scenario-summary")).toHaveText(/Executed: (\d+)\/\1 passed/);
});

test("non-semver version metadata stays inside the downloaded TypeScript headers", async ({ page }) => {
  await page.goto("/workspace");
  await waitForEditor(page);
  await setEditorText(page, VALID.replace("1.0.0", "release\\npreview"));
  await compile(page);
  await expect(page.getByTestId("compile-status")).toHaveText(/Compiled/);
  await expect(page.getByTestId("error-count")).toHaveText("0 errors");

  for (const [tab, filename] of [["TypeScript", "library.types.ts"], ["Validators", "library.validators.ts"]]) {
    await page.getByRole("tab", { name: tab }).click();
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("download-artifact").click()]);
    expect(download.suggestedFilename()).toBe(filename);
    const source = fs.readFileSync((await download.path())!, "utf8");
    expect(source.split("\n")[0]).toBe("// Generated by APIForge from Library release\\npreview.");
    expect(ts.transpileModule(source, { reportDiagnostics: true }).diagnostics).toEqual([]);
  }
});

test("playground validates request JSON against the generated schema", async ({ page }) => {
  await page.goto("/workspace");
  await waitForEditor(page);
  await setEditorText(page, VALID);
  await compile(page);
  await expect(page.getByTestId("compile-status")).toHaveText(/Compiled/);

  await page.getByRole("link", { name: "Playground" }).click();
  await expect(page).toHaveURL(/\/playground$/);
  await expect(page.getByTestId("playground-path")).toHaveText("/books");
  await expect(page.getByText("No HTTP request is sent")).toBeVisible();

  // The prefilled example is valid.
  await expect(page.locator('[data-testid="playground-input"] .monaco-editor')).toBeVisible();
  await page.getByTestId("validate-button").click();
  await expect(page.getByTestId("validation-result")).toContainText("Valid.");

  // An invalid request is reported with paths and keywords.
  const input = page.locator('[data-testid="playground-input"] .monaco-editor');
  await input.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Delete");
  await page.keyboard.insertText('{"title": "", "copies": 99, "contact": "nope", "extra": true}');
  await page.getByTestId("validate-button").click();
  const result = page.getByTestId("validation-result");
  await expect(result).toContainText("Invalid.");
  await expect(result).toContainText("missing required property 'isbn'");
  await expect(result).toContainText("/copies must be <= 50");
  await expect(result).toContainText('/contact must match format "email"');
  await expect(result).toContainText("unknown property 'extra' is not allowed");
  await expect(result).toContainText("/title must NOT have fewer than 1 characters");

  // Malformed JSON is reported, not thrown.
  await input.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.insertText("{oops");
  await page.getByTestId("validate-button").click();
  await expect(result).toContainText("Invalid JSON");
});

test("projects and files persist across reloads", async ({ page }) => {
  await page.goto("/workspace");
  await waitForEditor(page);

  await page.getByRole("button", { name: "New project" }).click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("Payments");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.getByLabel("Active project")).toHaveValue(/.+/);
  await expect(page.getByLabel("Active project").locator("option:checked")).toHaveText("Payments");

  await page.getByRole("button", { name: "New contract file" }).click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("refunds");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.getByTestId("active-file-name")).toHaveText("refunds.apif");
  await waitForEditor(page);
  await setEditorText(page, VALID);
  await page.keyboard.press("ControlOrMeta+S");
  await expect(page.getByTestId("save-state")).toHaveText(/Saved/);

  // Invalid names are rejected with a message.
  await page.getByRole("button", { name: "New contract file" }).click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("refunds");
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.getByRole("alert").filter({ hasText: 'A file named "refunds.apif" already exists.' })).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();

  await page.reload();
  await waitForEditor(page);
  await expect(page.getByLabel("Active project").locator("option:checked")).toHaveText("Payments");
  await expect(page.getByTestId("active-file-name")).toHaveText("refunds.apif");
  await expect(page.locator('[data-testid="editor-container"] .view-lines')).toContainText("API Library");

  // Delete requires confirmation.
  await page.getByRole("button", { name: "Delete refunds.apif" }).click();
  await expect(page.getByRole("dialog", { name: "Delete contract file?" })).toBeVisible();
  await page.getByRole("button", { name: "Delete file" }).click();
  await expect(page.getByRole("list", { name: "Contract files" }).getByText("refunds.apif")).toHaveCount(0);
});

test("export and re-import a project", async ({ page }) => {
  await page.goto("/workspace");
  await waitForEditor(page);
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export project" }).click()]);
  expect(download.suggestedFilename()).toBe("samples.apiforge.json");
  const exported = JSON.parse(fs.readFileSync((await download.path())!, "utf8"));
  expect(exported.format).toBe("apiforge-project");
  expect(exported.project.files).toHaveLength(4);

  await page.getByTestId("import-input").setInputFiles({ name: "samples.apiforge.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(exported)) });
  await expect(page.getByText("Imported project from samples.apiforge.json.")).toBeVisible();
  await expect(page.getByLabel("Active project").locator("option:checked")).toHaveText("Samples (2)");

  // Untrusted data is validated.
  await page.getByTestId("import-input").setInputFiles({ name: "bad.json", mimeType: "application/json", buffer: Buffer.from('{"format":"apiforge-project","version":1,"project":{"name":"x","files":[{"name":"a.apif","content":5}]}}') });
  await expect(page.getByText(/Import failed: Not an APIForge project file at project\.files\.0\.content/)).toBeVisible();
});

test("maximum-length project imports and file duplicates stay distinct after reload", async ({ page }) => {
  await page.goto("/workspace");
  await waitForEditor(page);
  const projectName = "P".repeat(64);
  const fileName = `${"F".repeat(59)}.apif`;
  const copyName = `${"F".repeat(55)} (2).apif`;
  const importFile = {
    name: "long-names.json",
    mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ format: "apiforge-project", version: 1, project: {
      name: projectName, files: [{ name: fileName, content: VALID }],
    } })),
  };
  const activeProject = page.getByLabel("Active project").locator("option:checked");
  await page.getByTestId("import-input").setInputFiles(importFile);
  await expect(activeProject).toHaveText(projectName);
  await page.getByTestId("import-input").setInputFiles(importFile);
  await expect(activeProject).toHaveText(`${"P".repeat(60)} (2)`);
  await page.getByRole("button", { name: `Duplicate ${fileName}`, exact: true }).click();
  await expect(page.getByTestId("active-file-name")).toHaveText(copyName);
  await page.reload();
  await waitForEditor(page);
  await expect(activeProject).toHaveText(`${"P".repeat(60)} (2)`);
  await expect(page.getByTestId("active-file-name")).toHaveText(copyName);
  await expect(page.getByRole("list", { name: "Contract files" }).getByText(fileName, { exact: true })).toBeVisible();
  await expect(page.locator('[data-testid="editor-container"] .view-lines')).toContainText("API Library");
});

test("theme preference persists after reload", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.goto("/workspace");
  await waitForEditor(page);
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.getByTestId("theme-toggle").first().click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator(".monaco-editor").first()).toBeVisible();
  await expect(page.locator(".monaco-editor.vs-dark").first()).toBeVisible();
});

test("first visit follows the OS colour scheme", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/documentation");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.getByRole("heading", { name: "Grammar (EBNF)" })).toBeVisible();
});

test("all routes render", async ({ page }) => {
  for (const [path, heading] of [
    ["/artifacts", "Artifacts"],
    ["/playground", "Playground"],
    ["/documentation", "Documentation"],
  ] as const) {
    const response = await page.goto(path);
    expect(response?.status()).toBe(200);
    await expect(page.getByRole("heading", { level: 1, name: heading })).toBeAttached();
  }
});

test("mobile layout switches between editor, artifacts and problems", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/workspace");
  await waitForEditor(page);
  await compile(page);
  await page.getByRole("tab", { name: "Artifacts" }).click();
  await expect(page.getByTestId("artifact-openapi")).toBeVisible();
  await expect(page.getByTestId("editor-container")).toBeHidden();
  await page.getByRole("tab", { name: /Problems \(0\)/ }).click();
  await expect(page.getByText("No problems")).toBeVisible();
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(scrollWidth).toBeLessThanOrEqual(390);
  await page.getByRole("button", { name: "Open navigation" }).click();
  await expect(page.getByRole("link", { name: "Documentation" })).toBeVisible();
  // With the drawer open the sidebar is rendered twice (drawer + hidden desktop copy): ids must stay unique.
  const axe = await new AxeBuilder({ page }).exclude(".monaco-editor").analyze();
  expect(axe.violations.filter((v) => v.impact === "serious" || v.impact === "critical" || v.id.startsWith("duplicate-id")).map((v) => v.id)).toEqual([]);
});

test("malformed exponent highlights one lexical error and recompiles after correction", async ({ page }) => {
  await page.goto("/workspace");
  await waitForEditor(page);
  await setEditorText(page, VALID.replace("RANGE 1 TO 50", "RANGE 1e+ TO 50"));
  await compile(page);
  await page.getByRole("tab", { name: /Problems/ }).click();
  const diagnostic = page.getByRole("button", { name: /error LEX003: Malformed number literal '1e\+'/ });
  await expect(diagnostic).toHaveCount(1);
  await expect(diagnostic).toBeVisible();
  await expect(page.getByRole("button", { name: /error LEX001:/ })).toHaveCount(0);
  await diagnostic.click();
  await expect(page.locator('[data-testid="editor-container"] .active-line-number')).toHaveText("9");
  await expect(page.getByText("No artifacts: compilation failed")).toBeVisible();
  await setEditorText(page, VALID);
  await compile(page);
  await expect(page.getByTestId("compile-status")).toHaveText(/Compiled/);
  await expect(page.getByTestId("error-count")).toHaveText("0 errors");
});


test("failed recovery backup preserves the original bytes when selecting and saving samples", async ({ page }) => {
  const key = "apiforge.workspace.v1";
  const raw = '{"version":1,"projects":[{"name":"unreadable-original"}]}';
  await page.addInitScript(({ key, raw }) => {
    localStorage.setItem(key, raw);
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (name.startsWith(key + ".unreadable-")) throw new DOMException("full", "QuotaExceededError");
      set.call(this, name, value);
    };
  }, { key, raw });
  await page.goto("/workspace");
  await waitForEditor(page);
  await page.getByRole("button", { name: "Add sample contract" }).click();
  await page.getByRole("button", { name: /Authentication/ }).click();
  await expect(page.getByTestId("active-file-name")).toHaveText("auth (2).apif");
  await waitForEditor(page);
  await setEditorText(page, VALID);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  expect(await page.evaluate(key => localStorage.getItem(key), key)).toBe(raw);
  await expect(page.getByRole("alert").filter({ hasText: "could not be backed up" })).toBeVisible();
  await expect(page.getByTestId("save-state")).toContainText("In memory only");
});

test("rejects a nonzero underflowed bound and compiles the corrected contract", async ({ page }) => {
  await page.goto("/workspace");
  await waitForEditor(page);
  const invalid = `API Tiny VERSION "1.0.0"
ENDPOINT Check { METHOD POST PATH "/check" FIELD value NUMBER REQUIRED RANGE 1e-999 TO 1 RESPONSE 200 }`;
  await setEditorText(page, invalid);
  await compile(page);
  await expect(page.getByTestId("compile-status")).toHaveText(/Failed/);
  await page.getByRole("tab", { name: /Problems/ }).click();
  const diagnostic = page.getByRole("button", { name: /error LEX003:.*underflows to zero/ });
  await expect(diagnostic).toBeVisible();
  await diagnostic.click();
  await expect(page.locator('[data-testid="editor-container"] .active-line-number')).toHaveText("2");
  await expect(page.getByText("No artifacts: compilation failed")).toBeVisible();

  await setEditorText(page, invalid.replace("1e-999", "5e-324"));
  await compile(page);
  await expect(page.getByTestId("compile-status")).toHaveText(/Compiled/);
  await page.getByRole("tab", { name: "Tests" }).click();
  await page.getByTestId("run-scenarios").click();
  await expect(page.getByTestId("scenario-summary")).toHaveText(/Executed: (\d+)\/\1 passed/);
});

test("preserves the stored snapshot when another tab writes conflicting file identities", async ({ page, context }) => {
  await page.goto("/workspace");
  await waitForEditor(page);
  await setEditorText(page, VALID);
  const writer = await context.newPage();
  await writer.goto("/workspace");
  await waitForEditor(writer);
  const raw = await writer.evaluate(() => {
    const key = "apiforge.workspace.v1";
    const data = JSON.parse(localStorage.getItem(key)!);
    data.projects[0].files.push({ ...data.projects[0].files[0], name: "duplicate.apif" });
    const raw = JSON.stringify(data);
    localStorage.setItem(key, raw);
    return raw;
  });
  await expect(page.getByText(/Saved workspace from another tab is invalid/)).toBeVisible();
  await expect(page.getByRole("list", { name: "Contract files" }).getByText("duplicate.apif")).toHaveCount(0);
  await page.keyboard.press("ControlOrMeta+S");
  await expect(page.getByTestId("save-state")).toHaveText(/In memory only/i);
  expect(await page.evaluate(() => localStorage.getItem("apiforge.workspace.v1"))).toBe(raw);
  await expect(page.locator('[data-testid="editor-container"] .view-lines')).toContainText("API Library");
  await writer.close();
});
