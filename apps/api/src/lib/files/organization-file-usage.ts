import { Panic, panic, Result } from "better-result";
import { and, asc, eq, inArray, sql } from "drizzle-orm";

import { compareCodeUnit } from "@stll/collation";
import { declareFingerprintFields } from "@stll/errors";
import { sha256Hex as hashSha256Hex } from "@stll/sha256/bun";
import { Temporal } from "@stll/time";

import {
  organizationFileObjects,
  organizationFileUsage,
  workspaces,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { envBase } from "@/api/env-base";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockOrganizationFileCounters,
  withAggregateParentBatch,
  withAggregateTransaction,
} from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { reserveOrganizationFileObjectTransitions } from "@/api/lib/db/file-object-transitions";
import type { MaintenanceDb } from "@/api/lib/db/maintenance-db";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import type { HandlerErrorCode } from "@/api/lib/errors/tagged-errors";
import {
  insertWritingObjectCleanupIntents,
  lockOrganizationObjectIntentsForWriter,
  PREPUBLICATION_COPY_INTENT_LEASE_MS,
} from "@/api/lib/files/object-cleanup-intent-fence";
import {
  ownerObjectEvidence,
  type ReservedObjectEvidence,
  tenantObjectEvidence,
} from "@/api/lib/files/reserved-object-evidence";
import {
  authorizeOperation,
  snapshotOperationInput,
} from "@/api/lib/proofs/checked-transaction";
import type { CheckedOperationContext } from "@/api/lib/proofs/checked-transaction";
import { brandPersistedOrganizationId } from "@/api/lib/safe-id-boundaries";
import { isRecord } from "@/api/lib/type-guards";
import {
  lockAssignmentCapacities,
  lockAssignmentCapacity,
} from "@/api/lib/usage/assignment-capacity";

type OrganizationFileUsageErrorProps = {
  message: string;
  reason:
    | "capacity_exceeded"
    | "destination_unavailable"
    | "key_conflict"
    | "reservation_busy"
    | "storage_unavailable";
  cause?: unknown;
};

const ORGANIZATION_FILE_USAGE_CODE = {
  capacity_exceeded: "FILE_USAGE_CAPACITY_EXCEEDED",
  destination_unavailable: "FILE_USAGE_DESTINATION_UNAVAILABLE",
  key_conflict: "FILE_USAGE_KEY_CONFLICT",
  reservation_busy: "FILE_USAGE_RESERVATION_BUSY",
  storage_unavailable: "FILE_USAGE_STORAGE_UNAVAILABLE",
} as const satisfies Record<
  OrganizationFileUsageErrorProps["reason"],
  HandlerErrorCode
>;

type OrganizationFileUsageErrorCode =
  (typeof ORGANIZATION_FILE_USAGE_CODE)[OrganizationFileUsageErrorProps["reason"]];

/** Client status for a ledger outcome: full capacity is 413, contention 409. */
export const organizationFileUsageResponseStatus = (
  reason: OrganizationFileUsageErrorProps["reason"],
): 409 | 413 | 503 => {
  switch (reason) {
    case "capacity_exceeded":
      return 413;
    case "destination_unavailable":
    case "key_conflict":
    case "reservation_busy":
      return 409;
    case "storage_unavailable":
      return 503;
    default:
      reason satisfies never;
      return panic("Unhandled organization file usage reason");
  }
};

export class OrganizationFileUsageError extends HandlerError<409 | 413 | 503> {
  declare code: OrganizationFileUsageErrorCode;
  static {
    declareFingerprintFields(this, ["reason"]);
  }

  readonly reason: OrganizationFileUsageErrorProps["reason"];

  constructor({ message, reason, cause }: OrganizationFileUsageErrorProps) {
    super({
      message,
      status: organizationFileUsageResponseStatus(reason),
      code: ORGANIZATION_FILE_USAGE_CODE[reason],
      cause,
    });
    this.name = "OrganizationFileUsageError";
    this.reason = reason;
  }
}

export const organizationFileUsageHandlerError = (
  error: OrganizationFileUsageError,
): HandlerError<409 | 413 | 503> =>
  new HandlerError({
    status: organizationFileUsageResponseStatus(error.reason),
    code: error.code,
    message: error.message,
    cause: error,
  });

const storageCapacityRow = (row: unknown): [string, bigint | null] => {
  if (
    !isRecord(row) ||
    typeof row["organizationId"] !== "string" ||
    (row["capacity"] !== null && typeof row["capacity"] !== "string")
  ) {
    return panic("Organization storage capacity row is malformed");
  }
  return [
    row["organizationId"],
    row["capacity"] === null ? null : BigInt(row["capacity"]),
  ];
};

/**
 * The organization's storage capacity in bytes, or null when nothing bounds
 * it: the `organization_storage_capacity` database function, which reads the
 * effective policy (a live entitlement's, or the free floor).
 */
const readOrganizationStorageCapacity = async (
  tx: Pick<Transaction, "execute">,
  organizationId: SafeId<"organization">,
): Promise<bigint | null> => {
  const rows = executedRows(
    await tx.execute(
      sql`select ${organizationId} as "organizationId", organization_storage_capacity(${organizationId})::text as capacity`,
    ),
  );
  const [, capacity] = storageCapacityRow(
    rows.at(0) ?? panic("Organization storage capacity row is missing"),
  );
  return capacity;
};

const positiveDifference = (next: bigint, current: bigint): bigint =>
  next > current ? next - current : 0n;

const reservedContribution = (
  object: Pick<
    typeof organizationFileObjects.$inferSelect,
    "status" | "sizeBytes" | "pendingSizeBytes"
  >,
): bigint => {
  if (object.status === "reserved") {
    return object.sizeBytes;
  }
  return object.pendingSizeBytes === null
    ? 0n
    : positiveDifference(object.pendingSizeBytes, object.sizeBytes);
};

export type FileUsageInput = {
  organizationId: SafeId<"organization">;
  objectKey: string;
  sizeBytes: number;
  contentSha256Hex?: string | undefined;
  /**
   * `recorded` counts the bytes and never refuses them for a full plan: text
   * that would otherwise be lost. Everything else is held to the capacity.
   */
  capacity?: "enforced" | "recorded" | undefined;
};

type PrepublicationWorkspaceScope = {
  id: SafeId<"workspace">;
  state: "active" | "pending-publication";
};

export type PrepublicationCopyCleanupScope =
  | {
      type: "organization";
      chatThreadId?: SafeId<"chatThread"> | undefined;
      writerUserId?: SafeId<"user"> | undefined;
    }
  | {
      type: "workspaces";
      chatThreadId?: SafeId<"chatThread"> | undefined;
      writerUserId?: SafeId<"user"> | undefined;
      workspaces: readonly PrepublicationWorkspaceScope[];
    };

type PrepublicationFileUsageInput = FileUsageInput & {
  cleanupScope: PrepublicationCopyCleanupScope;
};

export type CheckedFileWrite<Content> = Pick<
  FileUsageInput,
  "objectKey" | "sizeBytes"
> & {
  content: Content;
};

export type CheckedFileCopy<Source> = Pick<
  FileUsageInput,
  "objectKey" | "sizeBytes"
> & {
  source: Source;
};

type CheckedStorageOperation<T, Checked> = {
  checked: Checked;
  execute: (checked: Checked) => Promise<T>;
};

/** Storage callbacks only receive values from the snapshot that passed reservation. */
export const runCheckedStorageOperation = async <T, Checked>({
  checked,
  execute,
}: CheckedStorageOperation<T, Checked>) => await execute(checked);

export type FileUsageReservation =
  | { status: "disabled" }
  | { status: "already_committed" }
  | {
      status: "reserved";
      organizationId: SafeId<"organization">;
      objectKey: string;
      writeId: string;
    };

const storageUnavailable = (cause: unknown) => {
  if (Panic.is(cause)) {
    return panic("Organization file invariant failed", cause);
  }
  return new OrganizationFileUsageError({
    message: "Organization file usage is unavailable",
    reason: "storage_unavailable",
    cause,
  });
};

type FileUsageDb = Pick<MaintenanceDb, "transaction">;

// File objects can outlive their matter and are also written by background
// workers. Load the dedicated owner transaction only while enforcement runs.
const fileUsageDb = async (): Promise<FileUsageDb> => {
  const { openOrganizationFileUsageDb } =
    await import("@/api/lib/db/maintenance-db");
  return openOrganizationFileUsageDb();
};

const FILE_RESERVATION_RECOVERY_DELAY_MS = 5 * 60_000;
export const FILE_RESERVATION_ABANDON_DELAY_MS = 60 * 60_000;
const S3_LAST_MODIFIED_PRECISION_MS = 1000;

type LockOrganizationFileLedgerOptions = {
  objectKey: string;
  organizationId: SafeId<"organization">;
  tx: Transaction;
};

/**
 * Lock the counter, then the organization ledger, before reading one object's
 * accounting state. The counter lock also excludes the previous release's
 * writers (see `lockOrganizationFileCounters`).
 */
const lockOrganizationFileLedger = async ({
  objectKey,
  organizationId,
  tx,
}: LockOrganizationFileLedgerOptions) => {
  // audit: skip - the counter row is itself storage accounting state.
  await tx
    .insert(organizationFileUsage)
    .values({ organizationId })
    .onConflictDoNothing();
  const [counter] = await lockOrganizationFileCounters({
    organizationIds: [organizationId],
    tx,
  });
  if (!counter) {
    return panic("Organization file counter disappeared after upsert");
  }
  const locked = await withAggregateParentBatch({
    mode: "update",
    organizationIds: [organizationId],
    tx,
  });
  if (!locked.organizationIds.has(organizationId)) {
    return panic("Organization disappeared while locking file usage");
  }
  const existing = await tx
    .select({
      organizationId: organizationFileObjects.organizationId,
      sizeBytes: organizationFileObjects.sizeBytes,
      pendingSizeBytes: organizationFileObjects.pendingSizeBytes,
      status: organizationFileObjects.status,
      writeId: organizationFileObjects.writeId,
    })
    .from(organizationFileObjects)
    .where(eq(organizationFileObjects.objectKey, objectKey))
    .limit(1)
    .then((rows) => rows.at(0));
  return { counter, existing };
};

/** The organization row is the lock for every object and byte transition. */
export const reserveOrganizationFileBytes = async (
  {
    organizationId,
    objectKey,
    sizeBytes,
    contentSha256Hex,
    capacity = "enforced",
  }: FileUsageInput,
  db?: FileUsageDb,
  evidence: ReservedObjectEvidence = ownerObjectEvidence,
): Promise<Result<FileUsageReservation, OrganizationFileUsageError>> => {
  if (!envBase.FEATURE_FILE_USAGE_LIMITS) {
    return Result.ok({ status: "disabled" } as const);
  }
  if (
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 0 ||
    !objectKey ||
    (contentSha256Hex !== undefined && !/^[\da-f]{64}$/u.test(contentSha256Hex))
  ) {
    return panic("Invalid organization file reservation");
  }
  const writeId = Bun.randomUUIDv7();
  const reservationStartedAt = new Date();
  const reserved = await Result.tryPromise({
    try: async () =>
      await withAggregateTransaction(
        db ?? (await fileUsageDb()),
        async (tx) => {
          // Serialize with seat designation, which changes the capacity read
          // below.
          await lockAssignmentCapacity(tx, organizationId);
          const { counter, existing } = await lockOrganizationFileLedger({
            objectKey,
            organizationId,
            tx,
          });
          if (existing) {
            if (existing.organizationId !== organizationId) {
              return { status: "key_conflict" as const };
            }
            if (
              existing.status === "reserved" ||
              existing.pendingSizeBytes !== null
            ) {
              return { status: "reservation_busy" as const };
            }
          }

          const additionalBytes = existing
            ? positiveDifference(BigInt(sizeBytes), existing.sizeBytes)
            : BigInt(sizeBytes);

          const cap =
            capacity === "recorded"
              ? null
              : await readOrganizationStorageCapacity(tx, organizationId);
          if (cap !== null) {
            const nextBytes =
              counter.committedBytes + counter.reservedBytes + additionalBytes;
            const doesNotGrowExisting =
              existing && BigInt(sizeBytes) <= existing.sizeBytes;
            if (nextBytes > cap && !doesNotGrowExisting) {
              return { status: "capacity_exceeded" as const };
            }
          }
          if (
            existing?.sizeBytes === BigInt(sizeBytes) &&
            contentSha256Hex === undefined
          ) {
            return { status: "already_committed" as const };
          }

          if (existing) {
            await tx
              .update(organizationFileObjects)
              .set({
                pendingSizeBytes: BigInt(sizeBytes),
                writeId,
                expectedSha256Hex: contentSha256Hex ?? null,
                reservationStartedAt,
                // A committed object without a pending write is active with
                // no attempts (the lifecycle check), so only the retry time
                // moves with the new write.
                reconcileAfter: new Date(
                  reservationStartedAt.getTime() +
                    FILE_RESERVATION_ABANDON_DELAY_MS,
                ),
                updatedAt: new Date(),
              })
              .where(eq(organizationFileObjects.objectKey, objectKey));
          } else {
            await tx.insert(organizationFileObjects).values({
              organizationId,
              objectKey,
              sizeBytes: BigInt(sizeBytes),
              status: "reserved",
              writeId,
              expectedSha256Hex: contentSha256Hex ?? null,
              reservationStartedAt,
              reconcileAfter: new Date(
                reservationStartedAt.getTime() +
                  FILE_RESERVATION_ABANDON_DELAY_MS,
              ),
            });
          }
          await tx
            .update(organizationFileUsage)
            .set({
              reservedBytes: sql`${organizationFileUsage.reservedBytes} + ${additionalBytes.toString()}::bigint`,
              updatedAt: new Date(),
            })
            .where(eq(organizationFileUsage.organizationId, organizationId));
          return {
            status: "reserved" as const,
            organizationId,
            objectKey,
            writeId,
          };
        },
      ),
    catch: storageUnavailable,
  });
  if (Result.isError(reserved)) {
    return Result.err(reserved.error);
  }
  switch (reserved.value.status) {
    case "reserved":
    case "already_committed":
      return Result.ok(reserved.value);
    case "key_conflict":
      return Result.err(
        new OrganizationFileUsageError({
          message: "File key already belongs to another write",
          reason: "key_conflict",
        }),
      );
    case "reservation_busy": {
      const recovered = await recoverOrganizationFileReservations(
        [{ organizationId, objectKey }],
        db,
        evidence,
      );
      if (Result.isError(recovered)) {
        return Result.err(recovered.error);
      }
      if (recovered.value) {
        return await reserveOrganizationFileBytes(
          { organizationId, objectKey, sizeBytes, contentSha256Hex, capacity },
          db,
          evidence,
        );
      }
      return Result.err(
        new OrganizationFileUsageError({
          message: "File write is already in progress",
          reason: "reservation_busy",
        }),
      );
    }
    case "capacity_exceeded":
      return Result.err(
        new OrganizationFileUsageError({
          message: "Organization file capacity exceeded",
          reason: "capacity_exceeded",
        }),
      );
    default:
      reserved.value satisfies never;
      return panic("Unhandled file reservation result");
  }
};

export const commitOrganizationFileBytes = async (
  reservation: FileUsageReservation,
  db?: FileUsageDb,
) => {
  const committed = await commitOrganizationFilesBytes([reservation], db);
  if (Result.isError(committed)) {
    return Result.err(committed.error);
  }
  return committed.value.busyObjectKeys.length === 0
    ? Result.ok(undefined)
    : Result.err(batchUsageError("reservation_busy"));
};

export const releaseOrganizationFileBytes = async (
  reservation: FileUsageReservation,
  db?: FileUsageDb,
) => await releaseOrganizationFilesBytes([reservation], db);

/** Call only after storage confirms deletion. Replays are free. */
export const removeOrganizationFileBytes = async (
  objectKey: string,
  db?: FileUsageDb,
) => await removeOrganizationFilesBytes([objectKey], db);

const FILE_WRITE_RESERVED = "FileWriteReserved";
const FILE_BATCH_RESERVED = "FileBatchReserved";
const FILE_PREPUBLICATION_BATCH_RESERVED = "FilePrepublicationBatchReserved";

export const authorizeOrganizationFileWrite = async <
  Input extends FileUsageInput,
>(
  input: Input,
  db?: FileUsageDb,
  evidence?: ReservedObjectEvidence,
) => {
  const operation = snapshotOperationInput(input);
  const reservation = await reserveOrganizationFileBytes(
    operation,
    db,
    evidence,
  );
  if (Result.isError(reservation)) {
    return Result.err(reservation.error);
  }
  return await authorizeOperation({
    kind: FILE_WRITE_RESERVED,
    input: { operation, reservation: reservation.value, db },
    check: async () => await Promise.resolve(reservation.map(() => undefined)),
  });
};

export const authorizeOrganizationFileBatch = async <
  Input extends readonly FileUsageInput[],
>(
  input: Input,
  db?: FileUsageDb,
) => {
  const operation = snapshotOperationInput(input);
  const reservations = await reserveOrganizationFilesBytes(operation, db);
  if (Result.isError(reservations)) {
    return Result.err(reservations.error);
  }
  return await authorizeOperation({
    kind: FILE_BATCH_RESERVED,
    input: { operation, reservations: reservations.value, db },
    check: async () => await Promise.resolve(reservations.map(() => undefined)),
  });
};

export const authorizePrepublicationOrganizationFileBatch = async <
  Input extends readonly PrepublicationFileUsageInput[],
>(
  input: Input,
  db?: FileUsageDb,
) => {
  const operation = snapshotOperationInput(input);
  const reservations = await reservePrepublicationOrganizationFilesBytes(
    operation,
    db,
  );
  if (Result.isError(reservations)) {
    return Result.err(reservations.error);
  }
  return await authorizeOperation({
    kind: FILE_PREPUBLICATION_BATCH_RESERVED,
    input: { operation, reservations: reservations.value, db },
    check: async () => await Promise.resolve(reservations.map(() => undefined)),
  });
};

export const runCheckedOrganizationFileWrite = async <T, N, Content = unknown>({
  proof,
}: CheckedOperationContext<
  typeof FILE_WRITE_RESERVED,
  {
    operation: Parameters<typeof writeOrganizationFile<T, Content>>[0];
    reservation: FileUsageReservation;
    db: FileUsageDb | undefined;
  },
  N
>): Promise<Result<T, OrganizationFileUsageError>> => {
  const written = await Result.tryPromise({
    try: async () =>
      await runCheckedStorageOperation({
        checked: {
          objectKey: proof.input.value.operation.objectKey,
          sizeBytes: proof.input.value.operation.sizeBytes,
          content: proof.input.value.operation.content,
        },
        execute: proof.input.value.operation.write,
      }),
    catch: storageUnavailable,
  });
  if (Result.isError(written)) {
    // A timed-out object write can still complete. The reservation remains
    // until a confirmed delete or object-state reconciliation settles it.
    return Result.err(written.error);
  }
  const committed = await commitOrganizationFileBytes(
    proof.input.value.reservation,
    proof.input.value.db,
  );
  return Result.isError(committed)
    ? Result.err(committed.error)
    : Result.ok(written.value);
};

export const runCheckedOrganizationFileCopy = async <
  T,
  E,
  N,
  Source = unknown,
>({
  proof,
}: CheckedOperationContext<
  typeof FILE_WRITE_RESERVED,
  {
    operation: Parameters<typeof copyOrganizationFile<T, E, Source>>[0];
    reservation: FileUsageReservation;
    db: FileUsageDb | undefined;
  },
  N
>): Promise<Result<T, E | OrganizationFileUsageError>> => {
  const copied = await Result.tryPromise({
    try: async () =>
      await runCheckedStorageOperation({
        checked: {
          objectKey: proof.input.value.operation.objectKey,
          sizeBytes: proof.input.value.operation.sizeBytes,
          source: proof.input.value.operation.source,
        },
        execute: proof.input.value.operation.copy,
      }),
    catch: storageUnavailable,
  });
  if (Result.isError(copied)) {
    return Result.err(copied.error);
  }
  if (Result.isError(copied.value)) {
    // Only a copy error that proves the destination was never written may
    // release the reservation; timeouts still need object-state recovery.
    if (
      proof.input.value.operation.confirmedDestinationAbsentOnCopyError?.(
        copied.value.error,
      )
    ) {
      const released = await releaseOrganizationFileBytes(
        proof.input.value.reservation,
        proof.input.value.db,
      );
      if (Result.isError(released)) {
        return Result.err(released.error);
      }
    }
    return Result.err(copied.value.error);
  }
  const committed = await commitOrganizationFileBytes(
    proof.input.value.reservation,
    proof.input.value.db,
  );
  return Result.isError(committed)
    ? Result.err(committed.error)
    : Result.ok(copied.value.value);
};

type OrganizationFileWriteInput<T, Content> = FileUsageInput & {
  content: Content;
  write: (checked: CheckedFileWrite<Content>) => Promise<T>;
  db?: FileUsageDb;
};

const writeFileWithEvidence = async <T, Content>(
  input: OrganizationFileWriteInput<T, Content>,
  evidence: ReservedObjectEvidence,
): Promise<Result<T, OrganizationFileUsageError>> => {
  const authorization = await authorizeOrganizationFileWrite(
    input,
    input.db,
    evidence,
  );
  if (Result.isError(authorization)) {
    return Result.err(authorization.error);
  }
  return await authorization.value.execute(
    async (operation) => await runCheckedOrganizationFileWrite(operation),
  );
};

/** Reserve before external I/O and settle only after the provider confirms it. */
export const writeOrganizationFile = async <T, Content>(
  input: OrganizationFileWriteInput<T, Content>,
): Promise<Result<T, OrganizationFileUsageError>> =>
  await writeFileWithEvidence(input, ownerObjectEvidence);

/**
 * {@link writeOrganizationFile} for a process that reaches storage only
 * through sessions confined to a workspace: an unsettled earlier write is
 * recovered through `workspaceId`'s session. An object that session cannot
 * tell from an absent one leaves the reservation to the periodic sweep.
 */
export const writeTenantOrganizationFile = async <T, Content>({
  workspaceId,
  ...input
}: OrganizationFileWriteInput<T, Content> & {
  workspaceId: SafeId<"workspace">;
}): Promise<Result<T, OrganizationFileUsageError>> =>
  await writeFileWithEvidence(
    input,
    tenantObjectEvidence({ organizationId: input.organizationId, workspaceId }),
  );

export const copyOrganizationFile = async <T, E, Source>(
  input: FileUsageInput & {
    source: Source;
    copy: (checked: CheckedFileCopy<Source>) => Promise<Result<T, E>>;
    confirmedDestinationAbsentOnCopyError?: (error: E) => boolean;
    db?: FileUsageDb;
  },
): Promise<Result<T, E | OrganizationFileUsageError>> => {
  const authorization = await authorizeOrganizationFileWrite(input, input.db);
  if (Result.isError(authorization)) {
    return Result.err(authorization.error);
  }
  return await authorization.value.execute(
    async (operation) => await runCheckedOrganizationFileCopy(operation),
  );
};

/** Import a confirmed object or repair a byte count. Repeating the same scan is a fixed point. */
export const reconcileOrganizationFileObject = async (
  { organizationId, objectKey, sizeBytes }: FileUsageInput,
  db?: FileUsageDb,
) => {
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes < 0 || !objectKey) {
    return panic("Invalid organization file reconciliation input");
  }
  const reconciled = await Result.tryPromise({
    try: async () =>
      await withAggregateTransaction(
        db ?? (await fileUsageDb()),
        async (tx) => {
          const { existing } = await lockOrganizationFileLedger({
            objectKey,
            organizationId,
            tx,
          });
          if (existing && existing.organizationId !== organizationId) {
            return panic("File object belongs to another organization");
          }
          if (existing?.writeId) {
            return "reservation_busy" as const;
          }
          const nextSize = BigInt(sizeBytes);
          if (!existing) {
            await tx.insert(organizationFileObjects).values({
              organizationId,
              objectKey,
              sizeBytes: nextSize,
              status: "committed",
            });
          } else if (
            existing.sizeBytes !== nextSize ||
            existing.status !== "committed" ||
            existing.pendingSizeBytes !== null
          ) {
            await tx
              .update(organizationFileObjects)
              .set({
                sizeBytes: nextSize,
                pendingSizeBytes: null,
                status: "committed",
                writeId: null,
                expectedSha256Hex: null,
                reservationStartedAt: null,
                updatedAt: new Date(),
              })
              .where(eq(organizationFileObjects.objectKey, objectKey));
          } else {
            return undefined;
          }
          const committedDelta =
            nextSize -
            (existing?.status === "committed" ? existing.sizeBytes : 0n);
          const reservedDelta = existing ? reservedContribution(existing) : 0n;
          await tx
            .update(organizationFileUsage)
            .set({
              committedBytes: sql`${organizationFileUsage.committedBytes} + ${committedDelta.toString()}::bigint`,
              reservedBytes: sql`${organizationFileUsage.reservedBytes} - ${reservedDelta.toString()}::bigint`,
              updatedAt: new Date(),
            })
            .where(eq(organizationFileUsage.organizationId, organizationId));
          return undefined;
        },
      ),
    catch: storageUnavailable,
  });
  if (Result.isError(reconciled)) {
    return Result.err(reconciled.error);
  }
  return reconciled.value === "reservation_busy"
    ? Result.err(
        new OrganizationFileUsageError({
          message: "File write is still reserved",
          reason: "reservation_busy",
        }),
      )
    : Result.ok(undefined);
};

/** Reconcile one confirmed-object page; active writes are left to their owner. */
export const reconcileOrganizationFileObjects = async (
  inputs: readonly FileUsageInput[],
  db?: FileUsageDb,
): Promise<Result<number, OrganizationFileUsageError>> => {
  if (inputs.length === 0) {
    return Result.ok(0);
  }
  const keys = new Set<string>();
  for (const input of inputs) {
    if (
      !Number.isSafeInteger(input.sizeBytes) ||
      input.sizeBytes < 0 ||
      !input.objectKey ||
      keys.has(input.objectKey)
    ) {
      return panic("Invalid organization file reconciliation batch");
    }
    keys.add(input.objectKey);
  }
  const organizationIds = [
    ...new Set(inputs.map((input) => input.organizationId)),
  ].toSorted();
  let transactionFailure: OrganizationFileUsageError | undefined;
  return await Result.tryPromise({
    try: async () =>
      await withAggregateTransaction(
        db ?? (await fileUsageDb()),
        async (tx) => {
          const abortConflict = () => {
            transactionFailure = batchUsageError("key_conflict");
            return tx.rollback();
          };
          await tx.execute(sql`
        insert into organization_file_usage (organization_id)
        select value from jsonb_array_elements_text(${JSON.stringify(organizationIds)}::text::jsonb) as x(value)
        order by value on conflict do nothing
      `);
          const counters = await lockOrganizationFileCounters({
            organizationIds,
            tx,
          });
          if (counters.length !== organizationIds.length) {
            return panic(
              "Organization file counter disappeared during batch reconciliation",
            );
          }
          const locked = await withAggregateParentBatch({
            mode: "update",
            organizationIds,
            tx,
          });
          if (locked.organizationIds.size !== organizationIds.length) {
            return panic(
              "Organization disappeared during batch file reconciliation",
            );
          }
          const objects = await tx
            .select()
            .from(organizationFileObjects)
            .where(
              sql`${organizationFileObjects.objectKey} in (select jsonb_array_elements_text(${JSON.stringify([...keys])}::text::jsonb))`,
            )
            .limit(inputs.length);
          const objectByKey = new Map(
            objects.map((object) => [object.objectKey, object]),
          );
          const mutations: {
            organizationId: string;
            objectKey: string;
            sizeBytes: string;
            committedDelta: string;
            reservedDelta: string;
          }[] = [];
          let imported = 0;
          for (const input of inputs) {
            const existing = objectByKey.get(input.objectKey);
            if (existing && existing.organizationId !== input.organizationId) {
              return abortConflict();
            }
            if (existing?.writeId) {
              continue;
            }
            imported++;
            const size = BigInt(input.sizeBytes);
            if (
              existing?.status === "committed" &&
              existing.sizeBytes === size &&
              existing.pendingSizeBytes === null
            ) {
              continue;
            }
            mutations.push({
              organizationId: input.organizationId,
              objectKey: input.objectKey,
              sizeBytes: size.toString(),
              committedDelta: (
                size -
                (existing?.status === "committed" ? existing.sizeBytes : 0n)
              ).toString(),
              reservedDelta: (existing
                ? -reservedContribution(existing)
                : 0n
              ).toString(),
            });
          }
          if (mutations.length === 0) {
            return imported;
          }
          const changed = await tx.execute(sql`
        with input as (
          select * from jsonb_to_recordset(${JSON.stringify(mutations)}::text::jsonb)
          as x("organizationId" text, "objectKey" text, "sizeBytes" bigint, "committedDelta" bigint, "reservedDelta" bigint)
        ), changed as (
          insert into organization_file_objects (organization_id, object_key, size_bytes, status)
          select "organizationId", "objectKey", "sizeBytes", 'committed' from input order by "objectKey"
          on conflict (object_key) do update set
            size_bytes = excluded.size_bytes, pending_size_bytes = null,
            status = 'committed', write_id = null, expected_sha256_hex = null,
            reservation_started_at = null, updated_at = now()
          where organization_file_objects.organization_id = excluded.organization_id
            and organization_file_objects.write_id is null
          returning object_key
        ), deltas as (
          select "organizationId", sum("committedDelta") as committed, sum("reservedDelta") as reserved
          from input join changed on changed.object_key = input."objectKey"
          group by "organizationId"
        )
        update organization_file_usage u set
          committed_bytes = u.committed_bytes + d.committed,
          reserved_bytes = u.reserved_bytes + d.reserved, updated_at = now()
        from deltas d where u.organization_id = d."organizationId"
        returning (select count(*)::int from changed) as changed_count
      `);
          const outcome = executedRows(changed).at(0);
          if (
            !isRecord(outcome) ||
            outcome["changed_count"] !== mutations.length
          ) {
            return abortConflict();
          }
          return imported;
        },
      ),
    catch: (cause) => transactionFailure ?? storageUnavailable(cause),
  });
};

const batchUsageError = (reason: OrganizationFileUsageError["reason"]) =>
  new OrganizationFileUsageError({
    message: `Organization file batch ${reason}`,
    reason,
  });

type PlannedPrepublicationCopyIntent = {
  chatThreadId: SafeId<"chatThread"> | null;
  id: SafeId<"pendingUpload">;
  objectKey: string;
  organizationId: SafeId<"organization">;
  workspace: PrepublicationWorkspaceScope | null;
  writerUserId: SafeId<"user"> | null;
};

type PrepublicationCopyIntentPlan = {
  intentIds: SafeId<"pendingUpload">[];
  intents: PlannedPrepublicationCopyIntent[];
  objectKey: string;
};

const planPrepublicationCopyIntents = (
  inputs: readonly PrepublicationFileUsageInput[],
): PrepublicationCopyIntentPlan[] => {
  for (const { cleanupScope } of inputs) {
    if (
      cleanupScope.type === "workspaces" &&
      cleanupScope.workspaces.length === 0
    ) {
      return panic("Prepublication workspace cleanup scope must not be empty");
    }
  }
  return inputs.map((input) => {
    const { cleanupScope, objectKey } = input;
    const workspacesInScope =
      cleanupScope.type === "organization"
        ? [null]
        : [
            ...new Map(
              cleanupScope.workspaces.map((workspace) => [
                workspace.id,
                workspace,
              ]),
            ).values(),
          ];
    const intents = workspacesInScope.map((workspace) => ({
      chatThreadId: cleanupScope.chatThreadId ?? null,
      id: createSafeId<"pendingUpload">(),
      objectKey,
      organizationId: input.organizationId,
      workspace,
      writerUserId: cleanupScope.writerUserId ?? null,
    }));
    return {
      intentIds: intents.map(({ id }) => id),
      intents,
      objectKey,
    };
  });
};

const reservePrepublicationCopyIntentsInTransaction = async (
  tx: Transaction,
  plans: readonly PrepublicationCopyIntentPlan[],
): Promise<Result<void, OrganizationFileUsageError>> => {
  const intents = plans.flatMap(({ intents: planned }) => planned);
  if (intents.length === 0) {
    return Result.ok(undefined);
  }
  const activeWorkspaces = [
    ...new Map(
      intents.flatMap((intent) =>
        intent.workspace?.state === "active"
          ? [
              [
                intent.workspace.id,
                {
                  id: intent.workspace.id,
                  organizationId: intent.organizationId,
                },
              ] as const,
            ]
          : [],
      ),
    ).values(),
  ].toSorted((left, right) => compareCodeUnit(left.id, right.id));
  if (activeWorkspaces.length > 0) {
    await withAggregateParentBatch({
      mode: "share",
      organizationIds: [],
      tx,
      workspaceIds: activeWorkspaces.map((workspace) => workspace.id),
    });
    const locked = await tx
      .select({
        id: workspaces.id,
        organizationId: workspaces.organizationId,
        status: workspaces.status,
      })
      .from(workspaces)
      .where(
        and(
          inArray(
            workspaces.id,
            activeWorkspaces.map(({ id }) => id),
          ),
          inArray(
            workspaces.organizationId,
            activeWorkspaces.map((workspace) => workspace.organizationId),
          ),
        ),
      )
      .orderBy(asc(workspaces.id))
      .limit(activeWorkspaces.length);
    const lockedById = new Map(locked.map((row) => [row.id, row]));
    if (
      activeWorkspaces.some((workspace) => {
        const row = lockedById.get(workspace.id);
        return (
          row?.organizationId !== workspace.organizationId ||
          row.status !== "active"
        );
      })
    ) {
      return Result.err(
        new OrganizationFileUsageError({
          message: "Copy destination matter is unavailable",
          reason: "destination_unavailable",
        }),
      );
    }
  }

  const nextAttemptAt = new Date(
    Temporal.Now.instant().epochMilliseconds +
      PREPUBLICATION_COPY_INTENT_LEASE_MS,
  );
  // Exact-key crash-recovery ownership for the later audited owner
  // publication. The publication transaction retires these rows.
  await insertWritingObjectCleanupIntents(
    tx,
    intents.map((intent) => ({
      chatThreadId: intent.chatThreadId,
      id: intent.id,
      nextAttemptAt,
      objectKey: intent.objectKey,
      organizationId: intent.organizationId,
      workspaceId: intent.workspace?.id ?? null,
      writerUserId: intent.writerUserId,
    })),
  );
  return Result.ok(undefined);
};

const lockPrepublicationCopyIntentWriters = async (
  tx: Transaction,
  plans: readonly PrepublicationCopyIntentPlan[],
): Promise<void> => {
  const organizationIds: SafeId<"organization">[] = [
    ...new Set(
      plans.flatMap(({ intents }) =>
        intents.map((intent) => intent.organizationId),
      ),
    ),
  ].toSorted();
  for (const organizationId of organizationIds) {
    // db-await-in-loop: take each organization's writer lock in sorted order.
    await lockOrganizationObjectIntentsForWriter(tx, organizationId);
  }
};

const indexByField = <K, T>(
  rows: readonly T[],
  keyOf: (row: T) => K,
): Map<K, T> => {
  const byKey = new Map<K, T>();
  for (const row of rows) {
    byKey.set(keyOf(row), row);
  }
  return byKey;
};

/** All capacity decisions share ordered roster and counter locks. */
const reserveOrganizationFilesBytesOnce = async (
  inputs: readonly FileUsageInput[],
  db?: FileUsageDb,
  prepublicationPlans: readonly PrepublicationCopyIntentPlan[] = [],
): Promise<Result<FileUsageReservation[], OrganizationFileUsageError>> => {
  if (inputs.length === 0) {
    return Result.ok([]);
  }
  if (!envBase.FEATURE_FILE_USAGE_LIMITS && prepublicationPlans.length === 0) {
    return Result.ok(inputs.map(() => ({ status: "disabled" as const })));
  }
  const keys = new Set<string>();
  for (const input of inputs) {
    if (
      !Number.isSafeInteger(input.sizeBytes) ||
      input.sizeBytes < 0 ||
      !input.objectKey ||
      (input.contentSha256Hex !== undefined &&
        !/^[\da-f]{64}$/u.test(input.contentSha256Hex)) ||
      keys.has(input.objectKey)
    ) {
      return panic("Invalid organization file batch reservation");
    }
    keys.add(input.objectKey);
  }
  const organizationIds = [
    ...new Set(inputs.map((input) => input.organizationId)),
  ].toSorted();
  let transactionFailure: OrganizationFileUsageError | undefined;
  const reserved = await Result.tryPromise({
    try: async () =>
      await withAggregateTransaction(
        db ?? (await fileUsageDb()),
        async (tx) => {
          const abortReservation = (
            reason: OrganizationFileUsageError["reason"],
          ) => {
            transactionFailure = batchUsageError(reason);
            return tx.rollback();
          };
          // Serialize with seat designation, which changes the capacities
          // read below.
          await lockAssignmentCapacities(tx, organizationIds);
          // No plan locks no writer fence.
          await lockPrepublicationCopyIntentWriters(tx, prepublicationPlans);
          const limited = envBase.FEATURE_FILE_USAGE_LIMITS;
          let counters: Awaited<
            ReturnType<typeof lockOrganizationFileCounters>
          > = [];
          if (limited) {
            await tx
              .insert(organizationFileUsage)
              .values(organizationIds.map((id) => ({ organizationId: id })))
              .onConflictDoNothing();
            counters = await lockOrganizationFileCounters({
              organizationIds,
              tx,
            });
          }
          // NO KEY UPDATE still serializes with every other organization
          // lock and with deletes, but lets the KEY SHARE taken by foreign-key
          // inserts in the organization through. This transaction goes on to
          // lock destination matters, so FOR UPDATE here would deadlock with
          // a writer that holds a matter and then inserts an organization row.
          const locked = await withAggregateParentBatch({
            mode: "no key update",
            organizationIds,
            tx,
          });
          if (locked.organizationIds.size !== organizationIds.length) {
            return panic("Organization disappeared during file reservation");
          }
          if (prepublicationPlans.length > 0) {
            const copyIntents =
              await reservePrepublicationCopyIntentsInTransaction(
                tx,
                prepublicationPlans,
              );
            if (Result.isError(copyIntents)) {
              transactionFailure = copyIntents.error;
              return tx.rollback();
            }
          }
          if (!limited) {
            return inputs.map(() => ({ status: "disabled" as const }));
          }
          const objects = await tx
            .select()
            .from(organizationFileObjects)
            .where(
              sql`${organizationFileObjects.objectKey} in (select jsonb_array_elements_text(${JSON.stringify([...keys])}::text::jsonb))`,
            );
          const capacities = await tx.execute(sql`
          select id as "organizationId", organization_storage_capacity(id)::text as capacity
          from jsonb_array_elements_text(${JSON.stringify(organizationIds)}::text::jsonb) as ids(id)
        `);
          const objectByKey = indexByField(objects, (o) => o.objectKey);
          const counterByOrg = indexByField(counters, (c) => c.organizationId);
          const capacityByOrg = new Map(
            executedRows(capacities).map((row) => storageCapacityRow(row)),
          );
          const growthByOrg = new Map<SafeId<"organization">, bigint>();
          const growingOrgs = new Set<SafeId<"organization">>();
          const reservations: FileUsageReservation[] = [];
          const mutations: {
            organizationId: string;
            objectKey: string;
            sizeBytes: string;
            writeId: string;
            sha256: string | null;
            reservedDelta: string;
          }[] = [];
          for (const input of inputs) {
            const existing = objectByKey.get(input.objectKey);
            if (existing && existing.organizationId !== input.organizationId) {
              return abortReservation("key_conflict");
            }
            if (
              existing &&
              (existing.status === "reserved" ||
                existing.pendingSizeBytes !== null)
            ) {
              return abortReservation("reservation_busy");
            }
            const size = BigInt(input.sizeBytes);
            const growth = existing
              ? positiveDifference(size, existing.sizeBytes)
              : size;
            growthByOrg.set(
              input.organizationId,
              (growthByOrg.get(input.organizationId) ?? 0n) + growth,
            );
            if (!existing || size > existing.sizeBytes) {
              growingOrgs.add(input.organizationId);
            }
            if (
              existing?.sizeBytes === size &&
              input.contentSha256Hex === undefined
            ) {
              reservations.push({ status: "already_committed" });
              continue;
            }
            const writeId = Bun.randomUUIDv7();
            reservations.push({
              status: "reserved",
              organizationId: input.organizationId,
              objectKey: input.objectKey,
              writeId,
            });
            mutations.push({
              organizationId: input.organizationId,
              objectKey: input.objectKey,
              sizeBytes: size.toString(),
              writeId,
              sha256: input.contentSha256Hex ?? null,
              reservedDelta: growth.toString(),
            });
          }
          for (const organizationId of organizationIds) {
            const counter = counterByOrg.get(organizationId);
            if (!counter) {
              return panic("Organization file counter disappeared");
            }
            // Null is a valid capacity (unbounded); only a missing row is a fault.
            const capacity = capacityByOrg.get(organizationId);
            if (capacity === undefined) {
              return panic("Organization storage capacity row is missing");
            }
            if (
              capacity !== null &&
              growingOrgs.has(organizationId) &&
              counter.committedBytes +
                counter.reservedBytes +
                (growthByOrg.get(organizationId) ?? 0n) >
                capacity
            ) {
              return abortReservation("capacity_exceeded");
            }
          }
          if (mutations.length !== 0) {
            const changed = await reserveOrganizationFileObjectTransitions(
              tx,
              mutations.map(({ sha256, ...mutation }) => ({
                ...mutation,
                expectedSha256Hex: sha256,
              })),
            );
            const outcome = changed.at(0);
            if (
              !isRecord(outcome) ||
              outcome["changed_count"] !== mutations.length
            ) {
              return abortReservation("key_conflict");
            }
          }
          return reservations;
        },
      ),
    catch: (cause) => transactionFailure ?? storageUnavailable(cause),
  });
  return reserved;
};

/** Recover stale batch identities together before a single retry. */
const recoverOrganizationFileReservations = async (
  inputs: readonly Pick<FileUsageInput, "organizationId" | "objectKey">[],
  db?: FileUsageDb,
  evidence: ReservedObjectEvidence = ownerObjectEvidence,
): Promise<Result<boolean, OrganizationFileUsageError>> => {
  const rows = await Result.tryPromise({
    try: async () =>
      await (db ?? (await fileUsageDb())).transaction(
        async (tx) =>
          await tx
            .select()
            .from(organizationFileObjects)
            .where(
              sql`${organizationFileObjects.objectKey} in (select jsonb_array_elements_text(${JSON.stringify(inputs.map((input) => input.objectKey))}::text::jsonb))`,
            ),
      ),
    catch: storageUnavailable,
  });
  if (Result.isError(rows)) {
    return Result.err(rows.error);
  }
  const inputByKey = new Map(inputs.map((input) => [input.objectKey, input]));
  const toCommit: FileUsageReservation[] = [];
  const toRelease: FileUsageReservation[] = [];
  for (const object of rows.value) {
    if (
      inputByKey.get(object.objectKey)?.organizationId !==
        object.organizationId ||
      (object.status === "committed" && object.pendingSizeBytes === null)
    ) {
      continue;
    }
    if (!object.writeId || !object.reservationStartedAt) {
      return panic("File reservation has no write identity");
    }
    const ageMs =
      Temporal.Now.instant().epochMilliseconds -
      object.reservationStartedAt.getTime();
    if (ageMs < FILE_RESERVATION_RECOVERY_DELAY_MS) {
      continue;
    }
    const reservation = {
      status: "reserved" as const,
      organizationId: object.organizationId,
      objectKey: object.objectKey,
      writeId: object.writeId,
    };
    const stored = await evidence.inspect(object.objectKey);
    if (stored.status === "unavailable") {
      return Result.err(storageUnavailable(stored.cause));
    }
    if (stored.status === "undecided") {
      continue;
    }
    if (stored.status === "missing") {
      if (ageMs >= FILE_RESERVATION_ABANDON_DELAY_MS) {
        toRelease.push(reservation);
      }
      continue;
    }
    if (
      stored.contentLength !==
      Number(object.pendingSizeBytes ?? object.sizeBytes)
    ) {
      continue;
    }
    if (
      object.expectedSha256Hex === null &&
      (stored.lastModified === null ||
        stored.lastModified.getTime() + S3_LAST_MODIFIED_PRECISION_MS <
          object.reservationStartedAt.getTime())
    ) {
      continue;
    }
    if (object.expectedSha256Hex !== null) {
      const read = await evidence.read(
        object.objectKey,
        AbortSignal.timeout(30_000),
      );
      if (read.status === "unavailable") {
        return Result.err(storageUnavailable(read.cause));
      }
      if (
        read.status === "undecided" ||
        hashSha256Hex(new Uint8Array(read.bytes)) !== object.expectedSha256Hex
      ) {
        continue;
      }
    }
    toCommit.push(reservation);
  }
  const committed = await commitOrganizationFilesBytes(toCommit, db);
  if (Result.isError(committed)) {
    return Result.err(committed.error);
  }
  const released = await releaseOrganizationFilesBytes(toRelease, db);
  if (Result.isError(released)) {
    return Result.err(released.error);
  }
  const busyKeys = new Set(committed.value.busyObjectKeys);
  return Result.ok(
    toRelease.length > 0 ||
      toCommit.some(
        (reservation) =>
          reservation.status === "reserved" &&
          !busyKeys.has(reservation.objectKey),
      ),
  );
};

export const reserveOrganizationFilesBytes = async (
  inputs: readonly FileUsageInput[],
  db?: FileUsageDb,
): Promise<Result<FileUsageReservation[], OrganizationFileUsageError>> => {
  const checkedInputs = snapshotOperationInput(inputs);
  const reserved = await reserveOrganizationFilesBytesOnce(checkedInputs, db);
  if (Result.isOk(reserved) || reserved.error.reason !== "reservation_busy") {
    return reserved;
  }
  const recovered = await recoverOrganizationFileReservations(
    checkedInputs,
    db,
  );
  if (Result.isError(recovered)) {
    return Result.err(recovered.error);
  }
  return await reserveOrganizationFilesBytesOnce(checkedInputs, db);
};

type PrepublicationFileUsageReservation = {
  cleanupIntentIds: SafeId<"pendingUpload">[];
  objectKey: string;
  reservation: FileUsageReservation;
};

/**
 * Atomically bind copy accounting to deletion-surviving exact-key cleanup.
 * The returned intents stay live until the caller's owner-publication
 * transaction retires them.
 */
const reservePrepublicationOrganizationFilesBytes = async (
  inputs: readonly PrepublicationFileUsageInput[],
  db?: FileUsageDb,
): Promise<
  Result<PrepublicationFileUsageReservation[], OrganizationFileUsageError>
> => {
  const checkedInputs = snapshotOperationInput(inputs);
  const plans = planPrepublicationCopyIntents(checkedInputs);
  let reserved = await reserveOrganizationFilesBytesOnce(
    checkedInputs,
    db,
    plans,
  );
  if (
    Result.isError(reserved) &&
    reserved.error.reason === "reservation_busy"
  ) {
    const recovered = await recoverOrganizationFileReservations(
      checkedInputs,
      db,
    );
    if (Result.isError(recovered)) {
      return Result.err(recovered.error);
    }
    reserved = await reserveOrganizationFilesBytesOnce(
      checkedInputs,
      db,
      plans,
    );
  }
  if (Result.isError(reserved)) {
    return Result.err(reserved.error);
  }
  return Result.ok(
    reserved.value.map((reservation, index) => {
      const plan = plans.at(index);
      if (!plan) {
        return panic("Prepublication intent plan must match its reservation");
      }
      return {
        cleanupIntentIds: plan.intentIds,
        objectKey: plan.objectKey,
        reservation,
      };
    }),
  );
};

export const ORGANIZATION_FILE_ACCOUNTING_BATCH_LIMIT = 128;

type FileBatchTransition = "commit" | "release" | "remove";

type FileBatchTransitionOptions = {
  transition: FileBatchTransition;
  reservations: readonly FileUsageReservation[];
  objectKeys: readonly string[];
  db?: FileUsageDb | undefined;
};

const transitionOrganizationFilesBytes = async ({
  transition,
  reservations,
  objectKeys,
  db,
}: FileBatchTransitionOptions): Promise<
  Result<{ busyObjectKeys: string[] }, OrganizationFileUsageError>
> => {
  const active = reservations.filter(
    (reservation) => reservation.status === "reserved",
  );
  const keys = [
    ...new Set(
      transition === "remove"
        ? objectKeys
        : active.map((reservation) => reservation.objectKey),
    ),
  ];
  if (keys.length === 0) {
    return Result.ok({ busyObjectKeys: [] });
  }
  return await Result.tryPromise({
    try: async () =>
      await withAggregateTransaction(
        db ?? (await fileUsageDb()),
        async (tx) => {
          const initial = await tx
            .select({ organizationId: organizationFileObjects.organizationId })
            .from(organizationFileObjects)
            .where(
              sql`${organizationFileObjects.objectKey} in (select jsonb_array_elements_text(${JSON.stringify(keys)}::text::jsonb))`,
            );
          const organizationIds: SafeId<"organization">[] = [
            ...new Set(
              initial
                .map((object) =>
                  brandPersistedOrganizationId(object.organizationId),
                )
                .concat(
                  active.map((reservation) => reservation.organizationId),
                ),
            ),
          ].toSorted();
          if (organizationIds.length === 0) {
            return { busyObjectKeys: transition === "commit" ? keys : [] };
          }
          const counters = await lockOrganizationFileCounters({
            organizationIds,
            tx,
          });
          const locked = await withAggregateParentBatch({
            mode: "update",
            organizationIds,
            tx,
          });
          if (locked.organizationIds.size !== organizationIds.length) {
            return panic("Organization disappeared during file transition");
          }
          const objects = await tx
            .select()
            .from(organizationFileObjects)
            .where(
              sql`${organizationFileObjects.objectKey} in (select jsonb_array_elements_text(${JSON.stringify(keys)}::text::jsonb))`,
            );
          const objectByKey = new Map(
            objects.map((object) => [object.objectKey, object]),
          );
          const counterOrgs = new Set(
            counters.map((counter) => counter.organizationId),
          );
          const reservationsByKey = new Map(
            active.map((reservation) => [reservation.objectKey, reservation]),
          );
          const mutations: {
            organizationId: string;
            objectKey: string;
            sizeBytes: string;
            remove: boolean;
            committedDelta: string;
            reservedDelta: string;
          }[] = [];
          const busyObjectKeys: string[] = [];
          for (const key of keys) {
            const object = objectByKey.get(key);
            const reservation = reservationsByKey.get(key);
            if (
              transition === "commit" &&
              (!object ||
                !reservation ||
                !counterOrgs.has(reservation.organizationId))
            ) {
              busyObjectKeys.push(key);
              continue;
            }
            if (!object) {
              continue;
            }
            if (
              transition !== "remove" &&
              (!reservation ||
                object.organizationId !== reservation.organizationId ||
                object.writeId !== reservation.writeId)
            ) {
              if (transition === "commit") {
                busyObjectKeys.push(key);
              }
              continue;
            }
            if (transition === "remove" && object.writeId !== null) {
              continue;
            }
            if (
              transition !== "remove" &&
              object.status === "committed" &&
              object.pendingSizeBytes === null
            ) {
              continue;
            }
            if (!counterOrgs.has(object.organizationId)) {
              return panic("File counter disappeared during batch transition");
            }
            const nextSize = object.pendingSizeBytes ?? object.sizeBytes;
            const remove =
              transition === "remove" ||
              (transition === "release" && object.status === "reserved");
            let committedDelta = 0n;
            if (transition === "commit") {
              committedDelta =
                nextSize -
                (object.status === "committed" ? object.sizeBytes : 0n);
            } else if (
              transition === "remove" &&
              object.status === "committed"
            ) {
              committedDelta = -object.sizeBytes;
            }
            mutations.push({
              organizationId: object.organizationId,
              objectKey: key,
              sizeBytes: (transition === "commit"
                ? nextSize
                : object.sizeBytes
              ).toString(),
              remove,
              committedDelta: committedDelta.toString(),
              reservedDelta: (-reservedContribution(object)).toString(),
            });
          }
          if (mutations.length === 0) {
            return { busyObjectKeys };
          }
          await tx.execute(sql`
        with input as (select * from jsonb_to_recordset(${JSON.stringify(mutations)}::text::jsonb) as x("organizationId" text, "objectKey" text, "sizeBytes" bigint, remove boolean, "committedDelta" bigint, "reservedDelta" bigint)),
        removed as (delete from organization_file_objects o using input i where o.object_key = i."objectKey" and o.organization_id = i."organizationId" and i.remove returning o.object_key),
        updated as (update organization_file_objects o set status = 'committed', size_bytes = i."sizeBytes", pending_size_bytes = null, write_id = null, expected_sha256_hex = null, reservation_started_at = null, reconciliation_state = 'active', reconciliation_attempt_count = 0, reconcile_after = null, updated_at = now() from input i where o.object_key = i."objectKey" and o.organization_id = i."organizationId" and not i.remove returning o.object_key),
        changed as (select object_key from removed union all select object_key from updated),
        deltas as (select "organizationId", sum("committedDelta") as committed, sum("reservedDelta") as reserved from input join changed on changed.object_key = input."objectKey" group by "organizationId")
        update organization_file_usage u set committed_bytes = u.committed_bytes + d.committed, reserved_bytes = u.reserved_bytes + d.reserved, updated_at = now() from deltas d where u.organization_id = d."organizationId"
      `);
          return { busyObjectKeys };
        },
      ),
    catch: (cause) =>
      cause instanceof OrganizationFileUsageError
        ? cause
        : storageUnavailable(cause),
  });
};

export const commitOrganizationFilesBytes = async (
  reservations: readonly FileUsageReservation[],
  db?: FileUsageDb,
) =>
  await transitionOrganizationFilesBytes({
    transition: "commit",
    reservations,
    objectKeys: [],
    db,
  });

export const releaseOrganizationFilesBytes = async (
  reservations: readonly FileUsageReservation[],
  db?: FileUsageDb,
) =>
  (
    await transitionOrganizationFilesBytes({
      transition: "release",
      reservations,
      objectKeys: [],
      db,
    })
  ).map(() => undefined);

/** Call after confirmed storage deletions; in-flight identities remain reserved. */
export const removeOrganizationFilesBytes = async (
  objectKeys: readonly string[],
  db?: FileUsageDb,
) =>
  envBase.FEATURE_FILE_USAGE_LIMITS
    ? (
        await transitionOrganizationFilesBytes({
          transition: "remove",
          reservations: [],
          objectKeys,
          db,
        })
      ).map(() => undefined)
    : Promise.resolve(Result.ok(undefined));

export const writeOrganizationFiles = async <T, Content>(
  inputs: readonly (FileUsageInput & {
    content: Content;
    write: (checked: CheckedFileWrite<Content>) => Promise<T>;
  })[],
  db?: FileUsageDb,
): Promise<
  Result<Result<T, OrganizationFileUsageError>[], OrganizationFileUsageError>
> => {
  const checkedInputs = snapshotOperationInput(inputs);
  const { copyOrganizationFiles } =
    await import("@/api/lib/files/copy-organization-files");
  return await copyOrganizationFiles({
    inputs: checkedInputs.map(({ write, content, ...input }) => ({
      ...input,
      source: content,
      copy: async (checked: CheckedFileCopy<Content>) =>
        await Result.tryPromise({
          try: async () =>
            await runCheckedStorageOperation({
              checked: {
                objectKey: checked.objectKey,
                sizeBytes: checked.sizeBytes,
                content: checked.source,
              },
              execute: write,
            }),
          catch: storageUnavailable,
        }),
    })),
    concurrency: 1,
    db,
  });
};
