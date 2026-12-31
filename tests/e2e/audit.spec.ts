import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

async function waitForEditor(page: Page) {
  await expect(page.locator('[data-testid="editor-container"] .monaco-editor')).toBeVisible();
}

async function compile(page: Page) {
  await page.getByTestId("compile-button").click();
  await expect(page.getByTestId("compile-button")).toHaveText("Compile");
}

/** axe-core scan; serious and critical violations fail the test. Monaco's internal widgets are third-party and excluded. */
async function expectAccessible(page: Page, label: string) {
  const results = await new AxeBuilder({ page }).exclude(".monaco-editor").analyze();
  const blocking = results.violations
    .filter((v) => v.impact === "serious" || v.impact === "critical")
    .map((v) => `${label}: ${v.id} (${v.impact}) ${v.help} -> ${v.nodes.slice(0, 3).map((n) => n.target.join(" ")).join(" | ")}`);
  expect(blocking).toEqual([]);
}

for (const theme of ["light", "dark"] as const) {
  test(`no serious accessibility violations (${theme} theme)`, async ({ page }) => {
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await page.goto("/workspace");
    await waitForEditor(page);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await compile(page);
    await expectAccessible(page, "workspace/problems");
    for (const tab of ["Pipeline", "Tokens", "AST", "IR", "Semantic", "History"]) {
      await page.getByRole("tab", { name: new RegExp(`^${tab}`) }).click();
      await expectAccessible(page, `workspace/${tab}`);
    }
    await page.getByRole("tab", { name: "Tests" }).click();
    await page.getByTestId("run-scenarios").click();
    await expectAccessible(page, "workspace/tests");
    for (const path of ["/artifacts", "/playground", "/documentation"]) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 })).toBeAttached();
      await page.waitForTimeout(300);
      await expectAccessible(page, path);
    }
  });
}

test("rename and duplicate contract files", async ({ page }) => {
  await page.goto("/workspace");
  await waitForEditor(page);
  await page.getByRole("button", { name: "Rename auth.apif" }).click();
  const name = page.getByRole("textbox", { name: "Name", exact: true });
  await expect(name).toHaveValue("auth.apif");
  await name.fill("login-api");
  await page.getByRole("button", { name: "Rename", exact: true }).click();
  const files = page.getByRole("list", { name: "Contract files" });
  await expect(files.getByText("login-api.apif")).toBeVisible();

  await page.getByRole("button", { name: "Duplicate login-api.apif" }).click();
  await expect(page.getByTestId("active-file-name")).toHaveText("login-api (2).apif");
  await waitForEditor(page);
  await expect(page.locator('[data-testid="editor-container"] .view-lines')).toContainText("API AuthService");

  await page.reload();
  await waitForEditor(page);
  await expect(files.getByText("login-api (2).apif")).toBeVisible();
});

test("switching files keeps each file's unsaved edits and compilation separate", async ({ page }) => {
  await page.goto("/workspace");
  await waitForEditor(page);
  await compile(page);
  await expect(page.getByTestId("compile-status")).toHaveText(/Compiled/);

  await page.getByRole("button", { name: "broken.apif", exact: true }).click();
  await expect(page.getByTestId("active-file-name")).toHaveText("broken.apif");
  await waitForEditor(page);
  await expect(page.getByTestId("compile-status")).toHaveCount(0);
  await compile(page);
  await expect(page.getByTestId("compile-status")).toHaveText(/Failed/);
  await expect(page.getByTestId("error-count")).toHaveText("11 errors");

  // Edit broken.apif without saving, switch away and back: the edit survives and outputs are stale.
  const editor = page.locator('[data-testid="editor-container"] .monaco-editor');
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await page.keyboard.insertText("\n// edited");
  await expect(page.getByTestId("compile-status")).toHaveText(/Outdated/);
  await page.getByRole("button", { name: "students.apif", exact: true }).click();
  await waitForEditor(page);
  await expect(page.getByTestId("compile-status")).toHaveText(/Compiled/);
  await page.getByRole("button", { name: /^broken\.apif( unsaved changes)?$/ }).click();
  await waitForEditor(page);
  await editor.click();
  await page.keyboard.press("ControlOrMeta+End");
  await expect(page.locator('[data-testid="editor-container"] .view-lines')).toContainText("// edited");
  await expect(page.getByTestId("compile-status")).toHaveText(/Outdated/);
  await expect(page.getByTestId("save-state")).toHaveText(/Unsaved changes/);
});

test("sidebar artifact links switch the artifact page tab", async ({ page }) => {
  await page.goto("/workspace");
  await waitForEditor(page);
  await compile(page);
  await page.getByRole("link", { name: "university.types.ts" }).click();
  await expect(page).toHaveURL(/artifact=typescript/);
  await expect(page.getByRole("tab", { name: "TypeScript" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("artifact-typescript").locator(".view-lines")).toContainText("export interface Student");
  // While on the page, another link must switch tabs too.
  await page.getByRole("link", { name: "university.scenarios.json" }).click();
  await expect(page.getByRole("tab", { name: "Tests" })).toHaveAttribute("aria-selected", "true");
  await page.getByRole("link", { name: "university.openapi.json" }).click();
  await expect(page.getByRole("tab", { name: "OpenAPI" })).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("button", { name: "JSON", exact: true })).toHaveAttribute("aria-pressed", "true");
});

test("a second tab's changes are not overwritten", async ({ context }) => {
  const a = await context.newPage();
  await a.goto("/workspace");
  await waitForEditor(a);
  const b = await context.newPage();
  await b.goto("/workspace");
  await waitForEditor(b);

  await b.getByRole("button", { name: "New contract file" }).click();
  await b.getByRole("textbox", { name: "Name", exact: true }).fill("from-tab-b");
  await b.getByRole("button", { name: "Create" }).click();
  await expect(b.getByTestId("active-file-name")).toHaveText("from-tab-b.apif");

  // Tab A writes after B: it must not drop B's file.
  await expect(a.getByRole("list", { name: "Contract files" }).getByText("from-tab-b.apif")).toBeVisible();
  await a.getByRole("button", { name: "auth.apif", exact: true }).click();
  await a.reload();
  await waitForEditor(a);
  await expect(a.getByRole("list", { name: "Contract files" }).getByText("from-tab-b.apif")).toBeVisible();
});

test("same-file edits in two tabs do not silently overwrite each other", async ({ context }) => {
  const a = await context.newPage();
  await a.goto("/workspace");
  await waitForEditor(a);
  const b = await context.newPage();
  await b.goto("/workspace");
  await waitForEditor(b);
  async function edit(p: Page, text: string) {
    await p.locator('[data-testid="editor-container"] .monaco-editor').click();
    await p.keyboard.press("ControlOrMeta+A");
    await p.keyboard.press("Delete");
    await p.keyboard.insertText(text);
    await expect(p.getByTestId("save-state")).toContainText("Unsaved changes");
  }
  const local = 'API LocalDraft VERSION "1.0.0"';
  const remote = 'API RemoteDraft VERSION "1.0.0"';
  await edit(a, local);
  await edit(b, remote);
  await b.getByRole("button", { name: "Save", exact: true }).click();
  await expect(b.getByTestId("save-state")).toContainText("Saved");
  // Another committed file acts as a positive synchronization marker.
  await b.getByRole("button", { name: "New contract file" }).click();
  await b.getByRole("textbox", { name: "Name", exact: true }).fill("sync-marker");
  await b.getByRole("button", { name: "Create" }).click();
  await expect(a.getByRole("list", { name: "Contract files" }).getByText("sync-marker.apif")).toBeVisible();
  await a.getByRole("button", { name: "Save", exact: true }).click();
  await expect(a.getByText(/Save failed:.*changed in another tab/)).toBeVisible();
  await expect(a.getByTestId("save-state")).toContainText("Unsaved changes");
  await expect(a.locator('[data-testid="editor-container"] .view-lines')).toContainText("LocalDraft");
  const persisted = await b.evaluate(() => JSON.parse(localStorage.getItem("apiforge.workspace.v1")!).projects[0].files.find((f: {name: string}) => f.name === "students.apif").content);
  expect(persisted).toBe(remote);
});

test("a clean saved editor follows newer content from the second tab", async ({ context }) => {
  const a = await context.newPage();
  await a.goto("/workspace");
  await waitForEditor(a);
  async function save(p: Page, text: string) {
    await p.locator('[data-testid="editor-container"] .monaco-editor').click();
    await p.keyboard.press("ControlOrMeta+A");
    await p.keyboard.press("Delete");
    await p.keyboard.insertText(text);
    await p.getByRole("button", { name: "Save", exact: true }).click();
    await expect(p.getByTestId("save-state")).toContainText("Saved");
  }
  await save(a, 'API SavedFirst VERSION "1.0.0"');
  const b = await context.newPage();
  await b.goto("/workspace");
  await waitForEditor(b);
  await save(b, 'API SavedSecond VERSION "1.0.0"');
  await expect(a.locator('[data-testid="editor-container"] .view-lines')).toContainText("SavedSecond");
  await expect(a.getByTestId("save-state")).toContainText("Saved");
  await expect(a.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
});

test("tablet layout has no horizontal overflow and switches views", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 1180 });
  await page.goto("/workspace");
  await waitForEditor(page);
  await compile(page);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(820);
  await page.getByRole("tab", { name: "Artifacts" }).click();
  await expect(page.getByTestId("artifact-openapi")).toBeVisible();
  for (const path of ["/playground", "/documentation", "/artifacts"]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeAttached();
    expect(await page.evaluate(() => document.documentElement.scrollWidth), path).toBeLessThanOrEqual(820);
  }
});

test("narrow phone (320px) keeps the toolbar usable", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto("/workspace");
  await waitForEditor(page);
  await expect(page.getByTestId("compile-button")).toBeInViewport();
  await expect(page.getByRole("button", { name: "Open navigation" })).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
});

test("playground input shown after a recompile is the input that gets validated", async ({ page }) => {
  await page.goto("/workspace");
  await waitForEditor(page);
  const contract = (max: number) => `API Lib VERSION "1.0.0"\nENDPOINT Add { METHOD POST PATH "/b" FIELD title STRING REQUIRED MAX_LENGTH ${max} RESPONSE 201 }\n`;
  const setEditor = async (text: string) => {
    await page.locator('[data-testid="editor-container"] .monaco-editor').click();
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.press("Delete");
    await page.keyboard.insertText(text);
  };
  await setEditor(contract(50));
  await compile(page);
  await page.getByRole("link", { name: "Playground" }).click();
  const input = page.locator('[data-testid="playground-input"] .monaco-editor');
  await expect(input).toBeVisible();
  await input.click();
  await page.keyboard.press("ControlOrMeta+A");
  await page.keyboard.press("Delete");
  await page.keyboard.insertText('{"title": 42}');
  await page.getByTestId("validate-button").click();
  await expect(page.getByTestId("validation-result")).toContainText("/title must be string");

  // Recompile a changed contract; the playground resets to the new example and must display it.
  await page.getByRole("link", { name: "Workspace" }).click();
  await waitForEditor(page);
  await setEditor(contract(3));
  await compile(page);
  await page.getByRole("link", { name: "Playground" }).click();
  await expect(input).toBeVisible();
  await expect(input.locator(".view-lines")).not.toContainText("42");
  await expect(input.locator(".view-lines")).toContainText('"title": "exa"');
  await page.getByTestId("validate-button").click();
  await expect(page.getByTestId("validation-result")).toContainText("Valid.");
});

test("navigating between all pages and back never crashes the editors", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/workspace");
  await waitForEditor(page);
  await compile(page);
  for (const link of ["Playground", "Workspace", "Artifacts", "Workspace", "Documentation", "Playground", "Artifacts", "Workspace"]) {
    await page.getByRole("navigation", { name: "Workspace" }).getByRole("link", { name: link, exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: link })).toBeAttached();
    if (link === "Workspace") await waitForEditor(page);
    if (link === "Playground") await expect(page.locator('[data-testid="playground-input"] .monaco-editor')).toBeVisible();
  }
  await expect(page.getByText("This page couldn’t load")).toHaveCount(0);
  expect(errors).toEqual([]);
});
