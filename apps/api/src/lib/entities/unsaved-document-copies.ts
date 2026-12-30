import { Result } from "better-result";
import { and, desc, eq, inArray, sql } from "drizzle-orm";

import { Temporal } from "@stll/time";

import { allOf } from "@/api/db/predicates";
import {
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS,
  bufferObjectCleanupIntents,
  entities,
  unsavedDocumentCopies,
} from "@/api/db/schema";
import type { UnsavedCopyFormat } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import type { AuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockActiveWorkspaceForBufferIntent,
  lockObjectCleanupIntentsForWriter,
  retirePublishedObjectCleanupIntentsInTransaction,
} from "@/api/lib/buffer-intent-reconciliation";
import { withAggregateLock } from "@/api/lib/db/aggregate-lock";
import { holdMemberAccessOnTx } from "@/api/lib/db/member-access-hold";
import { readCursorPage } from "@/api/lib/db/read-bounded";
import { readDocumentFile } from "@/api/lib/entities/document-file-name";
import {
  canEndCopy,
  type CopyDecision,
  copyWriteDecision,
} from "@/api/lib/entities/unsaved-copy-decision";
import { unsavedCopyObjectKey } from "@/api/lib/files/unsaved-copy-object-key";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";
import {
  lockLegalHoldOrganization,
  requireNoHold,
} from "@/api/lib/workspaces/legal-holds/holds";

/**
 * A bound against abuse, far above what a person meets: every copy is one run
 * of an editor that could not save and that nobody decided about since.
 */
const MAX_UNSAVED_COPIES_PER_DOCUMENT = 100;

/** A request that started reading the old object may finish first. */
const REPLACED_OBJECT_GRACE_MS = 60_000;

type CopyScope = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

type StoredObject = CopyScope & {
  fileId: SafeId<"userFile">;
  format: UnsavedCopyFormat;
};

const orphanedObject = (object: StoredObject) => ({
  id: createSafeId<"pendingUpload">(),
  nextAttemptAt: new Date(
    Temporal.Now.instant().epochMilliseconds + REPLACED_OBJECT_GRACE_MS,
  ),
  objectKey: unsavedCopyObjectKey(object),
  organizationId: object.organizationId,
  status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
  workspaceId: object.workspaceId,
});

type AuthorScope = CopyScope & {
  entityId: SafeId<"entity">;
  userId: SafeId<"user">;
};

/**
 * Whether the author may open the matter at this moment. The access stays
 * held for the transaction, so a removal cannot slip in before the answer.
 */
const holdAuthorAccess = async (
  tx: Transaction,
  { organizationId, workspaceId, userId }: AuthorScope,
  authority?: AuthorizedMemberRole,
): Promise<boolean> => {
  const access = await holdMemberAccessOnTx(tx, {
    organizationId,
    userId,
    workspaceIds: [workspaceId],
    ...(authority && {
      permission: { authority, required: { entity: ["update"] } },
    }),
  });
  return access.type === "held" && access.workspaceIds.includes(workspaceId);
};

const authorMayOpen = async (
  tx: Transaction,
  scope: AuthorScope,
  authority?: AuthorizedMemberRole,
): Promise<boolean> => {
  const { workspaceId, entityId } = scope;
  if (!(await holdAuthorAccess(tx, scope, authority))) {
    return false;
  }
  const rows = await tx
    .select({ id: entities.id })
    .from(entities)
    .where(
      and(
        eq(entities.id, entityId),
        eq(entities.workspaceId, workspaceId),
        // Only a document has text; deleting anything else never asks.
        eq(entities.kind, "document"),
      ),
    )
    .limit(1);
  return rows.length > 0;
};

const ownCopies = ({ workspaceId, entityId, userId }: AuthorScope) => [
  eq(unsavedDocumentCopies.workspaceId, workspaceId),
  eq(unsavedDocumentCopies.entityId, entityId),
  eq(unsavedDocumentCopies.createdBy, userId),
];

/** The author's own copies, newest first; none once they may not open it. */
export const listOwnUnsavedCopies = async (
  tx: Transaction,
  scope: AuthorScope,
  before?: SafeId<"unsavedDocumentCopy">,
) => {
  // The join below checks the document in that matter in the list read.
  if (!(await holdAuthorAccess(tx, scope))) {
    return { copies: [], nextCursor: null };
  }
  // Holds can extend the list beyond the normal cap. Locate the cursor
  // inside the same private scope, comparing the original timestamp in SQL.
  const position =
    before &&
    tx
      .select({
        keptAt: unsavedDocumentCopies.keptAt,
        id: unsavedDocumentCopies.id,
      })
      .from(unsavedDocumentCopies)
      .where(
        allOf([...ownCopies(scope), eq(unsavedDocumentCopies.id, before)]),
      );
  const read = await readCursorPage(
    tx
      .select({
        id: unsavedDocumentCopies.id,
        propertyId: unsavedDocumentCopies.propertyId,
        currentVersionId: entities.currentVersionId,
        fileName: unsavedDocumentCopies.fileName,
        format: unsavedDocumentCopies.format,
        revision: unsavedDocumentCopies.revision,
        sizeBytes: unsavedDocumentCopies.sizeBytes,
        keptAt: unsavedDocumentCopies.keptAt,
        /** Where the document is, for a copy saved beside it. */
        parentId: entities.parentId,
      })
      .from(unsavedDocumentCopies)
      .innerJoin(
        entities,
        and(
          eq(entities.id, unsavedDocumentCopies.entityId),
          eq(entities.workspaceId, unsavedDocumentCopies.workspaceId),
        ),
      )
      .where(
        and(
          allOf(ownCopies(scope)),
          position
            ? sql`(${unsavedDocumentCopies.keptAt}, ${unsavedDocumentCopies.id}) < ${position}`
            : undefined,
        ),
      )
      .orderBy(
        desc(unsavedDocumentCopies.keptAt),
        desc(unsavedDocumentCopies.id),
      ),
    { limit: MAX_UNSAVED_COPIES_PER_DOCUMENT, cursorForItem: (row) => row.id },
  );
  const copies = read.items;
  const entityVersionId = copies.at(0)?.currentVersionId;
  const main = entityVersionId
    ? await readDocumentFile(tx, {
        workspaceId: scope.workspaceId,
        entityVersionId,
      })
    : null;
  return {
    nextCursor: read.nextCursor,
    copies: copies.map(({ currentVersionId: _, ...copy }) => ({
      ...copy,
      isMainFile: main?.propertyId === copy.propertyId,
    })),
  };
};

type OwnCopy = AuthorScope & { copyId: SafeId<"unsavedDocumentCopy"> };

/** The stored object of one own copy, or nothing for anyone else. */
export const readOwnUnsavedCopy = async (tx: Transaction, scope: OwnCopy) => {
  if (!(await authorMayOpen(tx, scope))) {
    return undefined;
  }
  const rows = await tx
    .select({
      sessionId: unsavedDocumentCopies.sessionId,
      propertyId: unsavedDocumentCopies.propertyId,
      fileId: unsavedDocumentCopies.fileId,
      fileName: unsavedDocumentCopies.fileName,
      format: unsavedDocumentCopies.format,
      revision: unsavedDocumentCopies.revision,
      sha256Hex: unsavedDocumentCopies.sha256Hex,
      sizeBytes: unsavedDocumentCopies.sizeBytes,
    })
    .from(unsavedDocumentCopies)
    .where(
      allOf([...ownCopies(scope), eq(unsavedDocumentCopies.id, scope.copyId)]),
    )
    .limit(1);
  return rows.at(0);
};

export const KEEP_COPY_OUTCOME = {
  /** The row points to the new object. */
  kept: "kept",
  /** This state, or a later one of the same run, is already kept. */
  alreadyKept: "already_kept",
  /** The document is gone, or the person may not open it any more. */
  unavailable: "unavailable",
  /** The id belongs to another document or person. */
  foreign: "foreign",
  /** Too many undecided copies of this document. */
  tooMany: "too_many",
} as const;

export type KeepCopyOutcome =
  (typeof KEEP_COPY_OUTCOME)[keyof typeof KEEP_COPY_OUTCOME];

type KeepUnsavedCopyOptions = OwnCopy & {
  authority: AuthorizedMemberRole;
  recordAuditEvent: AuditRecorder;
  copy: Pick<
    typeof unsavedDocumentCopies.$inferSelect,
    | "sessionId"
    | "propertyId"
    | "fileName"
    | "revision"
    | "format"
    | "fileId"
    | "sizeBytes"
    | "sha256Hex"
  >;
  /** The intent that deletes the new object unless this row takes it over. */
  cleanupIntentId: SafeId<"pendingUpload">;
};

const putCopyRow = async (
  tx: Transaction,
  {
    copy,
    recordAuditEvent,
    ...scope
  }: Omit<KeepUnsavedCopyOptions, "cleanupIntentId" | "authority">,
): Promise<KeepCopyOutcome> => {
  const { copyId, entityId, organizationId, userId, workspaceId } = scope;
  const keptAt = new Date();
  const event = {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
    resourceId: entityId,
    metadata: { unsavedCopyId: copyId, unsavedCopy: "kept" },
  } as const;
  const ownRow = [
    ...ownCopies(scope),
    eq(unsavedDocumentCopies.id, copyId),
    eq(unsavedDocumentCopies.sessionId, copy.sessionId),
    eq(unsavedDocumentCopies.propertyId, copy.propertyId),
  ];
  const [current] = await tx
    .select()
    .from(unsavedDocumentCopies)
    .where(allOf(ownRow))
    .limit(1);
  const atCapacity =
    current === undefined &&
    (await tx.$count(unsavedDocumentCopies, allOf(ownCopies(scope)))) >=
      MAX_UNSAVED_COPIES_PER_DOCUMENT;
  // The shared fence is held before the document lock. Only a replacement
  // or a full list needs to know whether a hold covers this document.
  const held =
    (current !== undefined || atCapacity) &&
    Result.isError(
      await requireNoHold({
        tx,
        organizationId,
        target: { type: "entity", entityId },
      }),
    );
  const decision = copyWriteDecision({
    current: current?.revision,
    revision: copy.revision,
    held,
    atCapacity,
  });
  if (decision === "replay") {
    return KEEP_COPY_OUTCOME.alreadyKept;
  }
  if (decision === "full") {
    return KEEP_COPY_OUTCOME.tooMany;
  }
  if (current) {
    await tx
      .update(unsavedDocumentCopies)
      .set({
        ...copy,
        keptAt: new Date(
          Math.max(keptAt.getTime(), current.keptAt.getTime() + 1),
        ),
      })
      .where(allOf(ownRow));
    if (decision === "preserve") {
      // The editor keeps its ID. No delayed action for it can address the
      // earlier file, which remains a private copy even after release.
      await tx.insert(unsavedDocumentCopies).values({
        ...current,
        id: createSafeId<"unsavedDocumentCopy">(),
      });
    } else {
      await tx
        .insert(bufferObjectCleanupIntents)
        .values(orphanedObject({ ...current, organizationId, workspaceId }));
    }
  } else {
    const inserted = await tx
      .insert(unsavedDocumentCopies)
      .values({
        ...copy,
        id: copyId,
        workspaceId,
        entityId,
        createdBy: userId,
        createdAt: keptAt,
        keptAt,
      })
      .onConflictDoNothing({ target: unsavedDocumentCopies.id })
      .returning({ id: unsavedDocumentCopies.id });
    if (inserted.length === 0) {
      return KEEP_COPY_OUTCOME.foreign;
    }
  }
  await recordAuditEvent(tx, event);
  return KEEP_COPY_OUTCOME.kept;
};

/**
 * Points the run's row to an object that is already stored. The row, the
 * old object's removal and the new object's release commit together, so a
 * crash leaves either the old state whole or the new one.
 */
export const keepUnsavedCopy = async (
  tx: Transaction,
  { copy, cleanupIntentId, authority, ...scope }: KeepUnsavedCopyOptions,
): Promise<KeepCopyOutcome> => {
  const { entityId, organizationId, workspaceId } = scope;
  await lockLegalHoldOrganization({ tx, organizationId, mode: "share" });
  if (!(await authorMayOpen(tx, scope, authority))) {
    return KEEP_COPY_OUTCOME.unavailable;
  }
  await lockActiveWorkspaceForBufferIntent({
    tx,
    workspaceId,
    organizationId,
    mode: "key share",
  });
  // Keeps and removals serialize on the document. The count and previous
  // object stay current until the replacement and cleanup intent commit.
  await withAggregateLock({
    tx,
    aggregate: "entity",
    id: { id: entityId, workspaceId },
    mode: "no key update",
  });
  await lockObjectCleanupIntentsForWriter(tx, [cleanupIntentId]);

  const outcome = await putCopyRow(tx, { copy, ...scope });
  if (outcome === KEEP_COPY_OUTCOME.kept) {
    await retirePublishedObjectCleanupIntentsInTransaction({
      intentIds: [cleanupIntentId],
      tx,
    });
  }
  return outcome;
};

type EndUnsavedCopyOptions = OwnCopy & {
  recordAuditEvent: AuditRecorder;
  current: NonNullable<Awaited<ReturnType<typeof readOwnUnsavedCopy>>>;
  decision: CopyDecision;
};

/**
 * Ends one copy its author no longer needs: they decided about it, or a stored
 * draft of the same run holds the same state or a later one. A copy that moved
 * on since is left alone. Says whether a copy ended.
 */
export const endUnsavedCopy = async (
  tx: Transaction,
  { current, recordAuditEvent, decision, ...scope }: EndUnsavedCopyOptions,
): Promise<boolean> => {
  if (!canEndCopy(current, decision)) {
    return false;
  }
  await withAggregateLock({
    tx,
    aggregate: "entity",
    id: { id: scope.entityId, workspaceId: scope.workspaceId },
    mode: "no key update",
  });
  // Another tab may have replaced this object before the lock was taken.
  const ended = await tx
    .delete(unsavedDocumentCopies)
    .where(
      allOf([
        ...ownCopies(scope),
        eq(unsavedDocumentCopies.id, scope.copyId),
        eq(unsavedDocumentCopies.fileId, current.fileId),
      ]),
    )
    .returning({
      fileId: unsavedDocumentCopies.fileId,
      format: unsavedDocumentCopies.format,
    });
  if (ended.length > 0) {
    await tx.insert(bufferObjectCleanupIntents).values(
      ended.map((object) =>
        orphanedObject({
          ...object,
          organizationId: scope.organizationId,
          workspaceId: scope.workspaceId,
        }),
      ),
    );
    await recordAuditEvent(tx, {
      action: AUDIT_ACTION.UPDATE,
      resourceType: AUDIT_RESOURCE_TYPE.ENTITY,
      resourceId: scope.entityId,
      metadata: { unsavedCopyId: scope.copyId, unsavedCopy: decision.reason },
    });
  }
  return ended.length > 0;
};

/**
 * Every stored object of the documents' copies, whoever wrote them. The caller
 * holds the documents' rows, so no copy is kept until it has ended them.
 */
export const unsavedCopyObjectKeys = async (
  tx: Transaction,
  {
    organizationId,
    workspaceId,
    entityIds,
  }: CopyScope & { entityIds: SafeId<"entity">[] },
): Promise<string[]> => {
  if (entityIds.length === 0) {
    return [];
  }
  const rows = await tx
    .select({
      fileId: unsavedDocumentCopies.fileId,
      format: unsavedDocumentCopies.format,
    })
    .from(unsavedDocumentCopies)
    .where(
      and(
        eq(unsavedDocumentCopies.workspaceId, workspaceId),
        inArray(unsavedDocumentCopies.entityId, entityIds),
      ),
    );
  return rows.map((row) =>
    unsavedCopyObjectKey({ ...row, organizationId, workspaceId }),
  );
};
