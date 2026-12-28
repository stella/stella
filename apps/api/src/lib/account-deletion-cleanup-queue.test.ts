import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  mock,
  test,
} from "bun:test";
import { and, asc, eq } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  accountDeletionEffectChunks,
  accountDeletionRequests,
  bufferObjectCleanupIntents,
  entities,
  legalHolds,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import type { AccountDeletionEffectDb } from "@/api/lib/account-deletion-effect-store";
import { recordAccountDeletionRequest } from "@/api/lib/account-deletion-steps";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { S3_DELETION_EFFECT_CHUNK_SIZE } from "@/api/lib/destructive-effect-chunks";
import {
  installHermeticOrganizationFileDeletionDb,
  type OrganizationFileDeletionDb,
} from "@/api/lib/files/organization-file-deletion-db";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { holdFreeFileDeletionDb } from "@/api/tests/hold-free-file-deletion-db";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import {
  createAccountDeletionCleanupRequestDeps,
  enqueueAccountDeletionCleanupJob,
  processAccountDeletionCleanupRequest,
} from "./account-deletion-cleanup-queue";

const PAST = new Date("2026-01-01T00:00:00.000Z");
const FAR_FUTURE = new Date("2100-01-01T00:00:00.000Z");

let database: TestDatabase;
let ids: TestIds;
let storage: FakeS3;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
  // By default a test process deletes files as if nothing were held.
  installHermeticOrganizationFileDeletionDb(
    asTestRaw<OrganizationFileDeletionDb>(database),
  );
}, 120_000);

beforeEach(async () => {
  storage = startFakeS3();
  ids = createTestIds();
  await setupRlsTestData(database, ids);
});

afterEach(() => {
  storage.stop();
});

afterAll(async () => {
  installHermeticOrganizationFileDeletionDb(holdFreeFileDeletionDb);
  await releaseTestDb();
});

/** One file more than a chunk holds, in the order the chunks take them. */
const storeFiles = () => {
  const keys = Array.from(
    { length: S3_DELETION_EFFECT_CHUNK_SIZE + 1 },
    () => `${ids.orgA}/${ids.wsA1}/${Bun.randomUUIDv7()}.pdf`,
  ).toSorted();
  for (const key of keys) {
    storage.put(envBase.S3_BUCKET, key, "content");
  }
  return keys;
};

const storedOf = (keys: string[]) =>
  keys.filter((key) => storage.objects.has(`${envBase.S3_BUCKET}/${key}`));

/** The member has deleted their account, and these files are still owed. */
const deleteAccount = async (
  s3KeysToDelete: string[],
  storageCleanupNotBefore: Date | null = null,
) => {
  const deletionRequestId = createSafeId<"accountDeletionRequest">();
  await database.transaction(async (tx) => {
    await recordAccountDeletionRequest({
      currentUserId: ids.userA1,
      deletionRequestId,
      organizationIds: [],
      retainedWorkspaceIds: [],
      s3KeysToDelete,
      storageCleanupNotBefore,
      taskReassignmentCount: 0,
      tx: testTransaction(tx),
      workspaceIds: [],
    });
  });
  return deletionRequestId;
};

const cleanUp = async (requestId: SafeId<"accountDeletionRequest">) => {
  await processAccountDeletionCleanupRequest(
    requestId,
    createAccountDeletionCleanupRequestDeps(
      asTestRaw<AccountDeletionEffectDb>(database),
    ),
  );
};

/** The waiting time after a failure is over. */
const waitOver = async (requestId: SafeId<"accountDeletionRequest">) => {
  await database
    .update(accountDeletionEffectChunks)
    .set({ nextAttemptAt: PAST })
    .where(
      and(
        eq(accountDeletionEffectChunks.requestId, requestId),
        eq(accountDeletionEffectChunks.status, "failed"),
      ),
    );
};

const recordOf = async (requestId: SafeId<"accountDeletionRequest">) => {
  const [request] = await database
    .select({
      status: accountDeletionRequests.status,
      storageCleanup: accountDeletionRequests.storageCleanup,
    })
    .from(accountDeletionRequests)
    .where(eq(accountDeletionRequests.id, requestId));
  const chunks = await database
    .select({
      status: accountDeletionEffectChunks.status,
      s3Keys: accountDeletionEffectChunks.s3Keys,
    })
    .from(accountDeletionEffectChunks)
    .where(eq(accountDeletionEffectChunks.requestId, requestId))
    .orderBy(asc(accountDeletionEffectChunks.chunkIndex));
  return {
    status: request?.status,
    named: request?.storageCleanup.s3Keys.length,
    chunks: chunks.map(({ s3Keys, status }) => ({
      status,
      named: s3Keys.length,
    })),
  };
};

const GONE = { status: "completed", named: 0 } as const;
const ERASED = { ...GONE, chunks: [GONE, GONE] };

/** A hold on a document of the matter, whose matter still names the file. */
const holdFile = async (objectKey: string) => {
  const entityId = createSafeId<"entity">();
  const holdId = createSafeId<"legalHold">();
  await database.insert(entities).values({
    id: entityId,
    workspaceId: ids.wsA1,
    kind: "document",
    name: "Held",
  });
  await database.insert(bufferObjectCleanupIntents).values({
    id: createSafeId<"pendingUpload">(),
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    objectKey,
    status: "orphaned",
  });
  await database.insert(legalHolds).values({
    id: holdId,
    organizationId: ids.orgA,
    scopeType: "entity",
    entityId,
    placedBy: ids.userA1,
    reason: "Preserve matter evidence",
  });
  return {
    release: async () => {
      await database
        .update(legalHolds)
        .set({
          releasedAt: PAST,
          releasedBy: ids.userA1,
          releaseReason: "The matter is closed",
        })
        .where(eq(legalHolds.id, holdId));
    },
  };
};

test("a deleted account's files are erased, and then their names too", async () => {
  const keys = storeFiles();
  const requestId = await deleteAccount(keys);

  await cleanUp(requestId);

  expect(storedOf(keys)).toEqual([]);
  expect(await recordOf(requestId)).toEqual(ERASED);
});

test("a held file stays until the hold ends; every other file goes now", async () => {
  const keys = storeFiles();
  const held = keys.at(0) ?? panic("Files are stored");
  const hold = await holdFile(held);
  const requestId = await deleteAccount(keys);

  await cleanUp(requestId);

  expect(storedOf(keys)).toEqual([held]);
  expect(await recordOf(requestId)).toEqual({
    status: "failed",
    named: keys.length,
    chunks: [{ status: "failed", named: S3_DELETION_EFFECT_CHUNK_SIZE }, GONE],
  });

  await hold.release();
  await waitOver(requestId);
  await cleanUp(requestId);

  expect(storedOf(keys)).toEqual([]);
  expect(await recordOf(requestId)).toEqual(ERASED);
});

test("a file the storage does not delete stays owed, and goes after the waiting time", async () => {
  const keys = storeFiles();
  const refused = keys.at(0) ?? panic("Files are stored");
  const requestId = await deleteAccount(keys);
  storage.failNext({
    method: "DELETE",
    code: "AccessDenied",
    status: 403,
    key: refused,
  });

  expect(await rejectionOf(cleanUp(requestId))).toMatchObject({
    message: "Failed to delete S3 objects",
  });
  expect(storedOf(keys)).toEqual([refused, ...keys.slice(-1)]);
  expect(await recordOf(requestId)).toEqual({
    status: "failed",
    named: keys.length,
    chunks: [
      { status: "failed", named: S3_DELETION_EFFECT_CHUNK_SIZE },
      { status: "pending", named: 1 },
    ],
  });

  await waitOver(requestId);
  await cleanUp(requestId);

  expect(storedOf(keys)).toEqual([]);
  expect(await recordOf(requestId)).toEqual(ERASED);
});

test("nothing is erased before the date the deletion names", async () => {
  const keys = storeFiles();
  const requestId = await deleteAccount(keys, FAR_FUTURE);

  await cleanUp(requestId);

  expect(storedOf(keys)).toEqual(keys);
  expect((await recordOf(requestId)).status).toBe("pending");
});

test("hands a kept terminal job back to the queue", async () => {
  const handOff = async (state: "completed" | "failed") => {
    const calls = {
      add: mock(async () => undefined),
      remove: mock(async () => undefined),
      retry: mock(async () => undefined),
    };
    await enqueueAccountDeletionCleanupJob({
      cleanupQueue: {
        add: calls.add,
        getJob: async () => ({
          getState: async () => state,
          remove: calls.remove,
          retry: calls.retry,
        }),
      },
      requestId: createSafeId<"accountDeletionRequest">(),
    });
    return calls;
  };

  const failed = await handOff("failed");
  expect(failed.retry).toHaveBeenCalledTimes(1);
  expect(failed.add).not.toHaveBeenCalled();

  const completed = await handOff("completed");
  expect(completed.remove).toHaveBeenCalledTimes(1);
  expect(completed.add).toHaveBeenCalledTimes(1);
});
