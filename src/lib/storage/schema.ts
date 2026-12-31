import { z } from "zod";

/** Limits applied to stored and imported data. */
export const LIMITS = {
  nameLength: 64,
  /** Maximum contract length in characters (UTF-16 code units). */
  fileChars: 512 * 1024,
  filesPerProject: 200,
  projects: 100,
  importBytes: 4 * 1024 * 1024,
} as const;

const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._()-]*$/;

export const nameSchema = z
  .string()
  .trim()
  .min(1, "Name is required")
  .max(LIMITS.nameLength, `Name must be at most ${LIMITS.nameLength} characters`)
  .regex(NAME, "Use letters, digits, spaces, '.', '_', '-', '(' and ')' (must start with a letter or digit)");

export const contentSchema = z.string().max(LIMITS.fileChars, `content is longer than ${(512 * 1024).toLocaleString("en-US")} characters`);

// File IDs are used as keys in plain records of drafts and compilations.
const identitySchema = z.string().min(1).max(64)
  .refine(id => !Object.hasOwn(Object.prototype, id), "ID conflicts with a reserved object key");

export const contractFileSchema = z.object({
  id: identitySchema,
  name: nameSchema,
  content: contentSchema,
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const projectSchema = z.object({
  id: identitySchema,
  name: nameSchema,
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  files: z.array(contractFileSchema).max(LIMITS.filesPerProject, `a project can contain at most ${LIMITS.filesPerProject} files`),
});

export const workspaceSchema = z.object({
  version: z.literal(1),
  projects: z.array(projectSchema).max(LIMITS.projects, `the workspace can contain at most ${LIMITS.projects} projects`),
  activeProjectId: z.string().nullable(),
  activeFileId: z.string().nullable(),
}).superRefine((data, ctx) => {
  const projectIds = new Set<string>();
  // findFile and the draft/compilation caches address files globally.
  const fileIds = new Set<string>();
  for (const [pIndex, project] of data.projects.entries()) {
    if (projectIds.has(project.id)) {
      ctx.addIssue({ code: "custom", path: ["projects", pIndex, "id"], message: "Duplicate project ID" });
    }
    projectIds.add(project.id);
    for (const [fIndex, file] of project.files.entries()) {
      if (fileIds.has(file.id)) {
        ctx.addIssue({ code: "custom", path: ["projects", pIndex, "files", fIndex, "id"], message: "Duplicate file ID" });
      }
      fileIds.add(file.id);
    }
  }
});

/** Format of an exported project file. Only names and contents travel; ids are regenerated on import. */
export const projectExportSchema = z.object({
  format: z.literal("apiforge-project"),
  version: z.literal(1),
  exportedAt: z.string().optional(),
  project: z.object({
    name: nameSchema,
    files: z
      .array(z.object({ name: nameSchema, content: contentSchema }).strict())
      .max(LIMITS.filesPerProject),
  }),
});

export type ContractFile = z.infer<typeof contractFileSchema>;
export type Project = z.infer<typeof projectSchema>;
export type WorkspaceData = z.infer<typeof workspaceSchema>;
export type ProjectExport = z.infer<typeof projectExportSchema>;
