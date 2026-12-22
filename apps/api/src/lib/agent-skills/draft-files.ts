import { panic } from "better-result";

import type { SkillResourceOriginal } from "@/api/lib/agent-skills/resource-originals";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";

/**
 * The files of a skill as its draft leaves them, without reading any text
 * the draft does not change. Pure: the store loads the state, applies the
 * changes here and writes the rows that differ.
 */

type FileId = SafeId<"agentSkillResource">;

/** What a stored text counts and hashes as. */
export type SkillFileFacts = {
  chars: number;
  /** Digest the content hash covers: the original's when there is one. */
  digest: string;
  originalSizeBytes: number;
  sizeBytes: number;
  /** Digest of the text alone. */
  textSha256: string;
};

export type PublishedSkillFile = SkillFileFacts & { id: FileId; path: string };

/** A file's text as one call sends it. */
export type SkillFileWrite = SkillFileFacts & {
  content: string;
  original: SkillResourceOriginal | null;
  path: string;
};

/**
 * One changed file. `stored` text is what the draft row already holds,
 * `written` is new in this call, `published` leaves the published text.
 */
export type DraftFile = {
  id: FileId;
  path: string | null;
  resourceId: FileId | null;
  text:
    | { type: "published" }
    | { type: "stored"; facts: SkillFileFacts }
    | { type: "written"; file: SkillFileWrite };
};

/** One call's changes to a folder, paths in NFC and checked by the caller. */
export type SkillFolderFileChanges = {
  deletePaths?: readonly string[] | undefined;
  files?: readonly SkillFileWrite[] | undefined;
  moves?: readonly { from: string; to: string }[] | undefined;
};

export type WorkingSkillFile = SkillFileFacts & { id: FileId; path: string };

const factsOf = (
  file: DraftFile,
  published: PublishedSkillFile | undefined,
): SkillFileFacts => {
  switch (file.text.type) {
    case "published":
      return (
        published ?? panic("A draft file without text names a published file")
      );
    case "stored":
      return file.text.facts;
    case "written":
      return file.text.file;
    default:
      file.text satisfies never;
      return panic("Unknown text of a draft file");
  }
};

/** The folder a draft leaves, by path. An added file keeps its draft id. */
export const workingSkillFiles = (
  published: readonly PublishedSkillFile[],
  draft: readonly DraftFile[],
): Map<string, WorkingSkillFile> => {
  const publishedById = new Map(published.map((file) => [file.id, file]));
  const changed = new Set(draft.map(({ resourceId }) => resourceId));
  const files = new Map<string, WorkingSkillFile>();
  for (const file of published) {
    if (!changed.has(file.id)) {
      files.set(file.path, file);
    }
  }
  for (const file of draft) {
    if (file.path === null) {
      continue;
    }
    const base =
      file.resourceId === null ? undefined : publishedById.get(file.resourceId);
    files.set(file.path, {
      ...factsOf(file, base),
      id: file.resourceId ?? file.id,
      path: file.path,
    });
  }
  return files;
};

const isUnchanged = (
  file: DraftFile,
  published: PublishedSkillFile | undefined,
): boolean =>
  published !== undefined &&
  file.path === published.path &&
  file.text.type === "published";

/**
 * Apply one call's deletions, then its moves, then its texts. A file that
 * ends up as published leaves the draft; writing at the path of a file the
 * draft removed brings that file back, so what refers to it keeps working.
 */
export const applyDraftFileChanges = (
  published: readonly PublishedSkillFile[],
  draft: readonly DraftFile[],
  { deletePaths = [], files = [], moves = [] }: SkillFolderFileChanges,
): DraftFile[] => {
  const publishedById = new Map(published.map((file) => [file.id, file]));
  const next = new Map(draft.map((file) => [file.id, file]));

  const put = (file: DraftFile) => {
    const base =
      file.resourceId === null ? undefined : publishedById.get(file.resourceId);
    if (isUnchanged(file, base)) {
      next.delete(file.id);
    } else {
      next.set(file.id, file);
    }
  };
  /** The draft's row for the file now at `path`, opened when it has none. */
  const at = (path: string): DraftFile | undefined => {
    const changed = [...next.values()].find((file) => file.path === path);
    if (changed !== undefined) {
      return changed;
    }
    const taken = new Set([...next.values()].map((file) => file.resourceId));
    const base = published.find(
      (file) => file.path === path && !taken.has(file.id),
    );
    return base === undefined
      ? undefined
      : {
          id: createSafeId<"agentSkillResource">(),
          path,
          resourceId: base.id,
          text: { type: "published" },
        };
  };

  for (const path of deletePaths) {
    const file = at(path);
    if (file === undefined) {
      continue;
    }
    if (file.resourceId === null) {
      next.delete(file.id);
    } else {
      put({ ...file, path: null, text: { type: "published" } });
    }
  }
  // Every source is found before any target is taken, so a batch may hand
  // one file's path to another.
  const moving = moves.flatMap(({ from, to }) => {
    const source = at(from);
    return source === undefined ? [] : [{ ...source, path: to }];
  });
  for (const moved of moving) {
    put(moved);
  }
  for (const file of files) {
    const removed = () => {
      const base = published.find(({ path }) => path === file.path);
      return base === undefined
        ? undefined
        : [...next.values()].find(
            ({ path, resourceId }) => path === null && resourceId === base.id,
          );
    };
    const existing = at(file.path) ?? removed();
    const base =
      existing === undefined || existing.resourceId === null
        ? undefined
        : publishedById.get(existing.resourceId);
    put({
      id: existing?.id ?? createSafeId<"agentSkillResource">(),
      path: file.path,
      resourceId: existing?.resourceId ?? null,
      text:
        base !== undefined &&
        file.original === null &&
        base.textSha256 === file.textSha256
          ? { type: "published" }
          : { type: "written", file },
    });
  }
  return [...next.values()];
};
