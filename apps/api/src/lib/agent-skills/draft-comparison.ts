import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { skillFileChangeOf } from "@stll/api-contract";
import { createEventLoopSlicer } from "@stll/concurrency/event-loop";
import { sha256Hex } from "@stll/sha256/bun";
import { countChangedLines } from "@stll/skills/compare-text";

import { agentSkillDraftFiles, agentSkillResources } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import {
  allFileRows,
  SKILL_DRAFT_FILE_ROWS,
} from "@/api/lib/agent-skills/skill-folder";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import { LIMITS } from "@/api/lib/limits";

/** A longer text is compared by the reader who opens it, not in the list. */
const MAX_COUNTED_CHARS = 1024 * 1024;
/** What one list compares at most, over all its files. */
const MAX_COUNTED_CHARS_PER_SKILL = 4 * 1024 * 1024;

type FileTable = typeof agentSkillDraftFiles | typeof agentSkillResources;

const sideColumns = (table: FileTable) => ({
  chars: sql<number | null>`char_length(${table.content})`,
  digest: sql<
    string | null
  >`COALESCE(${table.originalSha256}, encode(sha256(convert_to(${table.content}, 'UTF8')), 'hex'))`,
  mediaType: sql<string | null>`${table.originalMediaType}`,
  sizeBytes: sql<
    number | null
  >`COALESCE(${table.originalSizeBytes}, ${table.sizeBytes})`,
});

type SideRow = {
  chars: number | null;
  digest: string | null;
  mediaType: string | null;
  sizeBytes: number | null;
};

/** One side of a changed file, or null where the file does not exist. */
const sideOf = (
  resourceId: SafeId<"agentSkillResource">,
  { chars, digest, mediaType, sizeBytes }: SideRow,
) => ({
  chars: chars ?? 0,
  digest: digest ?? "",
  mediaType,
  /** Names the file for a download in the state this side belongs to. */
  resourceId,
  sizeBytes: sizeBytes ?? 0,
});

type SkillFilesOptions = { skillId: SafeId<"agentSkill"> };

/**
 * The files a skill's draft changes, each with its published and its draft
 * side but without the texts. An added file at the path of a published one
 * replaces it, so it is compared with that one.
 */
const readChangedFiles = async (
  tx: Transaction,
  { skillId }: SkillFilesOptions,
) => {
  const rows = allFileRows(
    await readBounded(
      tx
        .select({
          id: agentSkillDraftFiles.id,
          path: agentSkillDraftFiles.path,
          publishedPath: agentSkillResources.path,
          resourceId: agentSkillDraftFiles.resourceId,
          textChanged: sql<boolean>`${agentSkillDraftFiles.content} IS NOT NULL`,
          draft: sideColumns(agentSkillDraftFiles),
          published: sideColumns(agentSkillResources),
        })
        .from(agentSkillDraftFiles)
        .leftJoin(
          agentSkillResources,
          eq(agentSkillResources.id, agentSkillDraftFiles.resourceId),
        )
        .where(eq(agentSkillDraftFiles.skillId, skillId))
        // A deleted file has no draft path and stands where it was published.
        .orderBy(
          sql`COALESCE(${agentSkillDraftFiles.path}, ${agentSkillResources.path})`,
          asc(agentSkillDraftFiles.id),
        ),
      SKILL_DRAFT_FILE_ROWS,
    ),
  );
  const named = new Set(rows.map(({ resourceId }) => resourceId));
  const addedPaths = rows.flatMap(({ path, resourceId }) =>
    resourceId === null && path !== null ? [path] : [],
  );
  const replaced =
    addedPaths.length === 0
      ? []
      : allFileRows(
          await readBounded(
            tx
              .select({
                id: agentSkillResources.id,
                path: agentSkillResources.path,
                published: sideColumns(agentSkillResources),
              })
              .from(agentSkillResources)
              .where(
                and(
                  eq(agentSkillResources.skillId, skillId),
                  inArray(agentSkillResources.path, addedPaths),
                ),
              ),
            LIMITS.agentSkillResourcesPerSkill,
          ),
        );
  const replacedByPath = new Map(
    replaced
      .filter(({ id }) => !named.has(id))
      .map((file) => [file.path, file] as const),
  );
  return rows.flatMap(
    ({
      draft,
      id,
      path,
      published,
      publishedPath,
      resourceId,
      textChanged,
    }) => {
      const taken =
        resourceId === null && path !== null
          ? replacedByPath.get(path)
          : undefined;
      const change = skillFileChangeOf({
        content: textChanged,
        path,
        publishedPath: taken?.path ?? publishedPath,
      });
      if (change === null) {
        return [];
      }
      const before =
        taken === undefined
          ? resourceId && sideOf(resourceId, published)
          : sideOf(taken.id, taken.published);
      const after =
        path === null
          ? null
          : sideOf(resourceId ?? id, textChanged ? draft : published);
      return [
        {
          after,
          before,
          change,
          id,
          path: path ?? publishedPath ?? "",
          publishedPath: change === "renamed" ? publishedPath : null,
        },
      ];
    },
  );
};

type ChangedFile = Awaited<ReturnType<typeof readChangedFiles>>[number];

const isText = ({ after, before }: ChangedFile) =>
  (after?.mediaType ?? null) === null && (before?.mediaType ?? null) === null;

const charsOf = ({ after, before }: ChangedFile) =>
  (after?.chars ?? 0) + (before?.chars ?? 0);

/** Both texts of changed files; a file missing on a side reads as empty. */
const readTexts = async (
  tx: Transaction,
  { files, skillId }: SkillFilesOptions & { files: readonly ChangedFile[] },
) => {
  const draftIds = files.map(({ id }) => id);
  const publishedIds = files.flatMap(({ before }) =>
    before === null ? [] : [before.resourceId],
  );
  const drafted =
    draftIds.length === 0
      ? []
      : await tx
          .select({
            content: agentSkillDraftFiles.content,
            id: agentSkillDraftFiles.id,
          })
          .from(agentSkillDraftFiles)
          .where(
            and(
              eq(agentSkillDraftFiles.skillId, skillId),
              inArray(agentSkillDraftFiles.id, draftIds),
            ),
          )
          .limit(draftIds.length);
  const stored =
    publishedIds.length === 0
      ? []
      : await tx
          .select({
            content: agentSkillResources.content,
            id: agentSkillResources.id,
          })
          .from(agentSkillResources)
          .where(
            and(
              eq(agentSkillResources.skillId, skillId),
              inArray(agentSkillResources.id, publishedIds),
            ),
          )
          .limit(publishedIds.length);
  const draftTexts = new Map(drafted.map(({ content, id }) => [id, content]));
  const publishedTexts = new Map(
    stored.map(({ content, id }) => [id, content]),
  );
  return new Map(
    files.map(({ after, before, id }) => {
      const published =
        before === null ? "" : (publishedTexts.get(before.resourceId) ?? "");
      return [
        id,
        {
          after: after === null ? "" : (draftTexts.get(id) ?? published),
          before: published,
        },
      ] as const;
    }),
  );
};

/** The files whose lines are counted: text, not huge, within the budget. */
const countedFiles = (files: readonly ChangedFile[]) => {
  let left = MAX_COUNTED_CHARS_PER_SKILL;
  return files.filter((file) => {
    const chars = charsOf(file);
    if (!isText(file) || chars > MAX_COUNTED_CHARS || chars > left) {
      return false;
    }
    left -= chars;
    return true;
  });
};

/** Other contents or another place make another version to review. */
const versionOf = ({ after, before, path }: ChangedFile) =>
  sha256Hex([before?.digest, after?.digest, path].join("\0"));

/** What the draft changes. Callers read it within `readSkillCopy`. */
export const readDraftFileChanges = async (
  tx: Transaction,
  options: SkillFilesOptions,
) => {
  const files = await readChangedFiles(tx, options);
  return {
    files,
    texts: await readTexts(tx, { ...options, files: countedFiles(files) }),
  };
};

const shownSide = (side: ChangedFile["after"]) =>
  side && {
    mediaType: side.mediaType,
    resourceId: side.resourceId,
    sizeBytes: side.sizeBytes,
  };

/** The changed files as a reviewer lists them, with their changed lines. */
export const summarizeDraftFileChanges = async ({
  files,
  texts,
}: Awaited<ReturnType<typeof readDraftFileChanges>>) => {
  const pause = createEventLoopSlicer();
  const summaries = [];
  for (const file of files) {
    const text = texts.get(file.id);
    await pause();
    summaries.push({
      after: shownSide(file.after),
      before: shownSide(file.before),
      change: file.change,
      /** Null when nobody counted: not text, or too long to compare here. */
      changedLines:
        text === undefined ? null : countChangedLines(text.before, text.after),
      chars: charsOf(file),
      id: file.id,
      isText: isText(file),
      path: file.path,
      publishedPath: file.publishedPath,
      /** Names both contents, so a review of them ends when either changes. */
      version: versionOf(file),
    });
  }
  return summaries;
};

/**
 * Both texts of one changed file; null when the draft has no such text.
 * Callers read it within `readSkillCopy`, so the version names these texts.
 */
export const readDraftFileTexts = async (
  tx: Transaction,
  {
    fileId,
    skillId,
  }: SkillFilesOptions & { fileId: SafeId<"agentSkillResource"> },
) => {
  const files = await readChangedFiles(tx, { skillId });
  const file = files.find(({ id }) => id === fileId);
  if (file === undefined || !isText(file)) {
    return null;
  }
  const texts = (await readTexts(tx, { files: [file], skillId })).get(fileId);
  return texts === undefined ? null : { ...texts, version: versionOf(file) };
};
