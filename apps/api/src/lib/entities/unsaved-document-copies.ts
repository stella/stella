import { panic } from "better-result";
import { and, count, desc, eq, inArray } from "drizzle-orm";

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
import { readDocumentFile } from "@/api/lib/entities/document-file-name";
import {
  canEndCopy,
  type CopyDecision,
} from "@/api/lib/entities/unsaved-copy-decision";
import { unsavedCopyObjectKey } from "@/api/lib/files/unsaved-copy-object-key";
import type { AuthorizedMemberRole } from "@/api/lib/permission-authorization";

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
 * Whether the author may open the document at this moment. The access stays
 * held for the transaction, so a removal cannot slip in before the answer.
 */
const authorMayOpen = async (
  tx: Transaction,
  { organizationId, workspaceId, entityId, userId }: AuthorScope,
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
  if (access.type !== "held" || !access.workspaceIds.includes(workspaceId)) {
    return false;
  }
  const rows = await tx
    .select({ id: entities.id })
    .from(entities)
    .where(
      and(eq(entities.id, entityId), eq(entities.workspaceId, workspaceId)),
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
) => {
  if (!(await authorMayOpen(tx, scope))) {
    return [];
  }
  const copies = await tx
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
    .innerJoin(entities, eq(entities.id, unsavedDocumentCopies.entityId))
    .where(allOf(ownCopies(scope)))
    .orderBy(desc(unsavedDocumentCopies.keptAt), desc(unsavedDocumentCopies.id))
    .limit(MAX_UNSAVED_COPIES_PER_DOCUMENT);
  const entityVersionId = copies.at(0)?.currentVersionId;
  const main = entityVersionId
    ? await readDocumentFile(tx, {
        workspaceId: scope.workspaceId,
        entityVersionId,
      })
    : null;
  return copies.map(({ currentVersionId: _, ...copy }) => ({
    ...copy,
    isMainFile: main?.propertyId === copy.propertyId,
  }));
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

/** Every lost round means that another request of the same run got through. */
const MAX_ROUNDS = 10;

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
  for (let round = 0; round < MAX_ROUNDS; round += 1) {
    const held = await tx
      .select({ total: count() })
      .from(unsavedDocumentCopies)
      .where(allOf(ownCopies(scope)));
    const isFull =
      (held.at(0)?.total ?? panic("A count answered no row")) >=
      MAX_UNSAVED_COPIES_PER_DOCUMENT;
    if (!isFull) {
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
      if (inserted.length > 0) {
        await recordAuditEvent(tx, event);
        return KEEP_COPY_OUTCOME.kept;
      }
    }
    const rows = await tx
      .select({
        fileId: unsavedDocumentCopies.fileId,
        format: unsavedDocumentCopies.format,
        revision: unsavedDocumentCopies.revision,
      })
      .from(unsavedDocumentCopies)
      .where(allOf(ownRow))
      .limit(1);
    const current = rows.at(0);
    if (current === undefined) {
      if (isFull) {
        return KEEP_COPY_OUTCOME.tooMany;
      }
      const taken = await tx
        .select({ id: unsavedDocumentCopies.id })
        .from(unsavedDocumentCopies)
        .where(eq(unsavedDocumentCopies.id, copyId))
        .limit(1);
      if (taken.length > 0) {
        return KEEP_COPY_OUTCOME.foreign;
      }
      // It ended since the insert met it, and this state may be newer.
      continue;
    }
    if (current.revision >= copy.revision) {
      return KEEP_COPY_OUTCOME.alreadyKept;
    }
    // Replaces only the object just read: another request may have put its own
    // there meanwhile, and that one would never be removed.
    const replaced = await tx
      .update(unsavedDocumentCopies)
      .set({ ...copy, keptAt })
      .where(
        allOf([...ownRow, eq(unsavedDocumentCopies.fileId, current.fileId)]),
      )
      .returning({ id: unsavedDocumentCopies.id });
    if (replaced.length > 0) {
      await tx
        .insert(bufferObjectCleanupIntents)
        .values(orphanedObject({ ...current, organizationId, workspaceId }));
      await recordAuditEvent(tx, event);
      return KEEP_COPY_OUTCOME.kept;
    }
  }
  return panic("An unsaved copy never settled");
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
  if (!(await authorMayOpen(tx, scope, authority))) {
    return KEEP_COPY_OUTCOME.unavailable;
  }
  await lockActiveWorkspaceForBufferIntent({
    tx,
    workspaceId,
    organizationId,
    mode: "key share",
  });
  // A deletion of the document names its copies' objects under the document's
  // own lock, so none may appear between that and the end of its row.
  await withAggregateLock({
    tx,
    aggregate: "entity",
    id: { id: entityId, workspaceId },
    mode: "key share",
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
  // Another tab may replace this object between the read and the delete.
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
