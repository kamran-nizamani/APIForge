"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { compile, countBySeverity, type CompilationResult, type SourceLocation } from "@/compiler";
import { NEW_CONTRACT_TEMPLATE, SAMPLES } from "@/config/samples";
import { workspaceSchema, type ContractFile, type Project, type WorkspaceData } from "@/lib/storage/schema";
import {
  createDefaultWorkspace,
  exportProject,
  importProject,
  loadWorkspace,
  newId,
  normalise,
  saveWorkspace,
  STORAGE_KEY,
  uniqueName,
  validateName,
  type StorageStatus,
  type MemoryOnlyStatus,
} from "@/lib/storage/workspace-storage";

export interface HistoryEntry {
  id: string;
  fileId: string;
  fileName: string;
  at: number;
  success: boolean;
  errors: number;
  warnings: number;
  totalMs: number;
  sourceHash: string;
}

export interface Notice {
  id: string;
  kind: "success" | "error" | "info";
  message: string;
}

/** Imperative bridge to the mounted Monaco editor. */
export interface EditorBridge {
  fileId: string;
  getValue(): string;
  reveal(location: SourceLocation): void;
}

type Result = { ok: true } | { ok: false; error: string };

interface WorkspaceContextValue {
  hydrated: boolean;
  data: WorkspaceData;
  storage: StorageStatus;
  activeProject: Project | null;
  activeFile: ContractFile | null;
  getSource(fileId: string): string;
  isDirty(fileId: string): boolean;
  anyDirty: boolean;
  lastSavedAt: Record<string, number>;
  compilations: Record<string, CompilationResult>;
  /** Latest compilation of the active file, if any. */
  activeCompilation: CompilationResult | null;
  /** True when the active file's source differs from what produced activeCompilation. */
  activeStale: boolean;
  compiling: boolean;
  history: HistoryEntry[];
  notices: Notice[];

  selectProject(id: string): void;
  selectFile(id: string): void;
  createProject(name: string): Result;
  renameProject(id: string, name: string): Result;
  deleteProject(id: string): Result;
  createFile(name: string, content?: string): Result;
  renameFile(id: string, name: string): Result;
  duplicateFile(id: string): Result;
  deleteFile(id: string): Result;
  addSample(sampleId: string): Result;
  updateDraft(fileId: string, content: string): void;
  saveFile(fileId: string): Result;
  compileActive(): Promise<CompilationResult | null>;
  importProjectText(text: string): Result;
  exportActiveProject(): { fileName: string; content: string } | null;
  registerEditor(bridge: EditorBridge | null): void;
  revealLocation(location: SourceLocation): void;
  notify(kind: Notice["kind"], message: string): void;
  dismissNotice(id: string): void;
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null);

export function useWorkspace(): WorkspaceContextValue {
  const ctx = useContext(WorkspaceContext);
  if (!ctx) throw new Error("useWorkspace must be used inside WorkspaceProvider");
  return ctx;
}

const EMPTY: WorkspaceData = { version: 1, projects: [], activeProjectId: null, activeFileId: null };

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [hydrated, setHydrated] = useState(false);
  const [data, setData] = useState<WorkspaceData>(EMPTY);
  const [storage, setStorage] = useState<StorageStatus>({ state: "ready" });
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [lastSavedAt, setLastSavedAt] = useState<Record<string, number>>({});
  const [compilations, setCompilations] = useState<Record<string, CompilationResult>>({});
  const [compiling, setCompiling] = useState(false);
  const [history, setHistory] = useState<HistoryEntry[]>([]);
  const [notices, setNotices] = useState<Notice[]>([]);

  const dataRef = useRef(data);
  const draftsRef = useRef(drafts);
  // Each dirty draft is bound to the saved content from which editing began.
  const draftBasesRef = useRef(new Map<string, string>());
  const editorRef = useRef<EditorBridge | null>(null);
  // Do not persist the sample fallback over data we could not safely load.
  const memoryOnlyRef = useRef<MemoryOnlyStatus | undefined>(undefined);

  // ---------------------------------------------------------------- notices
  const dismissNotice = useCallback((id: string) => setNotices((n) => n.filter((x) => x.id !== id)), []);
  const notify = useCallback(
    (kind: Notice["kind"], message: string) => {
      const id = newId();
      setNotices((n) => [...n.slice(-3), { id, kind, message }]);
      if (kind !== "error") setTimeout(() => dismissNotice(id), 4000);
    },
    [dismissNotice],
  );

  const setDraftsBoth = useCallback((updater: (d: Record<string, string>) => Record<string, string>) => {
    draftsRef.current = updater(draftsRef.current);
    setDrafts(draftsRef.current);
  }, []);

  const clearDraft = useCallback((id: string) => {
    draftBasesRef.current.delete(id);
    setDraftsBoth((d) => {
      if (d[id] === undefined) return d;
      const next = { ...d };
      delete next[id];
      return next;
    });
  }, [setDraftsBoth]);

  // ---------------------------------------------------------------- hydration
  useEffect(() => {
    const loaded = loadWorkspace();
    dataRef.current = loaded.data;
    // Hydrating from browser storage must happen after mount (storage is unavailable during SSR).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setData(loaded.data);
    memoryOnlyRef.current = loaded.status.state === "unavailable" ? loaded.status : undefined;
    setStorage(loaded.status);
    setHydrated(true);
    if (loaded.firstVisit) {
      // Recheck before seeding. A failed read or a newly appeared workspace
      // means we cannot safely replace the storage with samples.
      let absent = false;
      try {
        absent = localStorage.getItem(STORAGE_KEY) === null;
      } catch {
        // Keep the fallback in memory, not on disk.
      }
      if (!absent) {
        const status: MemoryOnlyStatus = { state: "unavailable", message: "Saved workspace could not be confirmed empty. Changes are kept in memory only; export before reloading to retry storage." };
        memoryOnlyRef.current = status;
        setStorage(status);
      } else {
        const saved = saveWorkspace(loaded.data);
        if (saved.state !== "invalid") setStorage(saved);
      }
    }
  }, []);

  // Another tab changed the saved workspace: adopt its data so our next write does not
  // overwrite it. Local selection and unsaved drafts (kept separately) are preserved.
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (memoryOnlyRef.current || e.key !== STORAGE_KEY || e.newValue === null) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(e.newValue);
      } catch {
        parsed = undefined;
      }
      const result = workspaceSchema.safeParse(parsed);
      if (!result.success) {
        // Ignoring an invalid snapshot while continuing to persist would
        // overwrite those bytes on the next local save or selection change.
        const status: MemoryOnlyStatus = { state: "unavailable", message: "Saved workspace from another tab is invalid. Changes are kept in memory only; export before reloading to retry storage." };
        memoryOnlyRef.current = status;
        setStorage(status);
        return;
      }
      const current = dataRef.current;
      const next = normalise({ ...result.data, activeProjectId: current.activeProjectId, activeFileId: current.activeFileId });
      // If the other tab saved exactly our draft, it is now clean. Otherwise
      // retain the local draft and its original base for the save guard.
      for (const f of next.projects.flatMap((p) => p.files)) {
        if (draftsRef.current[f.id] === f.content) clearDraft(f.id);
      }
      dataRef.current = next;
      setData(next);
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [clearDraft]);

  /**
   * Validates and persists a new workspace snapshot, then applies it.
   * - Data that breaks a limit is rejected and not applied.
   * - A storage failure (e.g. quota) rejects the change unless `persist` is
   *   "best-effort" (used for selection changes, which must work even when storage is full).
   * - When storage is unavailable altogether the change is applied in memory only.
   */
  const commit = useCallback((next: WorkspaceData, persist: "required" | "best-effort" = "required"): { ok: true } | { ok: false; error: string } => {
    const normalised = normalise(next);
    const status = saveWorkspace(normalised, memoryOnlyRef.current);
    if (status.state === "invalid") return { ok: false, error: status.message };
    setStorage(status);
    if (status.state === "error" && persist === "required") return { ok: false, error: status.message };
    dataRef.current = normalised;
    setData(normalised);
    return { ok: true };
  }, []);


  // Warn before leaving with unsaved edits.
  const anyDirty = useMemo(() => {
    for (const p of data.projects) for (const f of p.files) if (drafts[f.id] !== undefined && drafts[f.id] !== f.content) return true;
    return false;
  }, [data, drafts]);
  useEffect(() => {
    if (!anyDirty) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [anyDirty]);

  // ---------------------------------------------------------------- lookups
  const findFile = (id: string, d = dataRef.current) => {
    for (const p of d.projects) {
      const f = p.files.find((x) => x.id === id);
      if (f) return { project: p, file: f };
    }
    return null;
  };

  const getSource = useCallback((fileId: string) => {
    const draft = draftsRef.current[fileId];
    if (draft !== undefined) return draft;
    return findFile(fileId)?.file.content ?? "";
  }, []);

  const isDirty = useCallback(
    (fileId: string) => {
      const found = findFile(fileId, data);
      return !!found && drafts[fileId] !== undefined && drafts[fileId] !== found.file.content;
    },
    [data, drafts],
  );

  const activeProject = data.projects.find((p) => p.id === data.activeProjectId) ?? null;
  const activeFile = activeProject?.files.find((f) => f.id === data.activeFileId) ?? null;
  const activeCompilation = activeFile ? (compilations[activeFile.id] ?? null) : null;
  const activeSource = activeFile ? (drafts[activeFile.id] ?? activeFile.content) : "";
  const activeStale = !!activeCompilation && activeCompilation.source !== activeSource;

  // ---------------------------------------------------------------- projects
  const projectNames = () => dataRef.current.projects.map((p) => p.name);

  const selectProject = useCallback((id: string) => {
    const d = dataRef.current;
    const p = d.projects.find((x) => x.id === id);
    if (!p) return;
    commit({ ...d, activeProjectId: id, activeFileId: p.files[0]?.id ?? null }, "best-effort");
  }, [commit]);

  const selectFile = useCallback((id: string) => {
    const found = findFile(id);
    if (!found) return;
    commit({ ...dataRef.current, activeProjectId: found.project.id, activeFileId: id }, "best-effort");
  }, [commit]);

  const createProject = useCallback((name: string): Result => {
    const v = validateName(name, "project", projectNames());
    if (!v.ok) return v;
    const now = Date.now();
    const file: ContractFile = { id: newId(), name: "contract.apif", content: NEW_CONTRACT_TEMPLATE, createdAt: now, updatedAt: now };
    const project: Project = { id: newId(), name: v.name, createdAt: now, updatedAt: now, files: [file] };
    const d = dataRef.current;
    return commit({ ...d, projects: [...d.projects, project], activeProjectId: project.id, activeFileId: file.id });
  }, [commit]);

  const renameProject = useCallback((id: string, name: string): Result => {
    const d = dataRef.current;
    const v = validateName(name, "project", d.projects.filter((p) => p.id !== id).map((p) => p.name));
    if (!v.ok) return v;
    return commit({ ...d, projects: d.projects.map((p) => (p.id === id ? { ...p, name: v.name, updatedAt: Date.now() } : p)) });
  }, [commit]);

  const forgetFiles = useCallback((ids: string[]) => {
    for (const id of ids) draftBasesRef.current.delete(id);
    setDraftsBoth((dr) => {
      const next = { ...dr };
      for (const id of ids) delete next[id];
      return next;
    });
    setCompilations((c) => {
      const next = { ...c };
      for (const id of ids) delete next[id];
      return next;
    });
  }, [setDraftsBoth]);

  const deleteProject = useCallback((id: string): Result => {
    const d = dataRef.current;
    const p = d.projects.find((x) => x.id === id);
    if (!p) return { ok: false, error: "Project not found" };
    const projects = d.projects.filter((x) => x.id !== id);
    const r = commit({ ...d, projects, activeProjectId: d.activeProjectId === id ? (projects[0]?.id ?? null) : d.activeProjectId, activeFileId: d.activeProjectId === id ? null : d.activeFileId });
    if (r.ok) forgetFiles(p.files.map((f) => f.id));
    return r;
  }, [commit, forgetFiles]);

  // ---------------------------------------------------------------- files
  const addFileToActive = useCallback((name: string, content: string): Result => {
    const d = dataRef.current;
    let project = d.projects.find((p) => p.id === d.activeProjectId);
    let projects = d.projects;
    const now = Date.now();
    if (!project) {
      project = { id: newId(), name: uniqueName("Untitled project", projectNames()), createdAt: now, updatedAt: now, files: [] };
      projects = [...projects, project];
    }
    if (project.files.length >= 200) return { ok: false, error: "A project can contain at most 200 files." };
    const file: ContractFile = { id: newId(), name, content, createdAt: now, updatedAt: now };
    const target = project;
    return commit({
      ...d,
      projects: projects.map((p) => (p.id === target.id ? { ...p, files: [...p.files, file], updatedAt: now } : p)),
      activeProjectId: target.id,
      activeFileId: file.id,
    });
  }, [commit]);

  const activeFileNames = () => {
    const d = dataRef.current;
    return d.projects.find((p) => p.id === d.activeProjectId)?.files.map((f) => f.name) ?? [];
  };

  const createFile = useCallback((name: string, content = NEW_CONTRACT_TEMPLATE): Result => {
    const v = validateName(name, "file", activeFileNames());
    if (!v.ok) return v;
    return addFileToActive(v.name, content);
  }, [addFileToActive]);

  const addSample = useCallback((sampleId: string): Result => {
    const sample = SAMPLES.find((s) => s.id === sampleId);
    if (!sample) return { ok: false, error: "Unknown sample" };
    return addFileToActive(uniqueName(sample.fileName, activeFileNames()), sample.source);
  }, [addFileToActive]);

  const renameFile = useCallback((id: string, name: string): Result => {
    const found = findFile(id);
    if (!found) return { ok: false, error: "File not found" };
    const v = validateName(name, "file", found.project.files.filter((f) => f.id !== id).map((f) => f.name));
    if (!v.ok) return v;
    const d = dataRef.current;
    return commit({
      ...d,
      projects: d.projects.map((p) => (p.id === found.project.id ? { ...p, files: p.files.map((f) => (f.id === id ? { ...f, name: v.name, updatedAt: Date.now() } : f)) } : p)),
    });
  }, [commit]);

  const duplicateFile = useCallback((id: string): Result => {
    const found = findFile(id);
    if (!found) return { ok: false, error: "File not found" };
    const name = uniqueName(found.file.name, found.project.files.map((f) => f.name));
    // Duplicates the current editor contents, including unsaved edits.
    return addFileToActive(name, getSource(id));
  }, [addFileToActive, getSource]);

  const deleteFile = useCallback((id: string): Result => {
    const found = findFile(id);
    if (!found) return { ok: false, error: "File not found" };
    const d = dataRef.current;
    const remaining = found.project.files.filter((f) => f.id !== id);
    const index = found.project.files.findIndex((f) => f.id === id);
    const r = commit({
      ...d,
      projects: d.projects.map((p) => (p.id === found.project.id ? { ...p, files: remaining, updatedAt: Date.now() } : p)),
      activeFileId: d.activeFileId === id ? (remaining[Math.min(index, remaining.length - 1)]?.id ?? null) : d.activeFileId,
    });
    if (r.ok) forgetFiles([id]);
    return r;
  }, [commit, forgetFiles]);

  const updateDraft = useCallback((fileId: string, content: string) => {
    const found = findFile(fileId);
    if (!found) return;
    if (content === found.file.content) {
      clearDraft(fileId);
      return;
    }
    if (!draftBasesRef.current.has(fileId)) draftBasesRef.current.set(fileId, found.file.content);
    setDraftsBoth((d) => ({ ...d, [fileId]: content }));
  }, [clearDraft, setDraftsBoth]);

  const saveFile = useCallback((fileId: string): Result => {
    const found = findFile(fileId);
    if (!found) return { ok: false, error: "File not found" };
    const content = editorRef.current?.fileId === fileId ? editorRef.current.getValue() : getSource(fileId);
    if (content !== found.file.content && draftBasesRef.current.get(fileId) !== found.file.content) {
      return { ok: false, error: "This file changed in another tab. Your local draft is kept; duplicate the file to save a separate copy." };
    }
    const d = dataRef.current;
    const now = Date.now();
    const r = commit({
      ...d,
      projects: d.projects.map((p) =>
        p.id === found.project.id ? { ...p, updatedAt: now, files: p.files.map((f) => (f.id === fileId ? { ...f, content, updatedAt: now } : f)) } : p,
      ),
    });
    if (!r.ok) return r;
    clearDraft(fileId);
    setLastSavedAt((s) => ({ ...s, [fileId]: now }));
    return { ok: true };
  }, [clearDraft, commit, getSource]);

  // ---------------------------------------------------------------- compile
  const compileActive = useCallback(async (): Promise<CompilationResult | null> => {
    const d = dataRef.current;
    const fileId = d.activeFileId;
    if (!fileId) return null;
    const found = findFile(fileId);
    if (!found) return null;
    // Read straight from the editor when it is showing this file: the newest text wins.
    const source = editorRef.current?.fileId === fileId ? editorRef.current.getValue() : getSource(fileId);
    setCompiling(true);
    // Yield one frame so the "Compiling" state is painted before the synchronous compiler runs.
    await new Promise((r) => setTimeout(r, 0));
    let result: CompilationResult;
    try {
      result = compile(source);
    } finally {
      setCompiling(false);
    }
    setCompilations((c) => ({ ...c, [fileId]: result }));
    const counts = countBySeverity(result.diagnostics);
    setHistory((h) => [
      { id: newId(), fileId, fileName: found.file.name, at: result.compiledAt, success: result.success, errors: counts.errors, warnings: counts.warnings, totalMs: result.totalMs, sourceHash: result.sourceHash },
      ...h,
    ].slice(0, 50));
    return result;
  }, [getSource]);

  // ---------------------------------------------------------------- import / export
  const importProjectText = useCallback((text: string): Result => {
    const r = importProject(text, projectNames());
    if (!r.ok) return r;
    const d = dataRef.current;
    return commit({ ...d, projects: [...d.projects, r.project], activeProjectId: r.project.id, activeFileId: r.project.files[0]?.id ?? null });
  }, [commit]);

  const exportActiveProject = useCallback(() => {
    const d = dataRef.current;
    const p = d.projects.find((x) => x.id === d.activeProjectId);
    if (!p) return null;
    // Export what is saved; unsaved drafts are intentionally excluded.
    const slug = p.name.replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "").toLowerCase() || "project";
    return { fileName: `${slug}.apiforge.json`, content: exportProject(p) };
  }, []);

  // ---------------------------------------------------------------- editor bridge
  const registerEditor = useCallback((bridge: EditorBridge | null) => {
    editorRef.current = bridge;
  }, []);
  const revealLocation = useCallback((location: SourceLocation) => {
    editorRef.current?.reveal(location);
  }, []);

  const value: WorkspaceContextValue = {
    hydrated,
    data,
    storage,
    activeProject,
    activeFile,
    getSource,
    isDirty,
    anyDirty,
    lastSavedAt,
    compilations,
    activeCompilation,
    activeStale,
    compiling,
    history,
    notices,
    selectProject,
    selectFile,
    createProject,
    renameProject,
    deleteProject,
    createFile,
    renameFile,
    duplicateFile,
    deleteFile,
    addSample,
    updateDraft,
    saveFile,
    compileActive,
    importProjectText,
    exportActiveProject,
    registerEditor,
    revealLocation,
    notify,
    dismissNotice,
  };

  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>;
}

/** Exposed for tests. */
export { createDefaultWorkspace };
