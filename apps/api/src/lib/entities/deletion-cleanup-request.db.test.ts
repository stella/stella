import { panic } from "better-result";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from "bun:test";
import { and, asc, eq } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  entityDeletionCleanupRequests,
  entityDeletionEffectChunks,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { S3_DELETION_EFFECT_CHUNK_SIZE } from "@/api/lib/destructive-effect-chunks";
import {
  claimNextEntityDeletionEffectChunk,
  completeEntityDeletionEffectChunk,
  ensureEntityDeletionEffectChunks,
  type EntityDeletionEffectDb,
  failEntityDeletionEffectChunk,
} from "@/api/lib/entity-deletion-effect-store";
import { TimeoutError } from "@/api/lib/errors/tagged-errors";
import {
  installHermeticOrganizationFileDeletionDb,
  type OrganizationFileDeletionDb,
} from "@/api/lib/files/organization-file-deletion-db";
import { deleteS3Keys } from "@/api/lib/files/utils";
import { type FakeS3, startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { holdFile } from "@/api/tests/helpers/held-file";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { holdFreeFileDeletionDb } from "@/api/tests/hold-free-file-deletion-db";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

import { processEntityDeletionCleanupRequest } from "./deletion-cleanup-request";

type RequestId = SafeId<"entityDeletionCleanupRequest">;

let database: TestDatabase;
let ids: TestIds;
let storage: FakeS3;

// timeout: migrates and seeds the shared test database on a first run.
beforeAll(async () => {
  database = await getTestDb();
}, 120_000);

beforeEach(async () => {
  // By default a test process deletes files as if nothing were held.
  installHermeticOrganizationFileDeletionDb(
    asTestRaw<OrganizationFileDeletionDb>(database),
  );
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

/** Documents were deleted, and one file more than a chunk holds is owed. */
const deleteDocuments = async () => {
  const keys = Array.from(
    { length: S3_DELETION_EFFECT_CHUNK_SIZE + 1 },
    () => `${ids.orgA}/${ids.wsA1}/${Bun.randomUUIDv7()}.pdf`,
  ).toSorted();
  for (const key of keys) {
    storage.put(envBase.S3_BUCKET, key, "content");
  }
  const requestId = createSafeId<"entityDeletionCleanupRequest">();
  await database.insert(entityDeletionCleanupRequests).values({
    id: requestId,
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    s3Keys: keys,
  });
  return { first: keys.at(0) ?? panic("Files are stored"), keys, requestId };
};

const storedOf = (keys: string[]) =>
  keys.filter((key) => storage.objects.has(`${envBase.S3_BUCKET}/${key}`));

const cleanUp = async (
  requestId: RequestId,
  storageDeleteTimeoutMs = 60_000,
) => {
  const db = asTestRaw<EntityDeletionEffectDb>(database);
  await processEntityDeletionCleanupRequest(requestId, {
    claimChunk: async (id) => await claimNextEntityDeletionEffectChunk(id, db),
    completeChunk: async (claim) =>
      await completeEntityDeletionEffectChunk(claim, db),
    deleteS3Keys,
    ensureChunks: async (id) => await ensureEntityDeletionEffectChunks(id, db),
    failChunk: async (claim, error) =>
      await failEntityDeletionEffectChunk(claim, error, db),
    storageDeleteTimeoutMs,
  });
};

/** The waiting time after a failure is over. */
const waitOver = async (requestId: RequestId) => {
  await database
    .update(entityDeletionEffectChunks)
    .set({ nextAttemptAt: new Date("2026-01-01T00:00:00.000Z") })
    .where(
      and(
        eq(entityDeletionEffectChunks.requestId, requestId),
        eq(entityDeletionEffectChunks.status, "failed"),
      ),
    );
};

const recordOf = async (requestId: RequestId) => {
  const requests = await database
    .select({
      error: entityDeletionCleanupRequests.errorMessage,
      status: entityDeletionCleanupRequests.status,
      s3Keys: entityDeletionCleanupRequests.s3Keys,
    })
    .from(entityDeletionCleanupRequests)
    .where(eq(entityDeletionCleanupRequests.id, requestId));
  const chunks = await database
    .select({
      error: entityDeletionEffectChunks.errorMessage,
      status: entityDeletionEffectChunks.status,
      s3Keys: entityDeletionEffectChunks.s3Keys,
    })
    .from(entityDeletionEffectChunks)
    .where(eq(entityDeletionEffectChunks.requestId, requestId))
    .orderBy(asc(entityDeletionEffectChunks.chunkIndex));
  return [...requests, ...chunks].map(({ s3Keys, ...row }) => ({
    ...row,
    named: s3Keys.length,
  }));
};

const GONE = { status: "completed", named: 0, error: null } as const;
const NOT_TRIED = { status: "pending", named: 1, error: null } as const;
const REFUSED = "Failed to delete S3 objects";

/** The whole request and its first chunk, still owed because of `error`. */
const owed = (keys: string[], error: string) =>
  [
    { status: "failed", named: keys.length, error },
    { status: "failed", named: S3_DELETION_EFFECT_CHUNK_SIZE, error },
  ] as const;

/** Once the waiting time is over, the rest goes, and the names with it. */
const expectRestErased = async (requestId: RequestId, keys: string[]) => {
  await waitOver(requestId);
  await cleanUp(requestId);
  expect(storedOf(keys)).toEqual([]);
  expect(await recordOf(requestId)).toEqual([GONE, GONE, GONE]);
};

test("the files of deleted documents are erased, and then their names too", async () => {
  const { keys, requestId } = await deleteDocuments();

  await cleanUp(requestId);

  expect(storedOf(keys)).toEqual([]);
  expect(await recordOf(requestId)).toEqual([GONE, GONE, GONE]);
});

test("a held file stays until the hold ends; every other file goes now", async () => {
  const { first, keys, requestId } = await deleteDocuments();
  const hold = await holdFile({ database, ids, objectKey: first });

  await cleanUp(requestId);

  expect(storedOf(keys)).toEqual([first]);
  expect(await recordOf(requestId)).toEqual([...owed(keys, REFUSED), GONE]);

  await hold.release();
  await expectRestErased(requestId, keys);
});

test("a file the storage does not delete stays owed, and goes after the waiting time", async () => {
  const { first, keys, requestId } = await deleteDocuments();
  storage.failNext({
    method: "DELETE",
    code: "AccessDenied",
    status: 403,
    key: first,
  });

  expect(await rejectionOf(cleanUp(requestId))).toMatchObject({
    message: REFUSED,
  });

  expect(storedOf(keys)).toEqual([first, ...keys.slice(-1)]);
  expect(await recordOf(requestId)).toEqual([
    ...owed(keys, REFUSED),
    NOT_TRIED,
  ]);

  // Before its time only what was never tried goes.
  await cleanUp(requestId);
  expect(storedOf(keys)).toEqual([first]);
  expect(await recordOf(requestId)).toEqual([...owed(keys, REFUSED), GONE]);
  await expectRestErased(requestId, keys);
});

test("a storage that does not answer in time leaves the files owed", async () => {
  const { first, keys, requestId } = await deleteDocuments();
  // The open deletion would keep the test's only connection, which the job
  // needs to record the failure.
  installHermeticOrganizationFileDeletionDb(holdFreeFileDeletionDb);
  const stalled = storage.holdNext({ method: "DELETE", keyIncludes: first });

  try {
    expect(await rejectionOf(cleanUp(requestId, 50))).toBeInstanceOf(
      TimeoutError,
    );
    expect(await recordOf(requestId)).toEqual([
      ...owed(
        keys,
        "entity-deletion-cleanup.storage-delete exceeded 50ms", // timeout under test
      ),
      NOT_TRIED,
    ]);
  } finally {
    // The abandoned deletion ends first, so that it cannot do the retry's work.
    await stalled.reached;
    stalled.release();
    await stalled.completed;
  }
  storage.put(envBase.S3_BUCKET, first, "content");
  await expectRestErased(requestId, keys);
});
