import { panic, Result } from "better-result";
import { and, asc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import * as v from "valibot";

import {
  SKILL_NOT_PUBLISHED_CODE,
  SKILL_PACKAGE_REFUSAL_CODE,
  SKILL_PACKAGE_SKILL_NOT_FOUND_CODE,
  SKILL_STATES,
  type SkillState,
} from "@stll/api-contract";

import {
  agentSkillDraftFiles,
  agentSkillDrafts,
  agentSkillResources,
  agentSkills,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";

/** The `state` query of a skill read. */
export const skillStateQuery = () =>
  v.optional(
    v.pipe(
      v.picklist(SKILL_STATES),
      v.description(
        "`draft` reads the skill with its unpublished changes; default `published`.",
      ),
    ),
    "published",
  );

type SkillRow = typeof agentSkills.$inferSelect;
export type SkillDraftRow = typeof agentSkillDrafts.$inferSelect;

/** Text columns of the draft laid over the published row; the slug waits. */
export const workingSkillRow = (
  skill: SkillRow,
  draft: SkillDraftRow | null,
): SkillRow => {
  if (draft === null) {
    return skill;
  }
  const { slug: _publishedLater, ...fields } = draft.fields;
  return {
    ...skill,
    ...fields,
    body: draft.body ?? skill.body,
    contentHash: draft.contentHash ?? skill.contentHash,
  };
};

/**
 * The version an editor of the skill holds: the newer of the skill's and its
 * draft's. Any write to either ends it, so no editor saves over a change
 * they have not seen.
 */
export const workingSkillVersion = (
  skill: Pick<SkillRow, "updatedAt">,
  draftUpdatedAt: Date | null,
): Date =>
  draftUpdatedAt !== null && draftUpdatedAt > skill.updatedAt
    ? draftUpdatedAt
    : skill.updatedAt;

/**
 * The version a reader of the published skill holds while changes to it wait:
 * always older than the editors', so a text based on what everybody gets is
 * never saved over changes its author has not seen.
 */
export const publishedSkillVersion = ({
  updatedAt,
}: Pick<SkillRow, "updatedAt">): Date => new Date(updatedAt.getTime() - 1);

/** The version of the published rows a query reads, by the same rule. */
export const publishedSkillVersionColumn = () => {
  const published = sql`${agentSkills.updatedAt} - interval '1 millisecond'`;
  return sql<Date>`CASE
    WHEN EXISTS (
      SELECT 1 FROM ${agentSkillDrafts}
      WHERE ${agentSkillDrafts.skillId} = ${agentSkills.id}
        AND (${agentSkillDrafts.body} IS NOT NULL OR ${agentSkillDrafts.fields} <> '{}'::jsonb)
    ) THEN ${published}
    WHEN EXISTS (
      SELECT 1 FROM ${agentSkillDraftFiles}
      WHERE ${agentSkillDraftFiles.skillId} = ${agentSkills.id}
    ) THEN ${published}
    ELSE ${agentSkills.updatedAt}
  END`.mapWith(agentSkills.updatedAt);
};

export const draftChangesText = (draft: SkillDraftRow | null): boolean =>
  draft !== null &&
  (draft.body !== null || Object.keys(draft.fields).length > 0);

type SkillFolderFile = Pick<
  typeof agentSkillResources.$inferSelect,
  | "content"
  | "id"
  | "originalMediaType"
  | "originalS3Key"
  | "originalSha256"
  | "originalSizeBytes"
  | "path"
  | "sizeBytes"
>;

export type SkillFolder = {
  draft: SkillDraftRow | null;
  /** The skill as stored, whichever state was asked for. */
  published: SkillRow;
  /** The skill in the state asked for, with that state's `updatedAt`. */
  skill: SkillRow;
};

type ReadSkillFolderOptions = {
  organizationId: SafeId<"organization">;
  skillId: SafeId<"agentSkill">;
  state: SkillState;
};

export const skillNotFound = () =>
  new HandlerError({
    status: 404,
    code: SKILL_PACKAGE_SKILL_NOT_FOUND_CODE,
    message: "Skill not found",
  });

/** A reader asked for what everybody gets of a skill nobody published yet. */
export const skillNotPublished = () =>
  new HandlerError({
    status: 404,
    code: SKILL_NOT_PUBLISHED_CODE,
    message: "This skill has no published version yet.",
    hint: "Read it with state=draft, or publish it first.",
  });

/**
 * One state of a skill without its files. A skill the caller cannot see is
 * not found, and one never published has no published state to answer with.
 */
export const readSkillFolder = async (
  tx: Transaction,
  { organizationId, skillId, state }: ReadSkillFolderOptions,
): Promise<Result<SkillFolder, HandlerError<404>>> => {
  const rows = await tx
    .select({
      changedFiles: sql<boolean>`EXISTS (SELECT 1 FROM ${agentSkillDraftFiles} WHERE ${agentSkillDraftFiles.skillId} = ${agentSkills.id})`,
      draft: agentSkillDrafts,
      skill: agentSkills,
    })
    .from(agentSkills)
    .leftJoin(agentSkillDrafts, eq(agentSkillDrafts.skillId, agentSkills.id))
    .where(
      and(
        eq(agentSkills.id, skillId),
        eq(agentSkills.organizationId, organizationId),
      ),
    )
    .limit(1);
  const row = rows.at(0);
  if (row === undefined) {
    return Result.err(skillNotFound());
  }
  const { changedFiles, draft, skill } = row;
  if (state === "published" && skill.publication === "unpublished") {
    return Result.err(skillNotPublished());
  }
  const pending = changedFiles || draftChangesText(draft);
  return Result.ok({
    draft: pending ? draft : null,
    published: skill,
    skill:
      state === "draft"
        ? {
            ...workingSkillRow(skill, pending ? draft : null),
            updatedAt: workingSkillVersion(skill, draft?.updatedAt ?? null),
          }
        : {
            ...skill,
            updatedAt: pending
              ? publishedSkillVersion(skill)
              : workingSkillVersion(skill, draft?.updatedAt ?? null),
          },
  });
};

/** Some files of a skill: one path, a folder with everything in it, or ids. */
export type SkillFileSelection =
  | { folder: string }
  | { path: string }
  | { resourceIds: readonly SafeId<"agentSkillResource">[] };

const selectionCondition = (
  selection: SkillFileSelection | undefined,
  { id, path }: { id: AnyPgColumn; path: AnyPgColumn | SQL },
): SQL | undefined => {
  if (selection === undefined) {
    return undefined;
  }
  if ("resourceIds" in selection) {
    return inArray(id, [...selection.resourceIds]);
  }
  return "path" in selection
    ? sql`${path} = ${selection.path}`
    : sql`starts_with(${path}, ${`${selection.folder}/`})`;
};

/**
 * A published file the draft leaves alone, unless a draft file took its path
 * since: then the editors see the draft's, as in `workingSkillFiles`.
 */
const isPathFree = () =>
  sql`NOT EXISTS (
    SELECT 1 FROM agent_skill_draft_files occupant
    WHERE occupant.skill_id = ${agentSkillResources.skillId}
      AND occupant.path = ${agentSkillResources.path}
      AND occupant.resource_id IS DISTINCT FROM ${agentSkillResources.id}
      AND ${agentSkillDraftFiles.id} IS NULL
  )`;

type ReadSkillFolderFilesOptions = {
  selection?: SkillFileSelection | undefined;
  skillId: SafeId<"agentSkill">;
  state: SkillState;
};

/** The files of one state of a skill with their texts, in path order. */
export const readSkillFolderFiles = async (
  tx: Transaction,
  { selection, skillId, state }: ReadSkillFolderFilesOptions,
): Promise<Result<SkillFolderFile[], HandlerError>> => {
  const limit = LIMITS.agentSkillResourcesPerSkill;
  const tooMany = () =>
    Result.err(
      new HandlerError({
        status: 413,
        code: SKILL_PACKAGE_REFUSAL_CODE.tooLarge,
        message: "This skill holds more files than one skill may have.",
      }),
    );
  if (state === "published") {
    const read = await readBounded(
      tx
        .select({
          content: agentSkillResources.content,
          id: agentSkillResources.id,
          originalMediaType: agentSkillResources.originalMediaType,
          originalS3Key: agentSkillResources.originalS3Key,
          originalSha256: agentSkillResources.originalSha256,
          originalSizeBytes: agentSkillResources.originalSizeBytes,
          path: agentSkillResources.path,
          sizeBytes: agentSkillResources.sizeBytes,
        })
        .from(agentSkillResources)
        .where(
          and(
            eq(agentSkillResources.skillId, skillId),
            selectionCondition(selection, agentSkillResources),
          ),
        )
        .orderBy(asc(agentSkillResources.path)),
      limit,
    );
    return read.type === "overflow" ? tooMany() : Result.ok(read.rows);
  }
  // The draft's text replaces the published one together with its original.
  const drafted = <T>(column: AnyPgColumn, published: AnyPgColumn) =>
    sql<T>`CASE WHEN ${agentSkillDraftFiles.content} IS NOT NULL THEN ${column} ELSE ${published} END`;
  const workingPath = sql<string>`CASE WHEN ${agentSkillDraftFiles.id} IS NULL THEN ${agentSkillResources.path} ELSE ${agentSkillDraftFiles.path} END`;
  const kept = await readBounded(
    tx
      .select({
        content: sql<string>`COALESCE(${agentSkillDraftFiles.content}, ${agentSkillResources.content})`,
        id: agentSkillResources.id,
        originalMediaType: drafted<string | null>(
          agentSkillDraftFiles.originalMediaType,
          agentSkillResources.originalMediaType,
        ),
        originalS3Key: drafted<string | null>(
          agentSkillDraftFiles.originalS3Key,
          agentSkillResources.originalS3Key,
        ),
        originalSha256: drafted<string | null>(
          agentSkillDraftFiles.originalSha256,
          agentSkillResources.originalSha256,
        ),
        originalSizeBytes: drafted<number | null>(
          agentSkillDraftFiles.originalSizeBytes,
          agentSkillResources.originalSizeBytes,
        ),
        path: workingPath,
        sizeBytes: sql<number>`COALESCE(${agentSkillDraftFiles.sizeBytes}, ${agentSkillResources.sizeBytes})`,
      })
      .from(agentSkillResources)
      .leftJoin(
        agentSkillDraftFiles,
        eq(agentSkillDraftFiles.resourceId, agentSkillResources.id),
      )
      .where(
        and(
          eq(agentSkillResources.skillId, skillId),
          sql`${workingPath} IS NOT NULL`,
          isPathFree(),
          selectionCondition(selection, {
            id: agentSkillResources.id,
            path: workingPath,
          }),
        ),
      )
      .orderBy(asc(workingPath)),
    limit,
  );
  const added = await readBounded(
    tx
      .select({
        content: agentSkillDraftFiles.content,
        id: agentSkillDraftFiles.id,
        originalMediaType: agentSkillDraftFiles.originalMediaType,
        originalS3Key: agentSkillDraftFiles.originalS3Key,
        originalSha256: agentSkillDraftFiles.originalSha256,
        originalSizeBytes: agentSkillDraftFiles.originalSizeBytes,
        path: agentSkillDraftFiles.path,
        sizeBytes: agentSkillDraftFiles.sizeBytes,
      })
      .from(agentSkillDraftFiles)
      .where(
        and(
          eq(agentSkillDraftFiles.skillId, skillId),
          isNull(agentSkillDraftFiles.resourceId),
          selectionCondition(selection, agentSkillDraftFiles),
        ),
      )
      .orderBy(asc(agentSkillDraftFiles.path)),
    limit,
  );
  if (kept.type === "overflow" || added.type === "overflow") {
    return tooMany();
  }
  const files = [
    ...kept.rows,
    ...added.rows.map(({ content, path: addedPath, sizeBytes, ...file }) =>
      content === null || addedPath === null || sizeBytes === null
        ? panic("An added draft file has a path and a text")
        : { ...file, content, path: addedPath, sizeBytes },
    ),
  ];
  if (files.length > limit) {
    return tooMany();
  }
  return Result.ok(
    files.toSorted((a, b) => {
      if (a.path === b.path) {
        return 0;
      }
      return a.path < b.path ? -1 : 1;
    }),
  );
};

/** The paths `readSkillFolderFiles` serves, without the texts. */
export const readSkillFolderPaths = async (
  tx: Transaction,
  { skillId, state }: Omit<ReadSkillFolderFilesOptions, "selection">,
): Promise<string[]> => {
  const limit = LIMITS.agentSkillResourcesPerSkill;
  if (state === "published") {
    const rows = await tx
      .select({ path: agentSkillResources.path })
      .from(agentSkillResources)
      .where(eq(agentSkillResources.skillId, skillId))
      .orderBy(asc(agentSkillResources.path))
      .limit(limit);
    return rows.map(({ path }) => path);
  }
  const kept = await tx
    .select({ path: agentSkillResources.path })
    .from(agentSkillResources)
    .leftJoin(
      agentSkillDraftFiles,
      eq(agentSkillDraftFiles.resourceId, agentSkillResources.id),
    )
    .where(
      and(
        eq(agentSkillResources.skillId, skillId),
        isNull(agentSkillDraftFiles.id),
        isPathFree(),
      ),
    )
    .limit(limit);
  const changed = await tx
    .select({ path: agentSkillDraftFiles.path })
    .from(agentSkillDraftFiles)
    .where(eq(agentSkillDraftFiles.skillId, skillId))
    .limit(limit * 2);
  return [...kept, ...changed]
    .flatMap(({ path }) => (path === null ? [] : [path]))
    .toSorted()
    .slice(0, limit);
};
