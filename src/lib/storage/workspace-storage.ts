import { SAMPLES } from "@/config/samples";
import { LIMITS, nameSchema, projectExportSchema, workspaceSchema, type Project, type ProjectExport, type WorkspaceData } from "./schema";

export const STORAGE_KEY = "apiforge.workspace.v1";

export type StorageStatus =
  | { state: "ready" }
  | { state: "unavailable"; message: string }
  | { state: "error"; message: string };

/** Outcome of a save: a storage status, or "invalid" when the data breaks a limit and was not written. */
export type SaveResult = StorageStatus | { state: "invalid"; message: string };
export type MemoryOnlyStatus = Extract<StorageStatus, { state: "unavailable" }>;

export function newId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** First-visit workspace: one project containing every bundled sample. */
export function createDefaultWorkspace(now = Date.now()): WorkspaceData {
  const files = SAMPLES.map((s) => ({ id: newId(), name: s.fileName, content: s.source, createdAt: now, updatedAt: now }));
  const project: Project = { id: newId(), name: "Samples", createdAt: now, updatedAt: now, files };
  return { version: 1, projects: [project], activeProjectId: project.id, activeFileId: files[0].id };
}

function getStorage(): Storage | null {
  try {
    if (typeof window === "undefined") return null;
    const storage = window.localStorage;
    const probe = "apiforge.probe";
    storage.setItem(probe, "1");
    storage.removeItem(probe);
    return storage;
  } catch {
    return null;
  }
}

export interface LoadResult {
  data: WorkspaceData;
  status: StorageStatus;
  /** True only after confirming that no stored workspace exists. */
  firstVisit?: boolean;
  /** Set when stored data existed but was unreadable; the raw value is preserved under this key. */
  recoveredBackupKey?: string;
}

/** Loads and validates the persisted workspace. Never throws. */
export function loadWorkspace(): LoadResult {
  const storage = getStorage();
  if (!storage) {
    return {
      data: createDefaultWorkspace(),
      status: { state: "unavailable", message: "Browser storage is unavailable (private mode or blocked site data). Changes are kept in memory for this session. Export before reloading to retry storage." },
    };
  }
  let raw: string | null;
  try {
    raw = storage.getItem(STORAGE_KEY);
  } catch {
    return {
      data: createDefaultWorkspace(),
      status: { state: "unavailable", message: "Saved workspace could not be read. Changes are kept in memory only; export before reloading to retry storage." },
    };
  }
  if (raw === null) return { data: createDefaultWorkspace(), status: { state: "ready" }, firstVisit: true };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = undefined;
  }
  const result = workspaceSchema.safeParse(parsed);
  if (!result.success) {
    const backupKey = `${STORAGE_KEY}.unreadable-${Date.now()}`;
    try {
      storage.setItem(backupKey, raw);
    } catch {
      return {
        data: createDefaultWorkspace(),
        status: { state: "unavailable", message: "Saved workspace was unreadable and could not be backed up. The original is untouched. Changes are kept in memory only; export before reloading to retry storage." },
      };
    }
    return {
      data: createDefaultWorkspace(),
      status: { state: "error", message: `Saved workspace data was unreadable and has been set aside (${backupKey}). A fresh workspace was created.` },
      recoveredBackupKey: backupKey,
    };
  }
  return { data: normalise(result.data), status: { state: "ready" } };
}

/** Repairs dangling active ids. */
export function normalise(data: WorkspaceData): WorkspaceData {
  const project = data.projects.find((p) => p.id === data.activeProjectId) ?? data.projects[0] ?? null;
  const file = project?.files.find((f) => f.id === data.activeFileId) ?? project?.files[0] ?? null;
  return { ...data, activeProjectId: project?.id ?? null, activeFileId: file?.id ?? null };
}

/** Turns a schema issue into a message that names the offending project or file. */
function describeIssue(data: WorkspaceData, issue: { path: PropertyKey[]; message: string }): string {
  const [, pIndex, key, fIndex] = issue.path;
  const project = typeof pIndex === "number" ? data.projects[pIndex] : undefined;
  const file = key === "files" && typeof fIndex === "number" ? project?.files[fIndex] : undefined;
  if (file) return `File "${file.name}": ${issue.message}`;
  if (project) return `Project "${project.name}": ${issue.message}`;
  return issue.message;
}

/**
 * Validates and persists the workspace. Data that violates a limit is never
 * written, so a later load cannot reject (and set aside) the whole workspace.
 */
export function saveWorkspace(data: WorkspaceData, memoryOnly?: MemoryOnlyStatus): SaveResult {
  const valid = workspaceSchema.safeParse(data);
  if (!valid.success) return { state: "invalid", message: describeIssue(data, valid.error.issues[0]) };
  if (memoryOnly) return memoryOnly;
  const storage = getStorage();
  if (!storage) return { state: "unavailable", message: "Browser storage is unavailable. Changes are kept in memory only." };
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify(data));
    return { state: "ready" };
  } catch (e) {
    const quota = e instanceof DOMException && (e.name === "QuotaExceededError" || e.code === 22);
    return {
      state: "error",
      message: quota ? "Browser storage is full. Export your projects and delete unused files." : `Could not save: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

// ---------------------------------------------------------------- import / export

export function exportProject(project: Project): string {
  const payload: ProjectExport = {
    format: "apiforge-project",
    version: 1,
    exportedAt: new Date().toISOString(),
    project: { name: project.name, files: project.files.map((f) => ({ name: f.name, content: f.content })) },
  };
  return JSON.stringify(payload, null, 2) + "\n";
}

export type ImportResult = { ok: true; project: Project } | { ok: false; error: string };

/** Validates untrusted project JSON. Only names and string contents are accepted; ids are regenerated. */
export function importProject(text: string, existingNames: readonly string[]): ImportResult {
  if (text.length > LIMITS.importBytes) return { ok: false, error: "File is larger than 4 MB." };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return { ok: false, error: `Not valid JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
  const result = projectExportSchema.safeParse(parsed);
  if (!result.success) {
    const issue = result.error.issues[0];
    const where = issue.path.length ? ` at ${issue.path.join(".")}` : "";
    return { ok: false, error: `Not an APIForge project file${where}: ${issue.message}` };
  }
  const { project } = result.data;
  const names = new Set<string>();
  for (const f of project.files) {
    if (names.has(f.name)) return { ok: false, error: `Duplicate file name "${f.name}" in project.` };
    names.add(f.name);
  }
  const now = Date.now();
  return {
    ok: true,
    project: {
      id: newId(),
      name: uniqueName(project.name, existingNames),
      createdAt: now,
      updatedAt: now,
      files: project.files.map((f) => ({ id: newId(), name: f.name, content: f.content, createdAt: now, updatedAt: now })),
    },
  };
}

/** Returns `name`, or `name (2)`, `name (3)`... avoiding existing names. */
export function uniqueName(name: string, existing: readonly string[]): string {
  const taken = new Set(existing);
  if (!taken.has(name)) return name;
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  for (let i = 2; ; i++) {
    const suffix = ` (${i})`;
    // Reserve the complete suffix and at least one stem character first.
    // Truncating the finished name can remove the suffix and repeat forever.
    const extension = ext.slice(0, LIMITS.nameLength - suffix.length - 1).trimEnd();
    const prefix = stem.slice(0, LIMITS.nameLength - suffix.length - extension.length).trimEnd();
    const candidate = `${prefix}${suffix}${extension}`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Validates a user-entered name; file names get an .apif extension when none is given. */
export function validateName(input: string, kind: "file" | "project", existing: readonly string[]): { ok: true; name: string } | { ok: false; error: string } {
  let name = input.trim();
  if (kind === "file" && name && !/\.[A-Za-z0-9]+$/.test(name)) name += ".apif";
  const parsed = nameSchema.safeParse(name);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0].message };
  if (existing.includes(parsed.data)) return { ok: false, error: `A ${kind} named "${parsed.data}" already exists.` };
  return { ok: true, name: parsed.data };
}
