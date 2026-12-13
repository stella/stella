/**
 * What the conflict API reads and answers about a document's sync conflicts:
 * each with the files of its two versions, the decisions a member can take
 * on it now, and the refusal for each decision that does not apply.
 */
import { panic } from "better-result";
import { and, desc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import {
  SHAREPOINT_REFUSAL_CODE,
  SHAREPOINT_SYNC_CONFLICT_DECISION,
  SHAREPOINT_SYNC_CONFLICT_STATUS,
  type SharepointSyncConflictDecision,
} from "@stll/api-contract/sharepoint";

import {
  entityVersions,
  fields,
  sharepointSyncConflicts,
} from "@/api/db/schema";
import type { FieldContent } from "@/api/db/schema-validators";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  createTimestampIdCursorCodec,
  type TimestampIdCursor,
} from "@/api/lib/db-pagination";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { LIMITS } from "@/api/lib/limits";
import { brandPersistedSharepointSyncConflictId } from "@/api/lib/safe-id-boundaries";

/** The open conflicts one page of a list answers, newest first. */
export const SHAREPOINT_CONFLICT_PAGE_SIZE = 50;

/** Keyset cursor for a document's open conflicts, newest first by `(created_at, id)`. */
export const sharepointConflictCursor = createTimestampIdCursorCodec({
  column: sharepointSyncConflicts.createdAt,
  brandId: brandPersistedSharepointSyncConflictId,
});

const CONFLICT_COLUMNS = {
  id: sharepointSyncConflicts.id,
  linkId: sharepointSyncConflicts.linkId,
  entityId: sharepointSyncConflicts.entityId,
  localVersionId: sharepointSyncConflicts.localVersionId,
  remoteVersionId: sharepointSyncConflicts.remoteVersionId,
  userId: sharepointSyncConflicts.userId,
  reason: sharepointSyncConflicts.reason,
  status: sharepointSyncConflicts.status,
  resolution: sharepointSyncConflicts.resolution,
  createdAt: sharepointSyncConflicts.createdAt,
  updatedAt: sharepointSyncConflicts.updatedAt,
};

type DocumentScope = {
  workspaceId: SafeId<"workspace">;
  entityId: SafeId<"entity">;
};

const ofDocument = (
  { workspaceId, entityId }: DocumentScope,
  ...more: (SQL | undefined)[]
) =>
  and(
    eq(sharepointSyncConflicts.workspaceId, workspaceId),
    eq(sharepointSyncConflicts.entityId, entityId),
    ...more,
  );

type OpenConflictsPageOptions = DocumentScope & {
  /** Where the previous page ended; the newest conflicts when absent. */
  after: TimestampIdCursor<SafeId<"sharepointSyncConflict">> | undefined;
};

/** One page of the document's open conflicts, newest first. */
export const readOpenConflicts = async (
  tx: Transaction,
  { after, ...scope }: OpenConflictsPageOptions,
) => {
  const page = await readCursorPage(
    tx
      .select({
        ...CONFLICT_COLUMNS,
        createdAtCursor:
          sharepointConflictCursor.cursorValue.as("created_at_cursor"),
      })
      .from(sharepointSyncConflicts)
      .where(
        ofDocument(
          scope,
          eq(
            sharepointSyncConflicts.status,
            SHAREPOINT_SYNC_CONFLICT_STATUS.open,
          ),
          after === undefined
            ? undefined
            : sharepointConflictCursor.keysetAfter({
                cursor: after,
                idColumn: sharepointSyncConflicts.id,
                direction: "descending",
              }),
        ),
      )
      .orderBy(
        desc(sharepointSyncConflicts.createdAt),
        desc(sharepointSyncConflicts.id),
      ),
    {
      limit: SHAREPOINT_CONFLICT_PAGE_SIZE,
      cursorForItem: ({ createdAtCursor, id }) =>
        sharepointConflictCursor.encode(createdAtCursor, id),
    },
  );
  return {
    conflicts: page.items.map(
      ({ createdAtCursor: _, ...conflict }) => conflict,
    ),
    nextCursor: page.nextCursor,
  };
};

export type SyncConflict = Awaited<
  ReturnType<typeof readOpenConflicts>
>["conflicts"][number];

/** One of the document's conflicts, open or resolved; null when it has no such conflict. */
export const readConflict = async (
  tx: Transaction,
  {
    conflictId,
    ...scope
  }: DocumentScope & { conflictId: SafeId<"sharepointSyncConflict"> },
): Promise<SyncConflict | null> =>
  (
    await tx
      .select(CONFLICT_COLUMNS)
      .from(sharepointSyncConflicts)
      .where(ofDocument(scope, eq(sharepointSyncConflicts.id, conflictId)))
      .limit(1)
  ).at(0) ?? null;

type FileContent = Extract<FieldContent, { type: "file" }>;

/** A version's file, with the property it is held in. */
export type VersionFile = {
  propertyId: SafeId<"property">;
  content: FileContent;
};

/** The file of each version the conflicts name and the history still holds. */
export type ConflictFiles = ReadonlyMap<SafeId<"entityVersion">, VersionFile>;

/** The files of the versions these conflicts name; a deleted version has none. */
export const readConflictFiles = async (
  tx: Transaction,
  scope: DocumentScope,
  conflicts: readonly SyncConflict[],
): Promise<ConflictFiles> => {
  const versionIds = [
    ...new Set(
      conflicts.flatMap(({ localVersionId, remoteVersionId }) =>
        remoteVersionId === null
          ? [localVersionId]
          : [localVersionId, remoteVersionId],
      ),
    ),
  ];
  if (versionIds.length === 0) {
    return new Map();
  }
  const rows = await tx
    .select({
      versionId: fields.entityVersionId,
      propertyId: fields.propertyId,
      content: fields.content,
    })
    .from(fields)
    .innerJoin(entityVersions, eq(entityVersions.id, fields.entityVersionId))
    .where(
      and(
        eq(fields.workspaceId, scope.workspaceId),
        eq(entityVersions.workspaceId, scope.workspaceId),
        eq(entityVersions.entityId, scope.entityId),
        isNull(entityVersions.deletedAt),
        inArray(fields.entityVersionId, versionIds),
        sql`${fields.content}->>'type' = 'file'`,
      ),
    )
    .orderBy(fields.entityVersionId, fields.id)
    .limit(versionIds.length * LIMITS.propertiesCount);
  const files = new Map<SafeId<"entityVersion">, VersionFile>();
  for (const { versionId, propertyId, content } of rows) {
    // A linked document holds one file; the first is the one a pull wrote.
    if (content.type === "file" && !files.has(versionId)) {
      files.set(versionId, { propertyId, content });
    }
  }
  return files;
};

export const conflictNotFoundError = () =>
  new HandlerError({
    status: 404,
    code: SHAREPOINT_REFUSAL_CODE.conflictNotFound,
    message: "The document has no such SharePoint sync conflict",
    hint: "List the document's open conflicts with sharepoint.conflicts.list.",
  });

const awaitingPullError = () =>
  new HandlerError({
    status: 409,
    code: SHAREPOINT_REFUSAL_CODE.conflictAwaitingPull,
    message:
      "SharePoint's file is not a version of the document yet, so there is nothing to compare",
    hint: "Keep both with resolution kept_both or close the conflict with resolution dismissed now; or compare once the next check brings SharePoint's file in.",
  });

const versionDeletedError = () =>
  new HandlerError({
    status: 409,
    code: SHAREPOINT_REFUSAL_CODE.conflictVersionDeleted,
    message:
      "A version this conflict names was deleted from the document's history",
    hint: "Close the conflict with resolution dismissed.",
  });

const notComparableError = () =>
  new HandlerError({
    status: 422,
    code: SHAREPOINT_REFUSAL_CODE.conflictNotComparable,
    message:
      "Only two unencrypted Word documents (DOCX) in one file property are compared",
    hint: "Keep both versions with resolution kept_both, or close the conflict with resolution dismissed.",
  });

const comparable = (file: VersionFile) =>
  file.content.mimeType === DOCX_MIME_TYPE && !file.content.encrypted;

/**
 * Why the decision cannot be taken on an open conflict now; null when it
 * can. Only a comparison needs SharePoint's file in the document, so no
 * conflict is ever left without a decision.
 */
export const decisionRefusal = (
  { localVersionId, remoteVersionId }: SyncConflict,
  files: ConflictFiles,
  decision: SharepointSyncConflictDecision,
): HandlerError | null => {
  const local = files.get(localVersionId);
  switch (decision) {
    case SHAREPOINT_SYNC_CONFLICT_DECISION.dismissed:
      return null;
    case SHAREPOINT_SYNC_CONFLICT_DECISION.keptBoth:
      return local === undefined ? versionDeletedError() : null;
    case SHAREPOINT_SYNC_CONFLICT_DECISION.compared: {
      if (remoteVersionId === null) {
        return awaitingPullError();
      }
      const remote = files.get(remoteVersionId);
      if (local === undefined || remote === undefined) {
        return versionDeletedError();
      }
      return local.propertyId === remote.propertyId &&
        comparable(local) &&
        comparable(remote)
        ? null
        : notComparableError();
    }
    default:
      decision satisfies never;
      return panic("Unhandled SharePoint sync conflict decision");
  }
};

const DECISIONS = Object.values(SHAREPOINT_SYNC_CONFLICT_DECISION);

export const conflictView = (conflict: SyncConflict, files: ConflictFiles) => ({
  id: conflict.id,
  reason: conflict.reason,
  status: conflict.status,
  resolution: conflict.resolution,
  /** The version SharePoint refused. */
  localVersionId: conflict.localVersionId,
  /** SharePoint's file as a version of the document; null until it is one. */
  remoteVersionId: conflict.remoteVersionId,
  /** The file property of SharePoint's version, which documents.compare takes; null until there is one. */
  filePropertyId:
    conflict.remoteVersionId === null
      ? null
      : (files.get(conflict.remoteVersionId)?.propertyId ?? null),
  /** The member whose push was refused; null when a pull found the version never pushed. */
  userId: conflict.userId,
  createdAt: conflict.createdAt,
  /** What sharepoint.conflicts.resolve takes on the conflict now. */
  decisions:
    conflict.status === SHAREPOINT_SYNC_CONFLICT_STATUS.open
      ? DECISIONS.filter(
          (decision) => decisionRefusal(conflict, files, decision) === null,
        )
      : [],
});
