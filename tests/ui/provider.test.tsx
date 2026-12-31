// @vitest-environment jsdom
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useWorkspace, WorkspaceProvider } from "@/components/providers/workspace-provider";
import { createDefaultWorkspace, STORAGE_KEY } from "@/lib/storage/workspace-storage";

type Ctx = ReturnType<typeof useWorkspace>;

function mount() {
  const ref: { current: Ctx | null } = { current: null };
  function Probe() {
    ref.current = useWorkspace();
    return null;
  }
  render(
    <WorkspaceProvider>
      <Probe />
    </WorkspaceProvider>,
  );
  return () => ref.current!;
}

beforeEach(() => localStorage.clear());
afterEach(() => vi.restoreAllMocks());

describe("WorkspaceProvider", () => {
  it("saves drafts to storage and compiles the latest text", async () => {
    const ws = mount();
    const file = ws().activeFile!;
    act(() => ws().updateDraft(file.id, 'API Edited VERSION "1.0.0"'));
    expect(ws().isDirty(file.id)).toBe(true);
    let r: unknown;
    act(() => {
      r = ws().saveFile(file.id);
    });
    expect(r).toEqual({ ok: true });
    expect(ws().isDirty(file.id)).toBe(false);
    expect(localStorage.getItem(STORAGE_KEY)).toContain("API Edited");
    const result = await act(() => ws().compileActive());
    expect(result!.source).toBe('API Edited VERSION "1.0.0"');
    expect(ws().activeStale).toBe(false);
    act(() => ws().updateDraft(file.id, 'API Edited2 VERSION "1.0.0"'));
    expect(ws().activeStale).toBe(true);
  });

  it("F7: rejects an oversized save, keeps the draft dirty and storage untouched", () => {
    const ws = mount();
    const file = ws().activeFile!;
    const before = localStorage.getItem(STORAGE_KEY);
    act(() => ws().updateDraft(file.id, "x".repeat(600 * 1024)));
    let r: { ok: boolean; error?: string } = { ok: true };
    act(() => {
      r = ws().saveFile(file.id);
    });
    expect(r).toEqual({ ok: false, error: 'File "students.apif": content is longer than 524,288 characters' });
    expect(ws().isDirty(file.id)).toBe(true);
    expect(localStorage.getItem(STORAGE_KEY)).toBe(before);
  });

  it("F7: a quota error rejects edits but still allows switching files", () => {
    const ws = mount();
    const [a, b] = ws().activeProject!.files;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation((key: string) => {
      if (key === STORAGE_KEY) throw new DOMException("full", "QuotaExceededError");
    });
    let r: { ok: boolean; error?: string } = { ok: true };
    act(() => {
      r = ws().createFile("new.apif");
    });
    expect(r).toEqual({ ok: false, error: "Browser storage is full. Export your projects and delete unused files." });
    expect(ws().activeProject!.files.map((f) => f.name)).not.toContain("new.apif");
    act(() => ws().selectFile(b.id));
    expect(ws().activeFile!.id).toBe(b.id);
    expect(ws().storage.state).toBe("error");
    expect(a.id).not.toBe(b.id);
  });

  it("F9: adopts changes written by another tab without losing local drafts", () => {
    const ws = mount();
    const file = ws().activeFile!;
    act(() => ws().updateDraft(file.id, "local draft"));
    const other = JSON.parse(localStorage.getItem(STORAGE_KEY)!);
    other.projects[0].files.push({ id: "from-other-tab", name: "other.apif", content: "", createdAt: 1, updatedAt: 1 });
    other.activeFileId = "from-other-tab";
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY, newValue: JSON.stringify(other) }));
    });
    expect(ws().activeProject!.files.map((f) => f.name)).toContain("other.apif");
    expect(ws().activeFile!.id).toBe(file.id);
    expect(ws().getSource(file.id)).toBe("local draft");
  });

  it("rejects a save when another tab changed the same dirty file, retaining both versions", () => {
    const ws = mount();
    const file = ws().activeFile!;
    act(() => ws().updateDraft(file.id, "local draft"));
    const other = JSON.parse(localStorage.getItem(STORAGE_KEY)!);
    other.projects[0].files[0].content = "other tab draft";
    const raw = JSON.stringify(other);
    localStorage.setItem(STORAGE_KEY, raw);
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY, newValue: raw })));
    expect(ws().getSource(file.id)).toBe("local draft");
    let r: { ok: boolean; error?: string } = { ok: true };
    act(() => { r = ws().saveFile(file.id); });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("changed in another tab") });
    expect(localStorage.getItem(STORAGE_KEY)).toBe(raw);
    expect(ws().isDirty(file.id)).toBe(true);
    act(() => ws().updateDraft(file.id, "local continued"));
    act(() => { expect(ws().saveFile(file.id).ok).toBe(false); });
    act(() => { expect(ws().duplicateFile(file.id).ok).toBe(true); });
    expect(ws().activeFile?.content).toBe("local continued");
    expect(ws().activeProject?.files.find(f => f.id === file.id)?.content).toBe("other tab draft");
  });

  it("adopts remote changes after a clean local save, without manufacturing a stale draft", () => {
    const ws = mount();
    const file = ws().activeFile!;
    act(() => ws().updateDraft(file.id, "saved locally"));
    act(() => { expect(ws().saveFile(file.id).ok).toBe(true); });
    const other = JSON.parse(localStorage.getItem(STORAGE_KEY)!);
    other.projects[0].files[0].content = "new remote content";
    const raw = JSON.stringify(other);
    localStorage.setItem(STORAGE_KEY, raw);
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY, newValue: raw })));
    expect(ws().getSource(file.id)).toBe("new remote content");
    expect(ws().isDirty(file.id)).toBe(false);
    act(() => ws().updateDraft(file.id, "next local edit"));
    act(() => { expect(ws().saveFile(file.id).ok).toBe(true); });
    expect(ws().activeFile?.content).toBe("next local edit");
  });

  it("permits a dirty save after unrelated tab changes and resets the base when another tab saves the same draft", () => {
    const ws = mount();
    const file = ws().activeFile!;
    const external = (patch: (data: ReturnType<typeof ws>["data"]) => void) => {
      const other = JSON.parse(localStorage.getItem(STORAGE_KEY)!);
      patch(other);
      const raw = JSON.stringify(other);
      localStorage.setItem(STORAGE_KEY, raw);
      act(() => window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY, newValue: raw })));
    };
    act(() => ws().updateDraft(file.id, "first local edit"));
    external(d => { d.projects[0].files[1].content = "separate file"; });
    act(() => { expect(ws().saveFile(file.id).ok).toBe(true); });
    expect(ws().activeProject!.files[1].content).toBe("separate file");
    act(() => ws().updateDraft(file.id, "matching edit"));
    external(d => { d.projects[0].files[0].content = "matching edit"; });
    expect(ws().isDirty(file.id)).toBe(false);
    act(() => ws().updateDraft(file.id, "next edit"));
    act(() => { expect(ws().saveFile(file.id).ok).toBe(true); });
    expect(ws().activeFile?.content).toBe("next edit");
  });

  it("keeps unreadable original bytes when the recovery backup fails", () => {
    const raw = '{"version":1,"projects":[{"name":"unreadable-original"}]}';
    localStorage.setItem(STORAGE_KEY, raw);
    const set = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key.startsWith(STORAGE_KEY + ".unreadable-")) throw new DOMException("full", "QuotaExceededError");
      set.call(this, key, value);
    });
    const ws = mount();
    // Even if storage becomes writable later in the session, the examples
    // must not silently replace the original unreadable workspace.
    spy.mockRestore();
    act(() => ws().selectFile(ws().activeProject!.files[1].id));
    act(() => { expect(ws().createFile("temporary.apif")).toEqual({ ok: true }); });
    expect(ws().activeFile!.name).toBe("temporary.apif");
    expect(localStorage.getItem(STORAGE_KEY)).toBe(raw);
    expect(ws().storage).toMatchObject({ state: "unavailable", message: expect.stringContaining("could not be backed up") });
    act(() => ws().updateDraft(ws().activeFile!.id, "x".repeat(600 * 1024)));
    act(() => { expect(ws().saveFile(ws().activeFile!.id).ok).toBe(false); });
    expect(localStorage.getItem(STORAGE_KEY)).toBe(raw);
  });

  it("does not overwrite storage after an initial workspace read fails", () => {
    const raw = '{"version":1,"projects":[]}';
    localStorage.setItem(STORAGE_KEY, raw);
    const get = Storage.prototype.getItem;
    const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key) {
      if (key === STORAGE_KEY) throw new DOMException("blocked", "SecurityError");
      return get.call(this, key);
    });
    const ws = mount();
    spy.mockRestore();
    expect(ws().hydrated).toBe(true);
    expect(ws().storage.state).toBe("unavailable");
    act(() => { expect(ws().createFile("memory.apif")).toEqual({ ok: true }); });
    expect(localStorage.getItem(STORAGE_KEY)).toBe(raw);
  });

  it("does not seed samples if a second first-visit storage read fails", () => {
    const get = Storage.prototype.getItem;
    let reads = 0;
    const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (this: Storage, key) {
      if (key === STORAGE_KEY && ++reads === 2) throw new DOMException("blocked", "SecurityError");
      return get.call(this, key);
    });
    const ws = mount();
    spy.mockRestore();
    expect(ws().storage.state).toBe("unavailable");
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    act(() => { expect(ws().createFile("memory.apif")).toEqual({ ok: true }); });
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("works in memory when storage is unavailable", () => {
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const ws = mount();
    expect(ws().storage.state).toBe("unavailable");
    let r: unknown;
    act(() => {
      r = ws().createFile("memory.apif");
    });
    expect(r).toEqual({ ok: true });
    expect(ws().activeFile!.name).toBe("memory.apif");
  });
});

describe("malformed saved identities", () => {
  it("does not load a second project whose file ID would select the first project's source", () => {
    const data = createDefaultWorkspace();
    const first = data.projects[0];
    first.files[0].content = "first project source";
    data.projects.push({ ...first, id: "second-project", name: "Second", files: [{ ...first.files[0], name: "second.apif", content: "second project source" }] });
    data.activeProjectId = "second-project";
    data.activeFileId = first.files[0].id;
    const raw = JSON.stringify(data);
    localStorage.setItem(STORAGE_KEY, raw);
    const ws = mount();
    expect(ws().storage.state).toBe("error");
    expect(ws().activeProject?.name).toBe("Samples");
    expect(localStorage.getItem(STORAGE_KEY)).toBe(raw);
  });

  it("keeps the malformed identity snapshot when the recovery backup cannot be written", () => {
    const data = createDefaultWorkspace();
    data.projects[0].files[0].id = "toString";
    const raw = JSON.stringify(data);
    localStorage.setItem(STORAGE_KEY, raw);
    const set = Storage.prototype.setItem;
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key.startsWith(STORAGE_KEY + ".unreadable-")) throw new DOMException("full", "QuotaExceededError");
      set.call(this, key, value);
    });
    const ws = mount();
    spy.mockRestore();
    expect(ws().storage.state).toBe("unavailable");
    act(() => { expect(ws().createFile("temporary.apif").ok).toBe(true); });
    expect(localStorage.getItem(STORAGE_KEY)).toBe(raw);
  });

  it("does not overwrite malformed JSON received from another tab", () => {
    const ws = mount();
    const raw = "{";
    localStorage.setItem(STORAGE_KEY, raw);
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY, newValue: raw })));
    expect(ws().storage.state).toBe("unavailable");
    act(() => { expect(ws().createFile("memory.apif").ok).toBe(true); });
    expect(localStorage.getItem(STORAGE_KEY)).toBe(raw);
  });

  it("keeps a local draft and locks persistence after another tab stores duplicate IDs", () => {
    const ws = mount();
    const file = ws().activeFile!;
    act(() => ws().updateDraft(file.id, "local draft"));
    const other = structuredClone(ws().data);
    other.projects[0].files.push({ ...file, name: "duplicate.apif" });
    const raw = JSON.stringify(other);
    localStorage.setItem(STORAGE_KEY, raw);
    act(() => window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY, newValue: raw })));
    expect(ws().storage).toMatchObject({ state: "unavailable", message: expect.stringContaining("another tab") });
    expect(ws().activeProject?.files.map(f => f.name)).not.toContain("duplicate.apif");
    expect(ws().getSource(file.id)).toBe("local draft");
    act(() => { expect(ws().saveFile(file.id).ok).toBe(true); });
    expect(localStorage.getItem(STORAGE_KEY)).toBe(raw);
  });
});
