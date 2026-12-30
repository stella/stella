import { panic, Result, TaggedError } from "better-result";
import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import {
  WORKSPACE_STATUS,
  workspaceAcceptsWrites,
} from "@stll/api-contract/workspace-status";
import { Temporal } from "@stll/time";

import { anyOf } from "@/api/db/predicates";
import type { SafeDb, SafeDbError } from "@/api/db/safe-db-types";
import {
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS,
  bufferObjectCleanupIntents,
  PENDING_UPLOAD_RECOVERABLE_STATUSES,
  pendingUploads,
  workspaces,
} from "@/api/db/schema";
import type { PendingUploadPurposeData } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { captureError } from "@/api/lib/analytics/capture";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";
import { objectNeededByEdit } from "@/api/lib/entities/retained-drafts";
import { createFileKey } from "@/api/lib/file-key";
import {
  type DeleteOrganizationFileError,
  deleteOrganizationFileWithSignal,
} from "@/api/lib/files/delete-organization-file";
import {
  insertWritingObjectCleanupIntents,
  lockOrganizationObjectIntentsForWriter,
} from "@/api/lib/files/object-cleanup-intent-fence";
import type { OrganizationFileUsageError } from "@/api/lib/files/organization-file-usage";
import { LIMITS } from "@/api/lib/limits";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { S3_OBJECT_WRITE_CERTAINTY } from "@/api/lib/s3";
import type { S3ObjectWriteCertainty } from "@/api/lib/s3";
import { withTimeout } from "@/api/lib/with-timeout";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";

export { lockOrganizationObjectIntentsForWriter } from "@/api/lib/files/object-cleanup-intent-fence";

type DeleteObject = (
  key: string,
  signal: AbortSignal,
) => Promise<
  | Result<
      void,
      | DeleteOrganizationFileError
      | LegalHoldActiveError
      | OrganizationFileUsageError
    >
  | undefined
>;

const BUFFER_INTENT_TTL_MS = 5 * 60 * 1000;
export const BUFFER_INTENT_STALE_MS = 60 * 1000;
const BUFFER_INTENT_HEARTBEAT_MS = 15 * 1000;
export const BUFFER_INTENT_DELETE_TIMEOUT_MS = 30 * 1000;
export const BUFFER_INTENT_WRITE_TIMEOUT_MS = 2 * 60 * 1000;
export const OBJECT_WRITE_RECOVERY_DELAY_MS = BUFFER_INTENT_WRITE_TIMEOUT_MS;
const BUFFER_CLEANUP_RETRY_MAX_EXPONENT = 14;
// A timed-out PUT is bounded to two minutes, but a provider may finish an
// accepted request after the client aborts. Eleven retry windows
// keep exact-key deletion active for more than a day before retirement.
export const BUFFER_INTENT_RECOVERY_RETIRE_AFTER_ATTEMPTS = 11;

export const OBJECT_INTENT_WORKSPACE_AVAILABILITY = {
  ACTIVE: "active",
  NOT_DELETING: "not-deleting",
} as const;

type ObjectIntentWorkspaceAvailability =
  (typeof OBJECT_INTENT_WORKSPACE_AVAILABILITY)[keyof typeof OBJECT_INTENT_WORKSPACE_AVAILABILITY];

export type BufferIntentPurpose = "entity_create" | "entity_version";

export type BufferIntent = {
  claimRequestId: string;
  id: SafeId<"pendingUpload">;
};

type BufferIntentPurposeData =
  | {
      purpose: "entity_create";
      purposeData: Extract<PendingUploadPurposeData, { type: "entity_create" }>;
    }
  | {
      purpose: "entity_version";
      purposeData: Extract<
        PendingUploadPurposeData,
        { type: "entity_version" }
      >;
    };

type ReserveBufferIntentOptions = BufferIntentPurposeData & {
  safeDb: SafeDb;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  userId: SafeId<"user">;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256Hex: string;
};

export const BUFFER_INTENT_TELEMETRY = {
  entity_create: {
    abandon: "buffer-entity-intent-abandon",
    heartbeat: "buffer-entity-intent-heartbeat",
    heartbeatUnhandled: "buffer-entity-intent-heartbeat-unhandled",
  },
  entity_version: {
    abandon: "buffer-version-intent-abandon",
    heartbeat: "buffer-version-intent-heartbeat",
    heartbeatUnhandled: "buffer-version-intent-heartbeat-unhandled",
  },
} as const satisfies Record<
  BufferIntentPurpose,
  {
    abandon: string;
    heartbeat: string;
    heartbeatUnhandled: string;
  }
>;

type BufferIntentTelemetryStages =
  (typeof BUFFER_INTENT_TELEMETRY)[BufferIntentPurpose];

type BufferIntentScope = {
  organizationId: SafeId<"organization">;
  purpose: BufferIntentPurpose;
  workspaceId: SafeId<"workspace">;
};

type RecoverableBufferIntent = PendingUploadPurposeData & {
  reservedFileId: string;
  type: BufferIntentPurpose;
};

type BufferIntentDeletionRow = Pick<
  typeof pendingUploads.$inferSelect,
  | "declaredMime"
  | "id"
  | "organizationId"
  | "purpose"
  | "purposeData"
  | "workspaceId"
>;

class BufferIntentWorkspaceUnavailableError extends TaggedError(
  "BufferIntentWorkspaceUnavailableError",
)<{ message: string }> {}

/**
 * Takes the error a scoped database handle answered with: the handle carries
 * what its transaction threw as the cause.
 */
export const isBufferIntentWorkspaceUnavailableError = ({ cause }: Error) =>
  BufferIntentWorkspaceUnavailableError.is(cause);

class BufferIntentOwnershipError extends TaggedError(
  "BufferIntentOwnershipError",
)<{
  message: string;
}> {}

type ActiveWorkspaceBufferIntentOptions = {
  tx: Transaction;
  workspaceId: SafeId<"workspace">;
} & (
  | { mode: "share" }
  | { mode: "key share" | "update"; organizationId: SafeId<"organization"> }
);

/**
 * Holds the matter open for writes until the transaction ends. Pick the mode
 * by what the transaction does next:
 *
 * - `share` only reserves an intent and locks nothing after it.
 * - `key share` locks a room or a document next. A matter leaves `active`
 *   only under its row's UPDATE lock, so this holds its status. SHARE would
 *   also wait for a version writer that records the matter's last activity
 *   while it holds that room.
 * - `update` publishes: it takes the lock before child locks, so it never
 *   upgrades one later in the transaction.
 */
export const lockActiveWorkspaceForBufferIntent = async (
  options: ActiveWorkspaceBufferIntentOptions,
): Promise<void> => {
  const { tx, workspaceId } = options;
  const rows =
    options.mode === "share"
      ? await tx
          .select({ status: workspaces.status })
          .from(workspaces)
          .where(eq(workspaces.id, workspaceId))
          .limit(1)
          .for("share")
      : (
          await withAggregateRowQuery({
            tx,
            aggregate: "workspace",
            id: { id: workspaceId, organizationId: options.organizationId },
            mode: options.mode,
            select: (lockTx) =>
              lockTx
                .select({
                  id: workspaces.id,
                  organizationId: workspaces.organizationId,
                  status: workspaces.status,
                })
                .from(workspaces),
          })
        ).rows;
  if (!workspaceAcceptsWrites(rows.at(0)?.status)) {
    throw new BufferIntentWorkspaceUnavailableError({
      message: "Workspace is not active",
    });
  }
};

type ObjectCleanupIntentScope = {
  chatThreadId?: SafeId<"chatThread">;
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  workspaceAvailability?: ObjectIntentWorkspaceAvailability;
  workspaceIds: SafeId<"workspace">[];
};

/**
 * Reserve exact-key recovery ownership for every object a non-upload writer
 * is about to PUT, in one transaction: one organization lock, one workspace
 * check and one insert however many objects there are. Answers each key's
 * intent ids.
 */
export const reserveObjectCleanupIntents = async ({
  chatThreadId,
  objectKeys,
  organizationId,
  safeDb,
  workspaceAvailability = OBJECT_INTENT_WORKSPACE_AVAILABILITY.ACTIVE,
  workspaceIds,
}: ObjectCleanupIntentScope & {
  objectKeys: readonly [string, ...string[]];
}): Promise<
  Result<ReadonlyMap<string, SafeId<"pendingUpload">[]>, SafeDbError>
> => {
  const uniqueWorkspaceIds = [...new Set(workspaceIds)].toSorted();
  const owners = uniqueWorkspaceIds.length === 0 ? [null] : uniqueWorkspaceIds;
  const intents = [...new Set(objectKeys)].flatMap((objectKey) =>
    owners.map((ownerWorkspaceId) => ({
      id: createSafeId<"pendingUpload">(),
      objectKey,
      ownerWorkspaceId,
    })),
  );
  const result = await safeDb(async (tx) => {
    await lockOrganizationObjectIntentsForWriter(tx, organizationId);

    if (uniqueWorkspaceIds.length > 0) {
      // Readers keep the shared matter lock they take today; publication
      // takes the matter's update lock first, through the aggregate owner.
      const lockedWorkspaces = await tx
        .select({ id: workspaces.id, status: workspaces.status })
        .from(workspaces)
        .where(
          and(
            eq(workspaces.organizationId, organizationId),
            inArray(workspaces.id, uniqueWorkspaceIds),
          ),
        )
        .orderBy(asc(workspaces.id))
        .limit(LIMITS.workspacesCount)
        .for("share");
      if (
        lockedWorkspaces.length !== uniqueWorkspaceIds.length ||
        lockedWorkspaces.some(({ status }) =>
          workspaceAvailability === OBJECT_INTENT_WORKSPACE_AVAILABILITY.ACTIVE
            ? !workspaceAcceptsWrites(status)
            : status === WORKSPACE_STATUS.deleting,
        )
      ) {
        throw new BufferIntentWorkspaceUnavailableError({
          message: "Workspace is not active",
        });
      }
    }
    await insertWritingObjectCleanupIntents(
      tx,
      intents.map(({ id, objectKey, ownerWorkspaceId }) => ({
        chatThreadId: chatThreadId ?? null,
        id,
        nextAttemptAt: new Date(
          Temporal.Now.instant().epochMilliseconds +
            OBJECT_WRITE_RECOVERY_DELAY_MS,
        ),
        objectKey,
        organizationId,
        workspaceId: ownerWorkspaceId,
      })),
    );
  });
  if (Result.isError(result)) {
    return Result.err(result.error);
  }
  const byKey = new Map<string, SafeId<"pendingUpload">[]>();
  for (const { id, objectKey } of intents) {
    const ids = byKey.get(objectKey);
    if (ids === undefined) {
      byKey.set(objectKey, [id]);
    } else {
      ids.push(id);
    }
  }
  return Result.ok(byKey);
};

/** Reserve exact-key recovery ownership before a non-upload writer calls PUT. */
export const reserveObjectCleanupIntentsForKey = async ({
  objectKey,
  ...scope
}: ObjectCleanupIntentScope & {
  objectKey: string;
}): Promise<Result<SafeId<"pendingUpload">[], SafeDbError>> => {
  const result = await reserveObjectCleanupIntents({
    ...scope,
    objectKeys: [objectKey],
  });
  return Result.isError(result)
    ? Result.err(result.error)
    : Result.ok(
        result.value.get(objectKey) ??
          panic("Object intents were reserved for another key"),
      );
};

export const reserveObjectCleanupIntent = async ({
  objectKey,
  organizationId,
  safeDb,
  workspaceId,
}: {
  objectKey: string;
  organizationId: SafeId<"organization">;
  safeDb: SafeDb;
  workspaceId: SafeId<"workspace">;
}): Promise<Result<SafeId<"pendingUpload">, SafeDbError>> => {
  const result = await reserveObjectCleanupIntentsForKey({
    objectKey,
    organizationId,
    safeDb,
    workspaceIds: [workspaceId],
  });
  return Result.isError(result)
    ? Result.err(result.error)
    : Result.ok(
        result.value.at(0) ?? panic("Object intent insert returned no row"),
      );
};

/** Keep recovery from deleting an exact key while its writer still owns PUT. */
export const lockObjectCleanupIntentsForWriter = async (
  tx: Transaction,
  intentIds: SafeId<"pendingUpload">[],
): Promise<void> => {
  const uniqueIntentIds = [...new Set(intentIds)];
  if (uniqueIntentIds.length === 0) {
    return;
  }
  const rows = await tx
    .select({
      id: bufferObjectCleanupIntents.id,
      status: bufferObjectCleanupIntents.status,
    })
    .from(bufferObjectCleanupIntents)
    .where(inArray(bufferObjectCleanupIntents.id, uniqueIntentIds))
    .for("update");
  if (
    rows.length !== uniqueIntentIds.length ||
    rows.some(
      ({ status }) => status !== BUFFER_OBJECT_CLEANUP_INTENT_STATUS.WRITING,
    )
  ) {
    throw new BufferIntentOwnershipError({
      message: "Object cleanup ownership was lost before publication",
    });
  }
};

export type ObjectWriterSettlement =
  "cleanup-required" | "cleanup-claimed" | "object-deleted" | "write-uncertain";

/** Claim cleanup before touching bytes: atomic publication retires this row. */
const claimObjectCleanupIntentForCleanup = async ({
  intentId,
  safeDb,
}: {
  intentId: SafeId<"pendingUpload">;
  safeDb: SafeDb;
}): Promise<Result<boolean, SafeDbError>> =>
  await safeDb(async (tx) => {
    const rows = await tx
      .select({ id: bufferObjectCleanupIntents.id })
      .from(bufferObjectCleanupIntents)
      .where(eq(bufferObjectCleanupIntents.id, intentId))
      .for("update");
    if (rows.length === 0) {
      return false;
    }
    await settleObjectCleanupIntentsAfterWriterInTransaction({
      tx,
      intentIds: [intentId],
      objectState: "cleanup-claimed",
    });
    return true;
  });

export const objectWriterSettlementAfterCleanup = ({
  cleanupSucceeded,
  writeState,
}: {
  cleanupSucceeded: boolean;
  writeState: S3ObjectWriteCertainty;
}): ObjectWriterSettlement => {
  if (writeState === S3_OBJECT_WRITE_CERTAINTY.UNCERTAIN) {
    return "write-uncertain";
  }
  return cleanupSucceeded ? "object-deleted" : "cleanup-required";
};

const UNRETIRED_OBJECT_WRITER_SETTLEMENT_STATUS = {
  "cleanup-required": BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
  "cleanup-claimed": BUFFER_OBJECT_CLEANUP_INTENT_STATUS.RECOVERING,
  "write-uncertain": BUFFER_OBJECT_CLEANUP_INTENT_STATUS.RECOVERING,
} as const satisfies Record<
  Exclude<ObjectWriterSettlement, "object-deleted">,
  (typeof BUFFER_OBJECT_CLEANUP_INTENT_STATUS)[keyof typeof BUFFER_OBJECT_CLEANUP_INTENT_STATUS]
>;

// Lifecycle teardown and stale-write recovery may preempt publication by
// moving a live writer to recovery. The authenticated writer still owns final
// settlement, but publication locking remains restricted to WRITING above.
const OBJECT_WRITER_SETTLEMENT_SOURCE_STATUSES = [
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS.WRITING,
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS.RECOVERING,
] as const;

const retireObjectCleanupIntents = async (
  tx: Transaction,
  ...conditions: [SQL, ...SQL[]]
) =>
  // audit: skip; crash-recovery ownership only, once the object is published or gone.
  await tx
    .delete(bufferObjectCleanupIntents)
    .where(and(...conditions))
    .returning({ id: bufferObjectCleanupIntents.id });

export const settleObjectCleanupIntentsAfterWriterInTransaction = async ({
  intentIds,
  objectState,
  tx,
}: {
  intentIds: SafeId<"pendingUpload">[];
  objectState: ObjectWriterSettlement;
  tx: Transaction;
}): Promise<void> => {
  const uniqueIntentIds = [...new Set(intentIds)];
  if (uniqueIntentIds.length === 0) {
    return;
  }
  if (objectState === "object-deleted") {
    const deleted = await retireObjectCleanupIntents(
      tx,
      inArray(bufferObjectCleanupIntents.id, uniqueIntentIds),
      inArray(
        bufferObjectCleanupIntents.status,
        OBJECT_WRITER_SETTLEMENT_SOURCE_STATUSES,
      ),
    );
    if (deleted.length !== uniqueIntentIds.length) {
      throw new BufferIntentOwnershipError({
        message: "Object cleanup settlement ownership was lost",
      });
    }
    return;
  }
  // audit: skip; exact-key cleanup still needs durable recovery, either because
  // deletion failed or because a timed-out PUT may still complete later.
  const stateUpdate = (() => {
    const status = UNRETIRED_OBJECT_WRITER_SETTLEMENT_STATUS[objectState];
    switch (objectState) {
      case "cleanup-claimed":
        return {
          attemptCount: 0,
          nextAttemptAt: new Date(
            Temporal.Now.instant().epochMilliseconds +
              OBJECT_WRITE_RECOVERY_DELAY_MS,
          ),
          status,
        };
      case "write-uncertain":
        return { attemptCount: 0, nextAttemptAt: new Date(), status };
      case "cleanup-required":
        return { status };
      default:
        objectState satisfies never;
        return panic("Unknown object writer settlement state");
    }
  })();
  const updated = await tx
    .update(bufferObjectCleanupIntents)
    .set(stateUpdate)
    .where(
      and(
        inArray(bufferObjectCleanupIntents.id, uniqueIntentIds),
        inArray(
          bufferObjectCleanupIntents.status,
          objectState === "cleanup-claimed"
            ? [
                ...OBJECT_WRITER_SETTLEMENT_SOURCE_STATUSES,
                BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
              ]
            : OBJECT_WRITER_SETTLEMENT_SOURCE_STATUSES,
        ),
      ),
    )
    .returning({ id: bufferObjectCleanupIntents.id });
  if (updated.length !== uniqueIntentIds.length) {
    throw new BufferIntentOwnershipError({
      message: "Object cleanup settlement ownership was lost",
    });
  }
};

/** Retire exact-key recovery ownership in the transaction that publishes it. */
export const retirePublishedObjectCleanupIntentsInTransaction = async ({
  intentIds,
  tx,
}: {
  intentIds: SafeId<"pendingUpload">[];
  tx: Transaction;
}): Promise<void> =>
  await settleObjectCleanupIntentsAfterWriterInTransaction({
    intentIds,
    objectState: "object-deleted",
    tx,
  });

/** Records of objects no upload can bring back: one removal settles them. */
const WRITER_FREE_STATUSES: ReadonlySet<
  (typeof bufferObjectCleanupIntents.$inferSelect)["status"]
> = new Set([
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS.REPLACED_DRAFT,
]);

/**
 * Retire the writer-free cleanup an object owed, once the object is gone. By
 * id: the request role may not read the keys or owners of these rows.
 */
export const retireOwedObjectDeletionsInTransaction = async ({
  intentIds,
  tx,
}: {
  intentIds: readonly SafeId<"pendingUpload">[];
  tx: Transaction;
}): Promise<void> => {
  await retireObjectCleanupIntents(
    tx,
    inArray(bufferObjectCleanupIntents.id, [...intentIds]),
    inArray(bufferObjectCleanupIntents.status, [...WRITER_FREE_STATUSES]),
  );
};

/** Settle recovery ownership after the original writer can no longer publish.
 * Successful exact-key deletion retires the proof only after a confirmed PUT.
 * A failed deletion becomes a writer-free orphan; an ambiguous PUT stays in
 * recovery through the late-write quarantine because it may still complete
 * after the writer returns. */
export const settleObjectCleanupIntentsAfterWriter = async ({
  intentIds,
  objectState,
  safeDb,
}: {
  intentIds: SafeId<"pendingUpload">[];
  objectState: ObjectWriterSettlement;
  safeDb: SafeDb;
}): Promise<Result<void, SafeDbError>> => {
  if (intentIds.length === 0) {
    return Result.ok(undefined);
  }
  return await safeDb(
    async (tx) =>
      await settleObjectCleanupIntentsAfterWriterInTransaction({
        intentIds,
        objectState,
        tx,
      }),
  );
};

/** Cleanup can only begin after publication has relinquished its row lock. */
export const cleanupObjectAfterWriter = async ({
  deleteObject,
  intentId,
  safeDb,
  writeState,
}: {
  deleteObject: () => Promise<boolean>;
  intentId: SafeId<"pendingUpload">;
  safeDb: SafeDb;
  writeState: S3ObjectWriteCertainty | "never-written";
}): Promise<Result<void, SafeDbError>> => {
  const claim = await claimObjectCleanupIntentForCleanup({ intentId, safeDb });
  if (Result.isError(claim)) {
    return Result.err(claim.error);
  }
  if (!claim.value) {
    return Result.ok(undefined);
  }
  const deleted = await Result.tryPromise(async () =>
    writeState === "never-written" ? true : await deleteObject(),
  );
  if (Result.isError(deleted)) {
    return Result.err(deleted.error);
  }
  return await settleObjectCleanupIntentsAfterWriter({
    intentIds: [intentId],
    objectState:
      writeState === "never-written"
        ? "object-deleted"
        : objectWriterSettlementAfterCleanup({
            cleanupSucceeded: deleted.value,
            writeState,
          }),
    safeDb,
  });
};

type ReleaseObjectCleanupIntentScope =
  | {
      organizationId: SafeId<"organization">;
      type: "organization";
    }
  | {
      organizationId: SafeId<"organization">;
      type: "workspace";
      workspaceId: SafeId<"workspace">;
    };

/** Transfer every in-flight exact key in a lifecycle scope to recovery. */
export const releaseObjectCleanupIntentsForLifecycle = async (
  tx: Transaction,
  scope: ReleaseObjectCleanupIntentScope,
): Promise<void> => {
  await tx
    .update(bufferObjectCleanupIntents)
    .set({
      attemptCount: 0,
      nextAttemptAt: new Date(),
      status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.RECOVERING,
    })
    .where(
      and(
        scope.type === "workspace"
          ? and(
              eq(
                bufferObjectCleanupIntents.organizationId,
                scope.organizationId,
              ),
              eq(bufferObjectCleanupIntents.workspaceId, scope.workspaceId),
            )
          : eq(bufferObjectCleanupIntents.organizationId, scope.organizationId),
        eq(
          bufferObjectCleanupIntents.status,
          BUFFER_OBJECT_CLEANUP_INTENT_STATUS.WRITING,
        ),
      ),
    );
};

/** Reserve the final object key before a trusted server-side writer publishes. */
export const reserveBufferIntent = async ({
  safeDb,
  organizationId,
  workspaceId,
  userId,
  purpose,
  purposeData,
  fileName,
  mimeType,
  sizeBytes,
  sha256Hex,
}: ReserveBufferIntentOptions): Promise<Result<BufferIntent, SafeDbError>> => {
  const id = createSafeId<"pendingUpload">();
  const claimRequestId = Bun.randomUUIDv7().slice(0, 64);
  const now = new Date();
  const reserved = await safeDb(async (tx) => {
    await lockActiveWorkspaceForBufferIntent({
      tx,
      workspaceId,
      mode: "share",
    });
    // audit: skip — crash-recovery intent; the durable entity mutation is
    // audited in the transaction that finalizes this row.
    const rows = await tx
      .insert(pendingUploads)
      .values({
        id,
        organizationId,
        workspaceId,
        userId,
        purpose,
        purposeData,
        declaredName: fileName,
        declaredMime: mimeType,
        declaredSize: sizeBytes,
        declaredSha256: sha256Hex,
        status: "scanning",
        claimedAt: now,
        claimedByRequestId: claimRequestId,
        expiresAt: new Date(now.getTime() + BUFFER_INTENT_TTL_MS),
        createdAt: now,
      })
      .returning({ id: pendingUploads.id });
    return rows.at(0)?.id ?? panic("Buffer intent insert returned no row");
  });
  return reserved.map((intentId) => ({ id: intentId, claimRequestId }));
};

/** Close a recoverable intent only after its exact object key was deleted. */
export const abandonBufferIntent = async ({
  safeDb,
  intent,
  reason,
  telemetry,
}: {
  safeDb: SafeDb;
  intent: BufferIntent;
  reason: string;
  telemetry: BufferIntentTelemetryStages;
}): Promise<void> => {
  const abandoned = await safeDb(async (tx) => {
    // audit: skip — failed intent bookkeeping; no durable entity mutation.
    // The writer reaches this only after its PUT settled and deletion of its
    // exact reserved key succeeded, even if a reconciler replaced its lease.
    await tx
      .update(pendingUploads)
      .set({
        finalizedAt: new Date(),
        rejectReason: reason,
        status: "rejected",
      })
      .where(
        and(
          eq(pendingUploads.id, intent.id),
          inArray(pendingUploads.status, PENDING_UPLOAD_RECOVERABLE_STATUSES),
        ),
      );
    await tx
      .delete(bufferObjectCleanupIntents)
      .where(eq(bufferObjectCleanupIntents.id, intent.id));
  });
  if (Result.isError(abandoned)) {
    captureError(
      abandoned.error,
      handlerErrorContext(`bufferIntent.${telemetry.abandon}`, {
        pendingUploadId: intent.id,
        stage: telemetry.abandon,
      }),
    );
  }
};

/** Renew one writer's recovery lease until its storage/DB work settles. */
export const startBufferIntentHeartbeat = ({
  safeDb,
  intent,
  telemetry,
}: {
  safeDb: SafeDb;
  intent: BufferIntent;
  telemetry: BufferIntentTelemetryStages;
}): (() => Promise<void>) => {
  let heartbeatPromise: Promise<void> | null = null;
  let stopped = false;
  const heartbeat = async (): Promise<void> => {
    try {
      const renewed = await safeDb(async (tx) => {
        // audit: skip — live crash-recovery lease bookkeeping only.
        await tx
          .update(pendingUploads)
          .set({ claimedAt: new Date() })
          .where(
            and(
              eq(pendingUploads.id, intent.id),
              eq(pendingUploads.status, "scanning"),
              eq(pendingUploads.claimedByRequestId, intent.claimRequestId),
            ),
          );
      });
      if (Result.isError(renewed)) {
        captureError(
          renewed.error,
          handlerErrorContext(`bufferIntent.${telemetry.heartbeat}`, {
            pendingUploadId: intent.id,
            stage: telemetry.heartbeat,
          }),
        );
      }
    } catch (error) {
      captureError(
        error,
        handlerErrorContext(`bufferIntent.${telemetry.heartbeatUnhandled}`, {
          pendingUploadId: intent.id,
          stage: telemetry.heartbeatUnhandled,
        }),
      );
    } finally {
      heartbeatPromise = null;
    }
  };
  const triggerHeartbeat = (): void => {
    if (heartbeatPromise !== null || stopped) {
      return;
    }
    heartbeatPromise = heartbeat();
  };
  const timer = setInterval(triggerHeartbeat, BUFFER_INTENT_HEARTBEAT_MS);
  timer.unref();

  return async () => {
    stopped = true;
    clearInterval(timer);
    await heartbeatPromise;
  };
};

const isRecoverableBufferIntent = (
  value: PendingUploadPurposeData,
  purpose: BufferIntentPurpose,
): value is RecoverableBufferIntent =>
  value.type === purpose &&
  "reservedFileId" in value &&
  typeof value.reservedFileId === "string" &&
  value.reservedFileId.length > 0;

const rejectionReason = (purpose: BufferIntentPurpose): string =>
  purpose === "entity_create"
    ? "Reconciled abandoned server-generated entity bytes"
    : "Reconciled abandoned server-generated version bytes";

const isBufferIntentPurpose = (
  purpose: string,
): purpose is BufferIntentPurpose =>
  purpose === "entity_create" || purpose === "entity_version";

export const bufferIntentObjectKey = (
  row: BufferIntentDeletionRow,
): string | null => {
  if (
    !isBufferIntentPurpose(row.purpose) ||
    !isRecoverableBufferIntent(row.purposeData, row.purpose)
  ) {
    return null;
  }
  return createFileKey({
    organizationId: row.organizationId,
    workspaceId: row.workspaceId,
    fileId: row.purposeData.reservedFileId,
    mimeType: row.declaredMime,
  });
};

/**
 * Transfer final-key cleanup ownership before lifecycle cascades remove the
 * pending-upload row. The tombstone has no user/workspace foreign keys, so a
 * dead writer can never erase the last durable recovery record.
 */
export const preserveBufferObjectCleanupIntents = async (
  tx: Transaction,
  rows: BufferIntentDeletionRow[],
): Promise<void> => {
  const values = rows.flatMap((row) => {
    const objectKey = bufferIntentObjectKey(row);
    if (objectKey === null) {
      return [];
    }
    return [
      {
        id: row.id,
        organizationId: row.organizationId,
        workspaceId: row.workspaceId,
        objectKey,
        status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.RECOVERING,
      },
    ];
  });
  if (values.length === 0) {
    return;
  }
  // audit: skip — storage recovery ownership transfer only.
  await tx
    .insert(bufferObjectCleanupIntents)
    .values(values)
    .onConflictDoNothing();
};

const reconcileStaleBufferIntentBatch = async ({
  safeDb,
  scope,
  limit,
  signal,
  deleteObject = deleteOrganizationFileWithSignal,
}: {
  safeDb: SafeDb;
  scope?: BufferIntentScope | undefined;
  limit: number;
  signal?: AbortSignal | undefined;
  deleteObject?: DeleteObject;
}): Promise<number> => {
  signal?.throwIfAborted();
  const reconcileClaimId = Bun.randomUUIDv7().slice(0, 64);
  const timeoutSeconds = Math.floor(BUFFER_INTENT_STALE_MS / 1000);
  const ownershipPredicate =
    scope === undefined
      ? sql`${pendingUploads.purpose} IN ('entity_create', 'entity_version')`
      : sql`${pendingUploads.organizationId} = ${scope.organizationId}
          AND ${pendingUploads.workspaceId} = ${scope.workspaceId}
          AND ${pendingUploads.purpose} = ${scope.purpose}`;
  const claimedResult = await safeDb(async (tx) => {
    // due-rows: the same transaction sets a fresh claim time on every row
    const staleRows = await tx
      .select({
        declaredMime: pendingUploads.declaredMime,
        id: pendingUploads.id,
        organizationId: pendingUploads.organizationId,
        purpose: pendingUploads.purpose,
        purposeData: pendingUploads.purposeData,
        workspaceId: pendingUploads.workspaceId,
      })
      .from(pendingUploads)
      .where(
        and(
          ownershipPredicate,
          sql`${pendingUploads.purposeData}->>'reservedFileId' IS NOT NULL`,
          inArray(pendingUploads.status, PENDING_UPLOAD_RECOVERABLE_STATUSES),
          sql`${pendingUploads.claimedAt} < NOW() - ${timeoutSeconds} * interval '1 second'`,
        ),
      )
      .orderBy(asc(pendingUploads.claimedAt), asc(pendingUploads.id))
      .limit(limit)
      .for("update", { skipLocked: true });

    if (staleRows.length === 0) {
      return [];
    }

    const ids = staleRows.map((row) => row.id);
    // audit: skip — crash-recovery claim bookkeeping; no entity changes.
    await tx
      .update(pendingUploads)
      .set({
        claimedAt: new Date(),
        claimedByRequestId: reconcileClaimId,
        status: "scanning",
      })
      .where(
        and(
          inArray(pendingUploads.id, ids),
          inArray(pendingUploads.status, PENDING_UPLOAD_RECOVERABLE_STATUSES),
        ),
      );
    return staleRows;
  });
  if (Result.isError(claimedResult)) {
    throw claimedResult.error;
  }

  const cleanupResults = await Promise.all(
    claimedResult.value.map(async (row) => {
      if (
        !isBufferIntentPurpose(row.purpose) ||
        !isRecoverableBufferIntent(row.purposeData, row.purpose)
      ) {
        return { type: "skip" } as const;
      }
      const objectKey = createFileKey({
        organizationId: row.organizationId,
        workspaceId: row.workspaceId,
        fileId: row.purposeData.reservedFileId,
        mimeType: row.declaredMime,
      });
      const cleanup = await Result.tryPromise({
        try: async () =>
          await withTimeout(
            async (operationSignal) =>
              await deleteObject(objectKey, operationSignal),
            {
              label: "buffer-intent-reconciliation.delete",
              signal,
              timeoutMs: BUFFER_INTENT_DELETE_TIMEOUT_MS,
            },
          ),
        catch: (cause) => cause,
      });
      const deleted = Result.flatten(
        cleanup.map((value) => value ?? Result.ok(undefined)),
      );
      if (Result.isError(deleted)) {
        if (!signal?.aborted) {
          captureError(
            deleted.error,
            handlerErrorContext(
              `bufferIntent.reconcilePendingCleanup.${row.purpose}`,
              {
                objectKey,
                pendingUploadId: row.id,
                stage: `buffer-${row.purpose}-intent-reconcile`,
              },
            ),
          );
        }
        return { type: "failed", error: deleted.error } as const;
      }
      return { type: "cleaned", id: row.id } as const;
    }),
  );
  signal?.throwIfAborted();
  const cleanedIds = cleanupResults.flatMap((outcome) =>
    outcome.type === "cleaned" ? [outcome.id] : [],
  );
  if (cleanedIds.length === 0) {
    return claimedResult.value.length;
  }

  const retainedCleanup = await safeDb(async (tx) => {
    // audit: skip — durable crash-recovery retry bookkeeping; no entity changes.
    // A reclaimed writer may still publish after this delete. Keep the row
    // recoverable so later sweeps delete any late object publication. A writer
    // that eventually settles can terminalize the row after its own confirmed
    // cleanup.
    await tx
      .update(pendingUploads)
      .set({
        claimedAt: new Date(),
        rejectReason: sql<string>`CASE
          WHEN ${pendingUploads.purpose} = 'entity_create'
            THEN ${rejectionReason("entity_create")}
          ELSE ${rejectionReason("entity_version")}
        END`,
        status: "failed",
      })
      .where(
        and(
          inArray(pendingUploads.id, cleanedIds),
          eq(pendingUploads.status, "scanning"),
          eq(pendingUploads.claimedByRequestId, reconcileClaimId),
        ),
      );
  });
  if (Result.isError(retainedCleanup)) {
    captureError(
      retainedCleanup.error,
      handlerErrorContext(
        "lib.reconcileStaleBufferIntentBatch.retainedCleanup_error",
        {
          pendingUploadIds: cleanedIds.join(","),
          stage: "buffer-intent-reconcile-retain",
        },
      ),
    );
  }
  return claimedResult.value.length;
};

/**
 * Retry exact-key cleanup with exponential backoff. Writer-free orphan rows
 * retire after confirmed deletion. Recovery rows survive a full late-write
 * quarantine, then retire only after one final confirmed deletion. An object an
 * edit still needs is left alone until the edit no longer does.
 */
export const reconcileBufferObjectCleanupIntents = async ({
  safeDb,
  limit,
  signal,
  deleteObject = deleteOrganizationFileWithSignal,
}: {
  safeDb: SafeDb;
  limit: number;
  signal?: AbortSignal | undefined;
  deleteObject?: DeleteObject;
}): Promise<number> => {
  if (limit === 0) {
    return 0;
  }
  signal?.throwIfAborted();
  const claimedResult = await safeDb(async (tx) => {
    const rows = await tx
      .select({
        attemptCount: bufferObjectCleanupIntents.attemptCount,
        id: bufferObjectCleanupIntents.id,
        objectKey: bufferObjectCleanupIntents.objectKey,
        status: bufferObjectCleanupIntents.status,
      })
      .from(bufferObjectCleanupIntents)
      .where(lte(bufferObjectCleanupIntents.nextAttemptAt, new Date()))
      .orderBy(
        asc(bufferObjectCleanupIntents.nextAttemptAt),
        asc(bufferObjectCleanupIntents.id),
      )
      .limit(limit)
      .for("update", { skipLocked: true });
    if (rows.length === 0) {
      return [];
    }
    const ids = rows.map(({ id }) => id);
    // audit: skip — bounded durable cleanup retry bookkeeping only.
    const claimed = await tx
      .update(bufferObjectCleanupIntents)
      .set({
        attemptCount: sql`${bufferObjectCleanupIntents.attemptCount} + 1`,
        nextAttemptAt: sql`NOW() + LEAST(
          POWER(2, LEAST(
            ${bufferObjectCleanupIntents.attemptCount},
            ${BUFFER_CLEANUP_RETRY_MAX_EXPONENT}::integer
          )) * interval '1 minute',
          interval '24 hours'
        )`,
        status: sql`CASE
          WHEN ${bufferObjectCleanupIntents.status} = ${BUFFER_OBJECT_CLEANUP_INTENT_STATUS.WRITING}
            THEN ${BUFFER_OBJECT_CLEANUP_INTENT_STATUS.RECOVERING}
          ELSE ${bufferObjectCleanupIntents.status}
        END`,
      })
      .where(inArray(bufferObjectCleanupIntents.id, ids))
      // Asked under the claim: an intent is retired in the transaction that
      // names its object, and only while no cleanup has claimed it.
      .returning({
        id: bufferObjectCleanupIntents.id,
        isNeeded: objectNeededByEdit(bufferObjectCleanupIntents),
      });
    const needed = new Set(
      claimed.flatMap(({ id, isNeeded }) => (isNeeded ? [id] : [])),
    );
    return rows.map((row) => ({ ...row, isNeeded: needed.has(row.id) }));
  });
  if (Result.isError(claimedResult)) {
    throw claimedResult.error;
  }

  const cleanupResults = await Promise.all(
    claimedResult.value.map(async (row) => {
      // The removal stays owed, like one a hold delays.
      if (row.isNeeded) {
        return { type: "keep" } as const;
      }
      const cleanup = await Result.tryPromise({
        try: async () =>
          await withTimeout(
            async (operationSignal) =>
              await deleteObject(row.objectKey, operationSignal),
            {
              label: "buffer-object-cleanup.delete",
              signal,
              timeoutMs: BUFFER_INTENT_DELETE_TIMEOUT_MS,
            },
          ),
        catch: (cause) => cause,
      });
      const deleted = Result.flatten(
        cleanup.map((value) => value ?? Result.ok(undefined)),
      );
      if (Result.isError(deleted)) {
        // A hold only delays the cleanup, which stays owed.
        if (!signal?.aborted && !LegalHoldActiveError.is(deleted.error)) {
          captureError(
            deleted.error,
            handlerErrorContext("bufferIntent.reconcileObjectCleanup", {
              pendingUploadId: row.id,
              stage: "buffer-object-cleanup-reconcile",
            }),
          );
        }
        return { type: "failed", error: deleted.error } as const;
      }
      if (
        WRITER_FREE_STATUSES.has(row.status) ||
        (row.status === BUFFER_OBJECT_CLEANUP_INTENT_STATUS.RECOVERING &&
          row.attemptCount >= BUFFER_INTENT_RECOVERY_RETIRE_AFTER_ATTEMPTS)
      ) {
        return { type: "retire", row } as const;
      }
      return { type: "keep" } as const;
    }),
  );
  signal?.throwIfAborted();
  // The claim increments the attempt before storage I/O. A writer can
  // restart recovery at count zero while that deletion is in flight.
  const retirements = cleanupResults.flatMap((outcome) => {
    if (outcome.type !== "retire") {
      return [];
    }
    const { id, status, attemptCount } = outcome.row;
    return [
      and(
        eq(bufferObjectCleanupIntents.id, id),
        eq(bufferObjectCleanupIntents.status, status),
        eq(bufferObjectCleanupIntents.attemptCount, attemptCount + 1),
      ),
    ];
  });
  if (retirements.length > 0) {
    const retired = await safeDb(async (tx) => {
      // audit: skip; terminal cleanup bookkeeping after exact-key deletion.
      await tx.delete(bufferObjectCleanupIntents).where(anyOf(retirements));
    });
    if (Result.isError(retired)) {
      throw retired.error;
    }
  }
  return claimedResult.value.length;
};

/**
 * Fair global scheduler entrypoint. It claims the oldest stale rows directly,
 * rather than rediscovering a fixed prefix of tenant scopes. Every attempted
 * cleanup advances `claimedAt`, so a persistently failing object rotates behind
 * older untouched rows and cannot starve the rest of the table.
 */
export const reconcileStaleBufferIntentsGlobally = async ({
  safeDb,
  limit,
  signal,
  deleteObject = deleteOrganizationFileWithSignal,
}: {
  safeDb: SafeDb;
  limit: number;
  signal?: AbortSignal | undefined;
  deleteObject?: DeleteObject;
}): Promise<number> => {
  const pendingLimit = Math.ceil(limit / 2);
  const transferredLimit = Math.floor(limit / 2);
  const [pendingCount, transferredCount] = await Promise.all([
    reconcileStaleBufferIntentBatch({
      safeDb,
      limit: pendingLimit,
      signal,
      deleteObject,
    }),
    reconcileBufferObjectCleanupIntents({
      safeDb,
      limit: transferredLimit,
      signal,
      deleteObject,
    }),
  ]);
  return pendingCount + transferredCount;
};
