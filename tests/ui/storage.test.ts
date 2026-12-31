// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  STORAGE_KEY,
  createDefaultWorkspace,
  exportProject,
  importProject,
  loadWorkspace,
  saveWorkspace,
  uniqueName,
  validateName,
} from "@/lib/storage/workspace-storage";
import { SAMPLES } from "@/config/samples";
import { LIMITS, nameSchema, workspaceSchema } from "@/lib/storage/schema";

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe("workspace storage", () => {
  it("creates a sample workspace on first visit", () => {
    const { data, status } = loadWorkspace();
    expect(status.state).toBe("ready");
    expect(data.projects[0].files.map((f) => f.name)).toEqual(SAMPLES.map((s) => s.fileName));
  });

  it("round-trips through localStorage", () => {
    const data = createDefaultWorkspace();
    expect(saveWorkspace(data).state).toBe("ready");
    expect(loadWorkspace().data).toEqual(data);
  });

  it("sets aside corrupt data instead of trusting it", () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: 1, projects: [{ id: 1 }] }));
    const result = loadWorkspace();
    expect(result.status.state).toBe("error");
    expect(localStorage.getItem(result.recoveredBackupKey!)).toContain('"id":1');
    expect(result.data.projects).toHaveLength(1);
  });

  it("does not claim a recovery backup exists when its write fails", () => {
    const raw = '{"invalid":"original"}';
    localStorage.setItem(STORAGE_KEY, raw);
    const set = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key.startsWith(STORAGE_KEY + ".unreadable-")) throw new DOMException("full", "QuotaExceededError");
      set.call(this, key, value);
    });
    const result = loadWorkspace();
    expect(result.status).toMatchObject({ state: "unavailable", message: expect.stringContaining("could not be backed up") });
    expect(result.recoveredBackupKey).toBeUndefined();
    expect(result.firstVisit).toBeUndefined();
    expect(localStorage.getItem(STORAGE_KEY)).toBe(raw);
  });

  it("repairs dangling active ids", () => {
    const data = createDefaultWorkspace();
    saveWorkspace({ ...data, activeFileId: "missing" });
    expect(loadWorkspace().data.activeFileId).toBe(data.projects[0].files[0].id);
  });
});

describe("project import/export", () => {
  it("exports names and contents only and imports with fresh ids", () => {
    const project = createDefaultWorkspace().projects[0];
    const text = exportProject(project);
    const parsed = JSON.parse(text);
    expect(Object.keys(parsed.project.files[0])).toEqual(["name", "content"]);
    const r = importProject(text, ["Samples"]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.project.name).toBe("Samples (2)");
      expect(r.project.id).not.toBe(project.id);
      expect(r.project.files.map((f) => f.content)).toEqual(project.files.map((f) => f.content));
    }
  });

  it("rejects malformed or hostile input", () => {
    expect(importProject("not json", [])).toMatchObject({ ok: false, error: expect.stringContaining("Not valid JSON") });
    expect(importProject("{}", [])).toMatchObject({ ok: false });
    const extraKey = { format: "apiforge-project", version: 1, project: { name: "X", files: [{ name: "a.apif", content: "", __proto__x: 1 }] } };
    expect(importProject(JSON.stringify(extraKey), [])).toMatchObject({ ok: false });
    const badName = { format: "apiforge-project", version: 1, project: { name: "<script>", files: [] } };
    expect(importProject(JSON.stringify(badName), [])).toMatchObject({ ok: false });
    const dup = { format: "apiforge-project", version: 1, project: { name: "X", files: [{ name: "a.apif", content: "" }, { name: "a.apif", content: "" }] } };
    expect(importProject(JSON.stringify(dup), [])).toMatchObject({ ok: false, error: expect.stringContaining("Duplicate") });
    expect(importProject("x".repeat(5 * 1024 * 1024), [])).toMatchObject({ ok: false, error: expect.stringContaining("4 MB") });
  });
});

describe("names", () => {
  it("validates and normalises names", () => {
    expect(validateName("orders", "file", [])).toEqual({ ok: true, name: "orders.apif" });
    expect(validateName("orders", "file", ["orders.apif"])).toMatchObject({ ok: false });
    expect(validateName("", "project", [])).toMatchObject({ ok: false });
    expect(validateName("../etc", "file", [])).toMatchObject({ ok: false });
    expect(uniqueName("a.apif", ["a.apif", "a (2).apif"])).toBe("a (3).apif");
  });
});

describe("audit regressions: storage limits are enforced before writing (F7)", () => {
  it("refuses to write a file over the size limit and keeps the stored workspace readable", () => {
    const data = createDefaultWorkspace();
    expect(saveWorkspace(data).state).toBe("ready");
    const tooBig = structuredClone(data);
    tooBig.projects[0].files[0].content = "x".repeat(600 * 1024);
    const r = saveWorkspace(tooBig);
    expect(r).toEqual({ state: "invalid", message: 'File "students.apif": content is longer than 524,288 characters' });
    const loaded = loadWorkspace();
    expect(loaded.status.state).toBe("ready");
    expect(loaded.data).toEqual(data);
  });

  it("refuses more than 100 projects", () => {
    const data = createDefaultWorkspace();
    const many = { ...data, projects: Array.from({ length: 101 }, (_, i) => ({ ...data.projects[0], id: `p${i}`, name: `P${i}` })) };
    expect(saveWorkspace(many)).toMatchObject({ state: "invalid", message: expect.stringContaining("at most 100 projects") });
  });
});

describe("bounded duplicate names", () => {
  it("reserves room for the sequence suffix before truncating a long name", () => {
    const name = "P".repeat(63);
    expect(uniqueName(name, [name])).toBe(`${"P".repeat(60)} (2)`);
  });

  it("terminates at the exact limit and keeps the complete suffix across collisions", () => {
    const name = "P".repeat(LIMITS.nameLength);
    const existing = [name, ...Array.from({ length: 8 }, (_, i) => `${"P".repeat(60)} (${i + 2})`)];
    expect(uniqueName(name, existing)).toBe(`${"P".repeat(59)} (10)`);
  });

  it("preserves ordinary file extensions and returns a valid name even for an unusually long extension", () => {
    const name = `${"F".repeat(59)}.apif`;
    expect(uniqueName(name, [name])).toBe(`${"F".repeat(55)} (2).apif`);
    const unusual = `A.${"x".repeat(62)}`;
    const copy = uniqueName(unusual, [unusual]);
    expect(copy).toHaveLength(LIMITS.nameLength);
    expect(copy).toMatch(/^A \(2\)\./);
    expect(nameSchema.parse(copy)).toBe(copy);
    expect(uniqueName(unusual, [unusual, copy])).not.toBe(copy);
  });

  it("imports a duplicate max-length project without altering its content", () => {
    const project = createDefaultWorkspace().projects[0];
    project.name = "P".repeat(LIMITS.nameLength);
    const result = importProject(exportProject(project), [project.name]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.project.name).toBe(`${"P".repeat(60)} (2)`);
      expect(result.project.files.map(f => f.content)).toEqual(project.files.map(f => f.content));
    }
  });
});

describe("workspace identity boundaries", () => {
  it.each(["duplicate project", "duplicate file in project", "duplicate file across projects", "toString", "constructor", "__proto__"])("rejects %s without replacing stored data", (kind) => {
    const original = createDefaultWorkspace();
    expect(saveWorkspace(original).state).toBe("ready");
    const before = localStorage.getItem(STORAGE_KEY);
    const data = structuredClone(original);
    const first = data.projects[0];
    if (kind === "duplicate project") {
      data.projects.push({ ...first, name: "Other", files: [] });
    } else if (kind === "duplicate file in project") {
      first.files.push({ ...first.files[0], name: "other.apif" });
    } else if (kind === "duplicate file across projects") {
      data.projects.push({ ...first, id: "second-project", name: "Other", files: [{ ...first.files[0], name: "other.apif" }] });
    } else {
      first.files[0].id = kind;
    }
    expect(workspaceSchema.safeParse(data).success).toBe(false);
    expect(saveWorkspace(data).state).toBe("invalid");
    expect(localStorage.getItem(STORAGE_KEY)).toBe(before);
    const raw = JSON.stringify(data);
    localStorage.setItem(STORAGE_KEY, raw);
    const loaded = loadWorkspace();
    expect(loaded.status.state).toBe("error");
    expect(localStorage.getItem(loaded.recoveredBackupKey!)).toBe(raw);
    expect(localStorage.getItem(STORAGE_KEY)).toBe(raw);
  });

  it("allows existing distinct arbitrary and generated IDs, including dangling selection recovery", () => {
    const data = createDefaultWorkspace();
    data.projects[0].id = "old-project";
    data.projects[0].files[0].id = "id-old-fallback";
    data.activeProjectId = "missing";
    data.activeFileId = "missing";
    expect(saveWorkspace(data).state).toBe("ready");
    expect(loadWorkspace().data.activeFileId).toBe("id-old-fallback");
  });
});
