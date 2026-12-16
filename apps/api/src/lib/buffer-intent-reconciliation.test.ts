import { Result } from "better-result";
import { beforeEach, expect, mock, test } from "bun:test";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { rejectionOf } from "@stll/property-testing/rejection";

import type { SafeDb } from "@/api/db/safe-db";
import { BUFFER_OBJECT_CLEANUP_INTENT_STATUS } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { toSafeId } from "@/api/lib/branded-types";
import { OrganizationFileUsageError } from "@/api/lib/files/organization-file-usage";
import { isRecord } from "@/api/lib/type-guards";
import { aggregateExecutionRows } from "@/api/tests/fixtures/aggregate-lock-order";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { transactionDouble } from "@/api/tests/helpers/test-transaction";

const s3DeleteMock = mock(
  async (_key: string, _signal: AbortSignal) => undefined,
);

const {
  BUFFER_INTENT_RECOVERY_RETIRE_AFTER_ATTEMPTS,
  isBufferIntentWorkspaceUnavailableError,
  lockObjectCleanupIntentsForWriter,
  lockActiveWorkspaceForBufferIntent,
  OBJECT_INTENT_WORKSPACE_AVAILABILITY,
  reconcileBufferObjectCleanupIntents,
  reconcileStaleBufferIntentsGlobally,
  releaseObjectCleanupIntentsForLifecycle,
  reserveObjectCleanupIntentsForKey,
  reserveObjectCleanupIntents,
  settleObjectCleanupIntentsAfterWriterInTransaction,
} = await import("@/api/lib/buffer-intent-reconciliation");

const pendingUploadId = toSafeId<"pendingUpload">(
  "00000000-0000-0000-0000-000000000001",
);
const organizationId = toSafeId<"organization">(
  "00000000-0000-0000-0000-000000000002",
);
const workspaceId = toSafeId<"workspace">(
  "00000000-0000-0000-0000-000000000003",
);
const otherWorkspaceId = toSafeId<"workspace">(
  "00000000-0000-0000-0000-000000000006",
);

type UpdateValues = {
  claimedAt?: Date | undefined;
  finalizedAt?: Date | undefined;
  status?: string | undefined;
};

const createReconciliationSafeDb = (updates: UpdateValues[]): SafeDb => {
  const row = {
    declaredMime:
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    id: pendingUploadId,
    organizationId,
    purpose: "entity_create",
    purposeData: {
      type: "entity_create" as const,
      propertyId: toSafeId<"property">("00000000-0000-0000-0000-000000000004"),
      reservedFileId: "00000000-0000-0000-0000-000000000005",
    },
    workspaceId,
  };
  const tx = transactionDouble({
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: () => ({
              for: async () => [row],
            }),
          }),
        }),
      }),
    }),
    update: () => ({
      set: (values: UpdateValues) => {
        updates.push(values);
        return { where: async () => undefined };
      },
    }),
  });

  return asTestRaw<SafeDb>(
    async <T>(run: (transaction: Transaction) => Promise<T>) =>
      await Result.tryPromise({
        try: async () => await run(tx),
        catch: (cause) => cause,
      }),
  );
};

const legacyFenceLocks: string[] = [];

beforeEach(() => {
  s3DeleteMock.mockReset();
  s3DeleteMock.mockResolvedValue(undefined);
  legacyFenceLocks.length = 0;
});

/** Advisory lock statements return the physical key the lock owner checks. */
const advisoryLockRows = (statement: SQL) => {
  const query = new PgDialect().sqlToQuery(statement);
  // The previous build's one-key fence, still taken during a rolling deploy:
  // it rides in the registered lock's statement, evaluated after that lock.
  if (query.params.includes(`buffer-object:${organizationId}`)) {
    const legacy =
      /(pg_advisory_xact_lock(?:_shared)?)\(hashtext\(\$\d+\)\) AS alongside/u.exec(
        query.sql,
      );
    const afterRegistered =
      query.sql.includes("AS key1") &&
      query.sql.indexOf("AS acquired") < query.sql.indexOf("AS alongside");
    legacyFenceLocks.push(
      legacy?.[1] !== undefined && afterRegistered
        ? `${legacy[1]} after the registered lock`
        : query.sql,
    );
    return aggregateExecutionRows(statement);
  }
  if (query.sql.includes("AS key1")) {
    return aggregateExecutionRows(statement);
  }
  return null;
};

test("share-locks an active workspace before reserving a writer intent", async () => {
  const locks: unknown[] = [];
  const tx = transactionDouble({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => ({
            for: async (strength: unknown) => {
              locks.push(strength);
              return [{ status: "active" }];
            },
          }),
        }),
      }),
    }),
  });

  await lockActiveWorkspaceForBufferIntent({ tx, workspaceId, mode: "share" });

  expect(locks).toEqual(["share"]);
});

test("rejects a writer reservation after workspace deletion seals", async () => {
  const tx = transactionDouble({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => ({ for: async () => [{ status: "deleting" }] }),
        }),
      }),
    }),
  });

  const rejection: unknown = await Promise.allSettled([
    lockActiveWorkspaceForBufferIntent({
      tx,
      workspaceId,
      mode: "share",
    }),
  ]).then(([settlement]): unknown =>
    settlement.status === "fulfilled" ? null : settlement.reason,
  );

  expect(rejection).toMatchObject({
    _tag: "BufferIntentWorkspaceUnavailableError",
    message: "Workspace is not active",
  });
  expect(isBufferIntentWorkspaceUnavailableError(rejection)).toBeTrue();
});

test("reserves multi-workspace ownership under one ordered lock", async () => {
  let lockQueries = 0;
  const matterLocks: unknown[] = [];
  const insertedRows: unknown[] = [];
  const tx = transactionDouble({
    execute: async (statement: SQL) => {
      const advisory = advisoryLockRows(statement);
      if (advisory !== null) {
        return advisory;
      }

      lockQueries += 1;
      return [{ id: workspaceId }, { id: otherWorkspaceId }];
    },
    insert: () => ({
      values: async (rows: unknown[]) => {
        insertedRows.push(...rows);
      },
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: () => ({
              for: async (strength: unknown) => {
                matterLocks.push(strength);
                return [
                  { id: workspaceId, status: "active" },
                  { id: otherWorkspaceId, status: "active" },
                ];
              },
            }),
          }),
        }),
      }),
    }),
  });
  const safeDb = asTestRaw<SafeDb>(
    async <T>(run: (transaction: Transaction) => Promise<T>) =>
      await Result.tryPromise({
        try: async () => await run(tx),
        catch: (cause) => cause,
      }),
  );

  const result = await reserveObjectCleanupIntentsForKey({
    objectKey: `${organizationId}/shared-object`,
    organizationId,
    safeDb,
    workspaceIds: [otherWorkspaceId, workspaceId],
  });

  if (Result.isError(result)) {
    throw result.error;
  }
  // The organization fence is advisory and the matters are share-locked in
  // one ordered read.
  expect(lockQueries).toBe(0);
  expect(legacyFenceLocks).toEqual([
    "pg_advisory_xact_lock_shared after the registered lock",
  ]);
  expect(matterLocks).toEqual(["share"]);
  expect(insertedRows).toEqual([
    expect.objectContaining({ workspaceId }),
    expect.objectContaining({ workspaceId: otherWorkspaceId }),
  ]);
});

test("reserves several objects in one transaction, each under every owner", async () => {
  let transactions = 0;
  let advisoryLocks = 0;
  let workspaceReads = 0;
  const inserts: unknown[][] = [];
  const tx = transactionDouble({
    execute: async (statement: SQL) => {
      const advisory = advisoryLockRows(statement);
      if (advisory === null) {
        throw new Error("Unexpected statement while reserving intents");
      }
      advisoryLocks += 1;
      return advisory;
    },
    insert: () => ({
      values: async (rows: unknown[]) => {
        inserts.push(rows);
      },
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: () => ({
              for: async () => {
                workspaceReads += 1;
                return [
                  { id: workspaceId, status: "active" },
                  { id: otherWorkspaceId, status: "active" },
                ];
              },
            }),
          }),
        }),
      }),
    }),
  });
  const safeDb = asTestRaw<SafeDb>(
    async <T>(run: (transaction: Transaction) => Promise<T>) => {
      transactions += 1;
      return await Result.tryPromise({
        try: async () => await run(tx),
        catch: (cause) => cause,
      });
    },
  );
  const file = `${organizationId}/scan.png`;
  const thumbnail = `${organizationId}/scan.thumbnail.webp`;

  const result = await reserveObjectCleanupIntents({
    objectKeys: [file, thumbnail],
    organizationId,
    safeDb,
    workspaceIds: [otherWorkspaceId, workspaceId],
  });

  if (Result.isError(result)) {
    throw result.error;
  }
  // One transaction, one organization fence statement (the registered lock
  // and the previous build's key), one check and one insert for both objects.
  expect({ transactions, advisoryLocks, workspaceReads }).toEqual({
    transactions: 1,
    advisoryLocks: 1,
    workspaceReads: 1,
  });
  expect(legacyFenceLocks).toEqual([
    "pg_advisory_xact_lock_shared after the registered lock",
  ]);
  expect(inserts).toHaveLength(1);
  const rows = inserts[0] ?? [];
  expect(rows).toEqual([
    expect.objectContaining({ objectKey: file, workspaceId }),
    expect.objectContaining({ objectKey: file, workspaceId: otherWorkspaceId }),
    expect.objectContaining({ objectKey: thumbnail, workspaceId }),
    expect.objectContaining({
      objectKey: thumbnail,
      workspaceId: otherWorkspaceId,
    }),
  ]);
  // Each key answers exactly the intents inserted for it.
  const idsOf = (objectKey: string) =>
    rows.flatMap((row) =>
      isRecord(row) && row["objectKey"] === objectKey ? [row["id"]] : [],
    );
  for (const objectKey of [file, thumbnail]) {
    expect(result.value.get(objectKey)?.map(String)).toEqual(
      idsOf(objectKey).map(String),
    );
  }
});

test("reserves organization-scoped ownership without inventing a matter", async () => {
  let lockQueries = 0;
  const insertedRows: unknown[] = [];
  const tx = transactionDouble({
    execute: async (statement: SQL) => {
      const advisory = advisoryLockRows(statement);
      if (advisory !== null) {
        return advisory;
      }
      lockQueries += 1;
      return [{ id: organizationId }];
    },
    insert: () => ({
      values: async (rows: unknown[]) => {
        insertedRows.push(...rows);
      },
    }),
  });
  const safeDb = asTestRaw<SafeDb>(
    async <T>(run: (transaction: Transaction) => Promise<T>) =>
      await Result.tryPromise({
        try: async () => await run(tx),
        catch: (cause) => cause,
      }),
  );

  const result = await reserveObjectCleanupIntentsForKey({
    objectKey: "user-id/global-chat-file",
    organizationId,
    safeDb,
    workspaceIds: [],
  });

  expect(result.status).toBe("ok");
  // Organization-scoped ownership takes only the advisory fence.
  expect(lockQueries).toBe(0);
  expect(insertedRows).toEqual([
    expect.objectContaining({ workspaceId: null }),
  ]);
});

test("reserves chat ownership for archived scope while deletion stays fenced", async () => {
  let lockQueries = 0;
  const insertedRows: unknown[] = [];
  const tx = transactionDouble({
    execute: async (statement: SQL) => {
      const advisory = advisoryLockRows(statement);
      if (advisory !== null) {
        return advisory;
      }
      lockQueries += 1;
      return [{ id: workspaceId }];
    },
    insert: () => ({
      values: async (rows: unknown[]) => {
        insertedRows.push(...rows);
      },
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: () => ({
              for: async () => [{ id: workspaceId, status: "archived" }],
            }),
          }),
        }),
      }),
    }),
  });
  const safeDb = asTestRaw<SafeDb>(
    async <T>(run: (transaction: Transaction) => Promise<T>) =>
      await Result.tryPromise({
        try: async () => await run(tx),
        catch: (cause) => cause,
      }),
  );

  const result = await reserveObjectCleanupIntentsForKey({
    objectKey: "user-id/archived-chat-file",
    organizationId,
    safeDb,
    workspaceAvailability: OBJECT_INTENT_WORKSPACE_AVAILABILITY.NOT_DELETING,
    workspaceIds: [workspaceId],
  });

  expect(Result.isOk(result)).toBe(true);
  expect(lockQueries).toBe(0);
  expect(insertedRows).toEqual([
    expect.objectContaining({
      status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.WRITING,
      workspaceId,
    }),
  ]);
});

test("holds every exact-key intent until its writer transaction settles", async () => {
  const locks: unknown[] = [];
  const tx = transactionDouble({
    select: () => ({
      from: () => ({
        where: () => ({
          for: async (strength: unknown) => {
            locks.push(strength);
            return [
              {
                id: pendingUploadId,
                status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.WRITING,
              },
            ];
          },
        }),
      }),
    }),
  });

  await lockObjectCleanupIntentsForWriter(tx, [pendingUploadId]);

  expect(locks).toEqual(["update"]);
});

test("rejects a second settlement after writer ownership has transferred", async () => {
  const tx = transactionDouble({
    delete: () => ({
      where: () => ({ returning: async () => [] }),
    }),
  });

  expect(
    await rejectionOf(
      settleObjectCleanupIntentsAfterWriterInTransaction({
        intentIds: [pendingUploadId],
        objectState: "object-deleted",
        tx,
      }),
    ),
  ).toMatchObject({
    _tag: "BufferIntentOwnershipError",
    message: "Object cleanup settlement ownership was lost",
  });
});

test("transfers in-flight exact keys to lifecycle cleanup", async () => {
  const updates: unknown[] = [];
  const tx = transactionDouble({
    update: () => ({
      set: (values: unknown) => {
        updates.push(values);
        return { where: async () => undefined };
      },
    }),
  });

  await releaseObjectCleanupIntentsForLifecycle(tx, {
    organizationId,
    type: "workspace",
    workspaceId,
  });

  expect(updates).toEqual([
    {
      attemptCount: 0,
      nextAttemptAt: expect.any(Date),
      status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.RECOVERING,
    },
  ]);
});

test("retires recovering cleanup ownership after the late-write quarantine", async () => {
  let retired = 0;
  const tx = transactionDouble({
    delete: () => ({
      where: async () => {
        retired += 1;
      },
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: () => ({
              for: async () => [
                {
                  attemptCount: BUFFER_INTENT_RECOVERY_RETIRE_AFTER_ATTEMPTS,
                  id: pendingUploadId,
                  objectKey: `${organizationId}/${workspaceId}/recovered.docx`,
                  status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.RECOVERING,
                },
              ],
            }),
          }),
        }),
      }),
    }),
    update: () => ({
      set: () => ({ where: async () => undefined }),
    }),
  });
  const safeDb = asTestRaw<SafeDb>(
    async <T>(run: (transaction: Transaction) => Promise<T>) =>
      await Result.tryPromise({
        try: async () => await run(tx),
        catch: (cause) => cause,
      }),
  );

  const claimed = await reconcileBufferObjectCleanupIntents({
    deleteObject: s3DeleteMock,
    limit: 1,
    safeDb,
  });

  expect(claimed).toBe(1);
  expect(s3DeleteMock).toHaveBeenCalledTimes(1);
  expect(retired).toBe(1);
});

test("keeps a reclaimed writer intent recoverable after deleting its object", async () => {
  const updates: UpdateValues[] = [];

  const claimed = await reconcileStaleBufferIntentsGlobally({
    safeDb: createReconciliationSafeDb(updates),
    limit: 1,
    deleteObject: s3DeleteMock,
  });

  expect(claimed).toBe(1);
  expect(s3DeleteMock).toHaveBeenCalledTimes(1);
  expect(updates.at(-1)).toEqual(
    expect.objectContaining({
      claimedAt: expect.any(Date),
      status: "failed",
    }),
  );
  expect(updates.at(-1)).not.toHaveProperty("finalizedAt");
});

test("keeps a lifecycle tombstone while backing off repeated deletion", async () => {
  const updates: unknown[] = [];
  const tx = transactionDouble({
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: () => ({
              for: async () => [
                {
                  attemptCount: 0,
                  id: pendingUploadId,
                  objectKey: `${organizationId}/${workspaceId}/reserved.docx`,
                  status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.RECOVERING,
                },
              ],
            }),
          }),
        }),
      }),
    }),
    update: () => ({
      set: (values: unknown) => {
        updates.push(values);
        return { where: async () => undefined };
      },
    }),
  });
  const safeDb = asTestRaw<SafeDb>(
    async <T>(run: (transaction: Transaction) => Promise<T>) =>
      await Result.tryPromise({
        try: async () => await run(tx),
        catch: (cause) => cause,
      }),
  );

  const claimed = await reconcileBufferObjectCleanupIntents({
    safeDb,
    limit: 1,
    deleteObject: s3DeleteMock,
  });

  expect(claimed).toBe(1);
  expect(s3DeleteMock).toHaveBeenCalledWith(
    `${organizationId}/${workspaceId}/reserved.docx`,
    expect.any(AbortSignal),
  );
  expect(updates).toHaveLength(1);
  expect(updates.at(0)).toEqual(
    expect.objectContaining({
      attemptCount: expect.anything(),
      nextAttemptAt: expect.anything(),
    }),
  );
});

test("retires orphaned cleanup ownership after exact-key deletion", async () => {
  let retired = 0;
  const tx = transactionDouble({
    delete: () => ({
      where: async () => {
        retired += 1;
      },
    }),
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: () => ({
              for: async () => [
                {
                  attemptCount: 0,
                  id: pendingUploadId,
                  objectKey: `${organizationId}/${workspaceId}/orphan.docx`,
                  status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
                },
              ],
            }),
          }),
        }),
      }),
    }),
    update: () => ({
      set: () => ({ where: async () => undefined }),
    }),
  });
  const safeDb = asTestRaw<SafeDb>(
    async <T>(run: (transaction: Transaction) => Promise<T>) =>
      await Result.tryPromise({
        try: async () => await run(tx),
        catch: (cause) => cause,
      }),
  );

  const claimed = await reconcileBufferObjectCleanupIntents({
    deleteObject: s3DeleteMock,
    limit: 1,
    safeDb,
  });

  expect(claimed).toBe(1);
  expect(s3DeleteMock).toHaveBeenCalledTimes(1);
  expect(retired).toBe(1);
});

test.each(["exception", "ledger"] as const)(
  "retains orphaned cleanup ownership when exact-key deletion fails: %s",
  async (failure) => {
    let retired = 0;
    const tx = transactionDouble({
      delete: () => ({
        where: async () => {
          retired += 1;
        },
      }),
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: () => ({
              limit: () => ({
                for: async () => [
                  {
                    attemptCount: 0,
                    id: pendingUploadId,
                    objectKey: `${organizationId}/${workspaceId}/orphan.docx`,
                    status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
                  },
                ],
              }),
            }),
          }),
        }),
      }),
      update: () => ({
        set: () => ({ where: async () => undefined }),
      }),
    });
    const safeDb = asTestRaw<SafeDb>(
      async <T>(run: (transaction: Transaction) => Promise<T>) =>
        await Result.tryPromise({
          try: async () => await run(tx),
          catch: (cause) => cause,
        }),
    );
    const deleteObject =
      failure === "exception"
        ? async () => {
            throw new Error("object deletion failed");
          }
        : async () =>
            Result.err(
              new OrganizationFileUsageError({
                message: "Ledger unavailable",
                reason: "storage_unavailable",
              }),
            );

    const claimed = await reconcileBufferObjectCleanupIntents({
      deleteObject,
      limit: 1,
      safeDb,
    });

    expect(claimed).toBe(1);
    expect(retired).toBe(0);
  },
);

test("stops an in-flight object cleanup when the scheduler aborts", async () => {
  const updates: UpdateValues[] = [];
  let deletionStarted: (() => void) | undefined;
  const started = new Promise<void>((resolve) => {
    deletionStarted = resolve;
  });
  s3DeleteMock.mockImplementation(async (_key, signal: AbortSignal) => {
    deletionStarted?.();
    return await new Promise<never>((_resolve, reject) => {
      signal.addEventListener(
        "abort",
        () =>
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : new DOMException("Aborted", "AbortError"),
          ),
        { once: true },
      );
    });
  });
  const controller = new AbortController();
  const reconciliation = reconcileStaleBufferIntentsGlobally({
    safeDb: createReconciliationSafeDb(updates),
    limit: 1,
    signal: controller.signal,
    deleteObject: s3DeleteMock,
  });

  await started;
  controller.abort();

  const rejection: unknown = await rejectionOf(reconciliation);
  expect(rejection).toMatchObject({
    message: "The operation was aborted.",
    name: "AbortError",
  });
  expect(updates).toHaveLength(1);
  expect(updates.at(0)).toEqual(
    expect.objectContaining({ status: "scanning" }),
  );
  expect(s3DeleteMock.mock.calls.at(0)?.at(1)).toMatchObject({ aborted: true });
});
