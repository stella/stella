import { panic, Result } from "better-result";
import type { InferErr, InferOk } from "better-result";
import {
  and,
  asc,
  eq,
  inArray,
  isNull,
  type SQL,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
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
import {
  publishedCopyVersion,
  workingCopyVersion,
} from "@/api/lib/agent-skills/copy-version";
import {
  type CallerSkillTier,
  callerSkillTier,
  permitsSkillDrafts,
} from "@/api/lib/agent-skills/skill-tier";
import type { SafeId } from "@/api/lib/branded-types";
import { type BoundedReadResult, readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { VERSION_CONFLICT_ERROR_CODE } from "@/api/lib/optimistic-concurrency";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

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
  changedFiles: boolean;
  draft: SkillDraftRow | null;
  /** Names the copy read; see `copy-version.ts`. */
  copyVersion: string;
  /** The skill as stored, whichever state was asked for. */
  published: SkillRow;
  /** The skill in the state asked for, dated by its last change. */
  skill: SkillRow;
  /** What the reader may do to the skill, whichever state was asked for. */
  tier: CallerSkillTier;
};

export const skillReadOptions = (
  memberRole: AuthorizedMemberRole,
  state: SkillState,
) => ({
  state: permitsSkillDrafts(memberRole) ? state : ("published" as const),
  publicationOnly: !permitsSkillDrafts(memberRole),
});

type ReadSkillFolderOptions = {
  publicationOnly?: boolean;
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

/**
 * The row policy already hides another member's private skill; this keeps the
 * answer the same if a policy ever widens.
 */
export const requireReadableSkill = (
  { scope, userId: ownerId }: Pick<SkillRow, "scope" | "userId">,
  userId: SafeId<"user">,
): Result<void, HandlerError> =>
  scope === "private" && ownerId !== userId
    ? Result.err(skillNotFound())
    : Result.ok(undefined);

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
  { organizationId, skillId, state, publicationOnly }: ReadSkillFolderOptions,
): Promise<Result<SkillFolder, HandlerError<404>>> => {
  const rows = await tx
    .select({
      changedFiles: publicationOnly
        ? sql<boolean>`false`
        : sql<boolean>`EXISTS (SELECT 1 FROM ${agentSkillDraftFiles} WHERE ${agentSkillDraftFiles.skillId} = ${agentSkills.id})`,
      draft: agentSkillDrafts,
      skill: agentSkills,
      tier: callerSkillTier,
    })
    .from(agentSkills)
    .leftJoin(
      agentSkillDrafts,
      publicationOnly
        ? sql`false`
        : eq(agentSkillDrafts.skillId, agentSkills.id),
    )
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
  const { changedFiles, draft, skill, tier } = row;
  if (state === "published" && skill.publication === "unpublished") {
    return Result.err(skillNotPublished());
  }
  const pending = changedFiles || draftChangesText(draft);
  const counts = {
    draftWrites: draft?.copyWrites ?? 0,
    skillWrites: skill.copyWrites,
  };
  return Result.ok(
    state === "draft"
      ? {
          changedFiles,
          copyVersion: workingCopyVersion(counts),
          draft: pending ? draft : null,
          published: skill,
          skill: {
            ...workingSkillRow(skill, pending ? draft : null),
            updatedAt:
              draft !== null && draft.updatedAt > skill.updatedAt
                ? draft.updatedAt
                : skill.updatedAt,
          },
          tier,
        }
      : {
          changedFiles,
          copyVersion: publishedCopyVersion({ ...counts, pending }),
          draft: pending ? draft : null,
          published: skill,
          skill,
          tier,
        },
  );
};

/** How often a read starts again because somebody saved in the middle. */
const COPY_READ_ATTEMPTS = 3;

/**
 * One state of a skill with whatever else `read` takes from it, all of the
 * same copy. Each statement sees what is committed when it runs, and every
 * write to a skill's text or files makes another copy, so the same version
 * before and after proves that nothing changed in between.
 */
export function readSkillCopy<R extends Result<unknown, unknown>>(
  tx: Transaction,
  options: ReadSkillFolderOptions,
  read: (folder: SkillFolder) => Promise<R>,
): Promise<
  Result<
    SkillFolder & { contents: InferOk<R> },
    HandlerError<404 | 409> | InferErr<R>
  >
>;
export async function readSkillCopy(
  tx: Transaction,
  options: ReadSkillFolderOptions,
  read: (folder: SkillFolder) => Promise<Result<unknown, unknown>>,
): Promise<Result<SkillFolder & { contents: unknown }, unknown>> {
  let folder = await readSkillFolder(tx, options);
  for (let attempt = 0; attempt < COPY_READ_ATTEMPTS; attempt += 1) {
    if (Result.isError(folder)) {
      return folder;
    }
    const contents = await read(folder.value);
    if (Result.isError(contents)) {
      return contents;
    }
    const after = await readSkillFolder(tx, options);
    if (Result.isError(after)) {
      return after;
    }
    if (after.value.copyVersion === folder.value.copyVersion) {
      return Result.ok({ ...folder.value, contents: contents.value });
    }
    folder = after;
  }
  return Result.err(
    new HandlerError({
      status: 409,
      code: VERSION_CONFLICT_ERROR_CODE,
      message: "Skill kept changing while it was being read; read it again",
    }),
  );
}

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
  /**
   * Of the files kept as their uploaded bytes, which come with their
   * extracted text; the rest come with none. All of them when left out.
   */
  originalTextOf?: readonly string[] | undefined;
  selection?: SkillFileSelection | undefined;
  skillId: SafeId<"agentSkill">;
  state: SkillState;
};

/** The files of one state of a skill with their texts, in path order. */
export const readSkillFolderFiles = async (
  tx: Transaction,
  { originalTextOf, selection, skillId, state }: ReadSkillFolderFilesOptions,
): Promise<Result<SkillFolderFile[], HandlerError>> => {
  const textOf = <T extends string | null>({
    content,
    mediaType,
    path,
  }: Record<"content" | "mediaType" | "path", SQLWrapper>) =>
    originalTextOf === undefined
      ? sql<T>`${content}`
      : sql<T>`CASE WHEN ${mediaType} IS NULL OR ${inArray(path, [...originalTextOf])} THEN ${content} ELSE '' END`;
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
          content: textOf<string>({
            content: agentSkillResources.content,
            mediaType: agentSkillResources.originalMediaType,
            path: agentSkillResources.path,
          }),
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
  const mediaType = drafted<string | null>(
    agentSkillDraftFiles.originalMediaType,
    agentSkillResources.originalMediaType,
  );
  const kept = await readBounded(
    tx
      .select({
        content: textOf<string>({
          content: sql`COALESCE(${agentSkillDraftFiles.content}, ${agentSkillResources.content})`,
          mediaType,
          path: workingPath,
        }),
        id: agentSkillResources.id,
        originalMediaType: mediaType,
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
        content: textOf<string | null>({
          content: agentSkillDraftFiles.content,
          mediaType: agentSkillDraftFiles.originalMediaType,
          path: agentSkillDraftFiles.path,
        }),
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

/** At most one row for each published file and one for each added one. */
export const SKILL_DRAFT_FILE_ROWS = LIMITS.agentSkillResourcesPerSkill * 2;

/** All rows of a skill's files. Every write keeps a skill within its limit. */
export const allFileRows = <TRow>(read: BoundedReadResult<TRow>): TRow[] =>
  read.type === "complete"
    ? read.rows
    : panic("A skill holds more files than its writes allow", {
        cap: read.cap,
      });

/** The paths `readSkillFolderFiles` serves, without the texts. */
export const readSkillFolderPaths = async (
  tx: Transaction,
  { skillId, state }: Pick<ReadSkillFolderFilesOptions, "skillId" | "state">,
): Promise<string[]> => {
  const limit = LIMITS.agentSkillResourcesPerSkill;
  if (state === "published") {
    const rows = allFileRows(
      await readBounded(
        tx
          .select({ path: agentSkillResources.path })
          .from(agentSkillResources)
          .where(eq(agentSkillResources.skillId, skillId))
          .orderBy(asc(agentSkillResources.path)),
        limit,
      ),
    );
    return rows.map(({ path }) => path);
  }
  const kept = allFileRows(
    await readBounded(
      tx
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
        ),
      limit,
    ),
  );
  const changed = allFileRows(
    await readBounded(
      tx
        .select({ path: agentSkillDraftFiles.path })
        .from(agentSkillDraftFiles)
        .where(eq(agentSkillDraftFiles.skillId, skillId)),
      SKILL_DRAFT_FILE_ROWS,
    ),
  );
  return [...kept, ...changed]
    .flatMap(({ path }) => (path === null ? [] : [path]))
    .toSorted()
    .slice(0, limit);
};
