/**
 * Deleting a document records which stored files to erase and hands that work
 * to a queue. The hand-off can be lost, so a sweep hands over again whatever is
 * still owed: without it the files of a deleted document would stay for good.
 */

import { panic } from "better-result";
import { Queue } from "bullmq";
import type { Job } from "bullmq";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { eq } from "drizzle-orm";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  entityDeletionCleanupRequests,
  entityDeletionEffectChunks,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { createBullMqJobId } from "@/api/lib/bullmq-job-id";
import { enqueuePendingEntityDeletionCleanupRequests } from "@/api/lib/entity-deletion-cleanup-queue";
import {
  claimNextEntityDeletionEffectChunk,
  completeEntityDeletionEffectChunk,
  ensureEntityDeletionEffectChunks,
  failEntityDeletionEffectChunk,
} from "@/api/lib/entity-deletion-effect-store";
import type { EntityDeletionEffectDb } from "@/api/lib/entity-deletion-effect-store";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

type RequestId = SafeId<"entityDeletionCleanupRequest">;

const PAST = new Date("2026-11-01T00:00:00Z");
const organizationId = mintAuthProviderId<"organization">();

let testDb: TestDatabase;
let db: EntityDeletionEffectDb;
let handedOver: string[];

// timeout: starting the test database initializes the PGlite schema
beforeAll(async () => {
  testDb = await getTestDb();
  db = asTestRaw<EntityDeletionEffectDb>(testDb);
}, 120_000);

beforeEach(() => {
  handedOver = [];
  // The queue still holds the failed job of every request; a hand-off runs it
  // again under the same id.
  spyOn(Queue.prototype, "getJob").mockImplementation(async (jobId) =>
    asTestRaw<Job>({
      getState: async () => "failed",
      retry: async () => {
        handedOver.push(jobId);
      },
    }),
  );
});

afterEach(async () => {
  mock.restore();
  await testDb
    .delete(entityDeletionCleanupRequests)
    .where(eq(entityDeletionCleanupRequests.organizationId, organizationId));
});

afterAll(async () => {
  await releaseTestDb();
});

/** The files of one deleted document, recorded for erasure. */
const seedDeletion = async (): Promise<RequestId> => {
  const id = createSafeId<"entityDeletionCleanupRequest">();
  await testDb.insert(entityDeletionCleanupRequests).values({
    id,
    organizationId,
    s3Keys: [`${organizationId}/${id}/original.pdf`],
    workspaceId: createSafeId<"workspace">(),
  });
  return id;
};

/** A worker has started on the files. */
const claimed = async () => {
  const id = await seedDeletion();
  await ensureEntityDeletionEffectChunks(id, db);
  const claim = await claimNextEntityDeletionEffectChunk(id, db);
  return { claim: claim ?? panic("The files could not be claimed"), id };
};

const failed = async () => {
  const { claim, id } = await claimed();
  await failEntityDeletionEffectChunk(claim, new Error("503 Slow Down"), db);
  return id;
};

const setChunk = async (
  id: RequestId,
  change: Partial<typeof entityDeletionEffectChunks.$inferInsert>,
) =>
  await testDb
    .update(entityDeletionEffectChunks)
    .set(change)
    .where(eq(entityDeletionEffectChunks.requestId, id));

const jobOf = (id: RequestId) => createBullMqJobId(id, "storage-cleanup");

test("files of deleted documents that are still owed are handed over again, and no others", async () => {
  const neverStarted = await seedDeletion();
  const retryDue = await failed();
  await setChunk(retryDue, { nextAttemptAt: PAST });
  const workerDied = await claimed();
  await setChunk(workerDied.id, { leaseExpiresAt: PAST });
  const retryLater = await failed();
  const beingErased = await claimed();
  const erased = await claimed();
  await completeEntityDeletionEffectChunk(erased.claim, db);

  const count = await enqueuePendingEntityDeletionCleanupRequests(db);

  expect(count).toBe(handedOver.length);
  const ours = [
    neverStarted,
    retryDue,
    workerDied.id,
    retryLater,
    beingErased.id,
    erased.id,
  ].map(jobOf);
  // Other files of this run may have left requests of their own.
  expect(handedOver.filter((job) => ours.includes(job)).toSorted()).toEqual(
    [neverStarted, retryDue, workerDied.id].map(jobOf).toSorted(),
  );
});

test("a hand-over the queue refuses is reported, and the files stay owed", async () => {
  const id = await seedDeletion();
  const refusal = new Error("Connection is closed");
  spyOn(Queue.prototype, "getJob").mockRejectedValue(refusal);

  expect(
    await rejectionOf(enqueuePendingEntityDeletionCleanupRequests(db)),
  ).toBe(refusal);

  const [request] = await testDb
    .select({
      s3Keys: entityDeletionCleanupRequests.s3Keys,
      status: entityDeletionCleanupRequests.status,
    })
    .from(entityDeletionCleanupRequests)
    .where(eq(entityDeletionCleanupRequests.id, id));
  expect(request).toEqual({
    s3Keys: [`${organizationId}/${id}/original.pdf`],
    status: "pending",
  });
});
