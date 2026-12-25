import { Result, TaggedError } from "better-result";

import type { SkillBuildDefaults } from "@stll/api-contract/skill-build";

import type { DroppedFileTree } from "@/hooks/external-file-drop.logic";
import { pickSkillPackFile } from "@/routes/knowledge/-components/import-skill-dialog.logic";
import { SKILL_ENTRY_FILE } from "@/routes/knowledge/-member/skill-build/skill-build.logic";

/** The files an author brings, and what the page says about them. */
export type OwnFiles = {
  /** What was dropped or picked: a folder, a pack or one file. */
  name: string;
  type: "file" | "folder";
  fileCount: number;
  folderCount: number;
  hasEntryFile: boolean;
  /** The pack to upload; a folder is packed as it is. */
  pack: File;
};

export class OwnFilesError extends TaggedError("OwnFilesError")<{
  message: string;
  reason: "not_a_skill" | "unreadable";
}> {}

/** Files an operating system leaves in a folder; they are no part of a skill. */
const isSystemFile = (path: string) =>
  path
    .split("/")
    .some(
      (segment) =>
        segment === "__MACOSX" ||
        segment === ".DS_Store" ||
        segment === "Thumbs.db",
    );

const folderOf = (path: string) => path.split("/").slice(0, -1).join("/");

const describePaths = (paths: readonly string[]) => {
  const files = paths.filter(
    (path) => !path.endsWith("/") && !isSystemFile(path),
  );
  const root = files
    .filter((path) => path.split("/").at(-1) === SKILL_ENTRY_FILE)
    .map(folderOf)
    .toSorted((a, b) => a.length - b.length)
    .at(0);
  const folders = new Set(files.map(folderOf));
  // The folder the skill itself is in is not one of its folders.
  folders.delete(root ?? "");
  folders.delete("");
  return {
    fileCount: files.length,
    folderCount: folders.size,
    hasEntryFile: root !== undefined,
  };
};

const unreadable = () =>
  new OwnFilesError({
    message: "The files could not be opened",
    reason: "unreadable",
  });

/** Reads what a drop or a pick brought, and checks that it opens. */
export const readOwnFiles = async (
  tree: DroppedFileTree,
): Promise<Result<OwnFiles, OwnFilesError>> => {
  const entries = tree.files
    .map(({ file, pathSegments }) => ({ file, path: pathSegments.join("/") }))
    .filter(({ path }) => !isSystemFile(path));
  const single = entries.length === 1 ? entries.at(0) : undefined;
  if (single !== undefined && !single.path.includes("/")) {
    return await readOwnFile(single.file);
  }
  const folder = entries.at(0)?.path.split("/").at(0);
  const isOneFolder =
    folder !== undefined &&
    entries.every(({ path }) => path.startsWith(`${folder}/`));
  if (!isOneFolder) {
    return Result.err(
      new OwnFilesError({
        message: "Not one folder or skill pack",
        reason: "not_a_skill",
      }),
    );
  }
  const packed = await Result.tryPromise({
    try: async () => {
      const { ZipArchive } = await import("@stll/docx-core/zip");
      const zip = new ZipArchive();
      // In one order, so the same folder brought again is the same pack.
      const ordered = entries.toSorted((a, b) => (a.path < b.path ? -1 : 1));
      for (const { file, path } of ordered) {
        zip.set(path, await file.arrayBuffer());
      }
      return await zip.generate();
    },
    catch: unreadable,
  });
  return packed.map((bytes) => ({
    name: folder,
    type: "folder",
    ...describePaths(entries.map(({ path }) => path)),
    pack: new File([bytes], `${folder}.zip`, { type: "application/zip" }),
  }));
};

const readOwnFile = async (
  file: File,
): Promise<Result<OwnFiles, OwnFilesError>> => {
  if (pickSkillPackFile([file]) === null) {
    return Result.err(
      new OwnFilesError({
        message: "Not a skill pack or a SKILL.md",
        reason: "not_a_skill",
      }),
    );
  }
  if (file.name.toLowerCase().endsWith(".md")) {
    // The server reads a lone markdown file as the skill's entry file.
    return Result.ok({
      name: file.name,
      type: "file",
      fileCount: 1,
      folderCount: 0,
      hasEntryFile: true,
      pack: file,
    });
  }
  const paths = await Result.tryPromise({
    try: async () => {
      const { ZipArchive } = await import("@stll/docx-core/zip");
      return (await ZipArchive.read(await file.arrayBuffer())).paths();
    },
    catch: unreadable,
  });
  return paths.map((names) => ({
    name: file.name,
    type: "file",
    ...describePaths(names),
    pack: file,
  }));
};

/** What stella does with finished files only when asked. */
export type OwnFilesCheck = "citations" | "research";

export type CreatedOwnSkill = { id: string; name: string };

type StoredFiles = {
  skill: CreatedOwnSkill;
  /** Files of the pack that a skill cannot hold. */
  skippedFiles: readonly { path: string }[];
};

/**
 * What the author chose for their files. The page holds it, so letting stella
 * build and coming back loses none of it. A field nobody touched is undefined.
 */
export type OwnFilesForm = {
  checks: readonly OwnFilesCheck[];
  country: string | null | undefined;
  files: OwnFiles | null;
  language: string | null | undefined;
  /**
   * The stored skill, kept when only its record failed, so trying again does
   * not store the files a second time.
   */
  stored: StoredFiles | null;
};

export const EMPTY_OWN_FILES_FORM: OwnFilesForm = {
  checks: [],
  country: undefined,
  files: null,
  language: undefined,
  stored: null,
};

export type OwnFilesPrefill =
  | { type: "pending" }
  | { type: "error"; onRetry: () => void }
  | ({ type: "ready" } & SkillBuildDefaults);

/** The fields as shown and stored; undefined leaves one to the server. */
export const shownFields = (
  form: Pick<OwnFilesForm, "country" | "language">,
  prefill: OwnFilesPrefill,
) => ({
  country:
    form.country === undefined && prefill.type === "ready"
      ? prefill.country
      : form.country,
  language:
    form.language === undefined && prefill.type === "ready"
      ? prefill.language
      : form.language,
});
