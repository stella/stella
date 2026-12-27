import { panic, Result } from "better-result";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { and, eq, inArray, sql } from "drizzle-orm";

import { createTestClock } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import {
  createScriptBackfillRuntime,
  onSuppliedSlot,
} from "@/api/db/backfill-runtime";
import type { SafeDb } from "@/api/db/safe-db";
import {
  bufferObjectCleanupIntents,
  databaseBackfillStates,
  entities,
  legalHolds,
  owedWork,
  pendingUploads,
  schedulerJobs,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import { envBase } from "@/api/env-base";
import entityCreateTree from "@/api/handlers/uploads/entity-create-tree";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { reconcileBufferObjectCleanupIntents } from "@/api/lib/buffer-intent-reconciliation";
import { deleteOrganizationFileWithSignal } from "@/api/lib/files/delete-organization-file";
import {
  drainOwedWork,
  OWED_WORK_MAX_ATTEMPTS,
} from "@/api/lib/idempotency/owed-work";
import { logger } from "@/api/lib/observability/logger";
import { TEMP_UPLOAD_TAGGING } from "@/api/lib/s3";
import { copyObject } from "@/api/lib/s3-presign";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import { DECLARED_SCHEDULER_JOBS } from "@/api/lib/scheduler/jobs";
import { runJob } from "@/api/lib/scheduler/runner";
import {
  BACKFILL_HELD_UPLOADS_TASK,
  createHeldUploadBackfill,
} from "@/api/lib/scheduler/tasks/held-upload-backfill";
import { OWED_WORKS } from "@/api/lib/scheduler/tasks/owed-work";
import { heldUploadWork } from "@/api/lib/uploads/held-upload-work";
import { reservePresignedUpload } from "@/api/lib/uploads/reserve-presigned-upload";
import { tmpUploadKey } from "@/api/lib/uploads/runtime";
import {
  placeLegalHold,
  releaseLegalHold,
} from "@/api/lib/workspaces/legal-holds/lifecycle";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import type { FakeS3 } from "@/api/tests/helpers/fake-s3";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import { installRecordingAnalytics } from "@/api/tests/helpers/recording-telemetry";
import { heldSchedulerLease } from "@/api/tests/helpers/scheduler-lease";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestIds,
  setupRlsTestData,
} from "@/api/tests/security/rls-helpers";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import { getTestDb, releaseTestDb } from "@/api/tests/security/test-utils";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const HELD_TAGGING = "stella-upload-stage=held";
const testState = createTestState({ file: import.meta.path, config: envBase });

let testDb: TestDatabase;
let ids: TestIds;
let store: FakeS3;

// timeout: starting the test database initializes the PGlite schema
testState.beforeAll(async () => {
  testDb = await getTestDb();
  testState.setConfig("FEATURE_FILE_USAGE_LIMITS", false);
}, 120_000);

beforeEach(async () => {
  // Organizations, people and matters of its own for every test.
  ids = createTestIds();
  await setupRlsTestData(testDb, ids);
  // The fixture's own upload is no part of these cases.
  await testDb
    .delete(pendingUploads)
    .where(inArray(pendingUploads.organizationId, [ids.orgA, ids.orgB]));
  store = startFakeS3();
});

afterEach(async () => {
  store.stop();
  await testDb.delete(owedWork);
  await testDb.delete(bufferObjectCleanupIntents);
  await testDb
    .delete(legalHolds)
    .where(inArray(legalHolds.organizationId, [ids.orgA, ids.orgB]));
  await testDb
    .delete(schedulerJobs)
    .where(eq(schedulerJobs.id, SCHEDULER_BACKFILL_IDS.heldUploads));
  await testDb
    .delete(databaseBackfillStates)
    .where(eq(databaseBackfillStates.name, SCHEDULER_BACKFILL_IDS.heldUploads));
});

afterAll(async () => {
  await releaseTestDb();
});

const memberDb = () =>
  asTestRaw<SafeDb>(
    createSafeDb(testDb, [ids.wsA1, ids.wsA2], ids.orgA, ids.userA1),
  );

const stagedKey = (
  uploadId: SafeId<"pendingUpload">,
  workspaceId = ids.wsA1,
): string => tmpUploadKey({ organizationId: ids.orgA, workspaceId, uploadId });
const stored = (key: string) => `${envBase.S3_BUCKET}/${key}`;

/** What a PUT to the upload's signed URL leaves. */
const put = (uploadId: SafeId<"pendingUpload">) => {
  const id = stored(stagedKey(uploadId));
  store.put(envBase.S3_BUCKET, stagedKey(uploadId), "content");
  store.tags.set(id, TEMP_UPLOAD_TAGGING);
  return id;
};

type StagedUpload = {
  /** Hours since the upload was reserved. */
  age: number;
  status?: (typeof pendingUploads.$inferInsert)["status"];
  organizationId?: SafeId<"organization">;
  workspaceId?: SafeId<"workspace">;
};

const stage = async ({
  age,
  status = "pending",
  organizationId = ids.orgA,
  workspaceId = ids.wsA1,
}: StagedUpload) => {
  const id = createSafeId<"pendingUpload">();
  await testDb.insert(pendingUploads).values({
    id,
    organizationId,
    workspaceId,
    userId: ids.userA1,
    purpose: "entity_create",
    purposeData: { type: "entity_create", propertyId: ids.filePropertyA1 },
    declaredName: "Lease.pdf",
    declaredMime: "application/pdf",
    declaredSize: 7,
    declaredSha256: "a".repeat(64),
    status,
    createdAt: sql`now() - make_interval(hours => ${age}::int)`,
    expiresAt: sql`now() - make_interval(hours => ${age}::int) + interval '45 minutes'`,
  });
  return id;
};

const HOLD_LEVELS = ["matter", "entity"] as const;
type HoldLevel = (typeof HOLD_LEVELS)[number];

const holdScope = async (level: HoldLevel) => {
  if (level === "matter") {
    return { type: "matter" as const, workspaceId: ids.wsA1 };
  }
  const entityId = createSafeId<"entity">();
  await testDb.insert(entities).values({
    id: entityId,
    workspaceId: ids.wsA1,
    name: "Held",
    kind: "document",
  });
  return { type: "entity" as const, workspaceId: ids.wsA1, entityId };
};

/** Places a hold as the member does; answers its release. */
const hold = async (level: HoldLevel = "matter") => {
  const scope = await holdScope(level);
  const change = {
    organizationId: ids.orgA,
    actorId: ids.userA1,
    scope,
    reason: "Preserve matter evidence",
    recordAuditEvent: auditRecorderDouble(),
  };
  const placed = Result.unwrap(
    await memberDb()(async (tx) => await placeLegalHold({ ...change, tx })),
  );
  const holdId = placed.isOk()
    ? placed.value.id
    : panic("The hold was refused", placed.error);
  return async () => {
    const released = Result.unwrap(
      await memberDb()(
        async (tx) => await releaseLegalHold({ ...change, tx, holdId }),
      ),
    );
    if (released.isErr()) {
      panic("The release was refused", released.error);
    }
  };
};

/** Issues one upload the way the upload endpoints do. */
const reserve = async () => {
  const reservation = reservePresignedUpload({
    safeDb: memberDb(),
    organizationId: ids.orgA,
    workspaceId: ids.wsA1,
    userId: ids.userA1,
    purposeData: { type: "entity_version", entityId: ids.entityA1 },
    file: {
      name: "Lease.pdf",
      mimeType: "application/pdf",
      size: 7,
      sha256Hex: "a".repeat(64),
    },
  });
  const step = await reservation.next();
  return step.done === true
    ? step.value
    : panic("The reservation failed", step.value);
};

const owedUploads = async () =>
  (
    await testDb
      .select({ id: owedWork.sourceId })
      .from(owedWork)
      .where(eq(owedWork.kind, "held_upload"))
  ).map(({ id }) => id);

const isDueNow = async (uploadId: SafeId<"pendingUpload">) =>
  (await testDb.$count(
    owedWork,
    and(eq(owedWork.sourceId, uploadId), sql`${owedWork.runAt} <= now()`),
  )) === 1;

/** The scheduler's run, once the deadlines passed. */
const runOwed = async () => {
  await testDb
    .update(owedWork)
    .set({ runAt: sql`now() - interval '1 minute'` });
  return await drainOwedWork({
    db: executeRowsDatabase(testDb),
    works: OWED_WORKS,
    limit: 50,
    signal: new AbortController().signal,
  });
};

const runCleanup = async () => {
  await testDb
    .update(bufferObjectCleanupIntents)
    .set({ nextAttemptAt: new Date(0) });
  type Options = Parameters<typeof reconcileBufferObjectCleanupIntents>[0];
  type FileUsageDb = NonNullable<
    NonNullable<
      Parameters<typeof deleteOrganizationFileWithSignal>[2]
    >["fileUsageDb"]
  >;
  await reconcileBufferObjectCleanupIntents({
    safeDb: asTestRaw<Options["safeDb"]>(
      async (run: (tx: unknown) => Promise<unknown>) =>
        Result.ok(await testDb.transaction(async (tx) => await run(tx))),
    ),
    limit: 100,
    deleteObject: async (key, signal) =>
      await deleteOrganizationFileWithSignal(key, signal, {
        fileUsageDb: asTestRaw<FileUsageDb>(testDb),
      }),
  });
};

test.each(HOLD_LEVELS)(
  "a hold on the %s owes the keeping of the matter's staged uploads",
  async (level) => {
    const early = await stage({ age: 0 });
    // Past its deadline, but a slow PUT may still arrive.
    const recent = await stage({ age: 3 });
    const late = await stage({ age: 20 });
    const rejected = await stage({ age: 20, status: "rejected" });
    // Published, gone before the hold, or another matter's.
    await stage({ age: 20, status: "finalized" });
    await stage({ age: 49 });
    await stage({ age: 20, workspaceId: ids.wsA2 });

    await hold(level);

    expect((await owedUploads()).toSorted()).toEqual(
      [early, late, recent, rejected].toSorted(),
    );
    expect(await isDueNow(early)).toBe(false);
    expect(await isDueNow(recent)).toBe(false);
    expect(await isDueNow(late)).toBe(true);
    expect(await isDueNow(rejected)).toBe(true);
  },
);

test.each(HOLD_LEVELS)(
  "an upload issued while a hold is on the %s is owed too",
  async (level) => {
    await hold(level);
    const { uploadId } = Result.unwrap(await reserve());
    expect(await owedUploads()).toEqual([uploadId]);
    expect(await isDueNow(uploadId)).toBe(false);
  },
);

test("an upload no hold concerns owes nothing", async () => {
  Result.unwrap(await reserve());
  expect(await owedUploads()).toEqual([]);
});

test("a folder issued in a held matter owes each of its files", async () => {
  await hold();
  const files = ["Lease.pdf", "Annex.pdf"].map((name) => ({
    key: name,
    name,
    mimeType: "application/pdf",
    size: 7,
    sha256Hex: "a".repeat(64),
  }));
  const answer = await entityCreateTree.handler(
    createTestHandlerContext<Parameters<typeof entityCreateTree.handler>[0]>({
      safeDb: memberDb(),
      scopedDb: NO_DB,
      audit: async () => undefined,
      session: { activeOrganizationId: ids.orgA },
      user: { id: ids.userA1 },
      workspaceId: ids.wsA1,
      body: { propertyId: ids.filePropertyA1, directories: [], files },
    }),
  );
  if (!("files" in answer)) {
    return panic("The folder was refused", answer);
  }
  expect((await owedUploads()).toSorted()).toEqual(
    answer.files.map(({ uploadId }) => String(uploadId)).toSorted(),
  );
});

test("a held file leaves the expiry, and is deleted once the hold ends", async () => {
  const uploadId = await stage({ age: 1 });
  const release = await hold();
  // The last PUT the URL admitted brought the expiring tag with it.
  const id = put(uploadId);
  const analytics = installRecordingAnalytics();
  try {
    expect(await runOwed()).toMatchObject({ done: 1, retried: 0, dropped: 0 });
    expect(store.tags.get(id)).toBe(HELD_TAGGING);
    expect(await owedUploads()).toEqual([]);

    await runCleanup();
    expect(store.objects.has(id)).toBe(true);
    expect(analytics.exceptions()).toEqual([]);
  } finally {
    analytics.restore();
  }

  await release();
  await runCleanup();
  expect(store.objects.has(id)).toBe(false);
  expect(await testDb.$count(bufferObjectCleanupIntents)).toBe(0);
});

test("an archived matter's upload is kept too", async () => {
  const uploadId = await stage({ age: 1 });
  await hold();
  await testDb
    .update(workspaces)
    .set({ status: "archived" })
    .where(eq(workspaces.id, ids.wsA1));
  const id = put(uploadId);
  await runOwed();
  expect(store.tags.get(id)).toBe(HELD_TAGGING);
});

test("a hold released first leaves the file to the expiry", async () => {
  const uploadId = await stage({ age: 1 });
  const id = put(uploadId);
  const release = await hold();
  await release();
  expect(await runOwed()).toMatchObject({ done: 1, retried: 0, dropped: 0 });
  expect(store.tags.get(id)).toBe(TEMP_UPLOAD_TAGGING);
  expect(await testDb.$count(bufferObjectCleanupIntents)).toBe(0);
});

test("an upload nobody sent a file for ends the work", async () => {
  await stage({ age: 1 });
  await hold();
  expect(await runOwed()).toMatchObject({ done: 1, retried: 0, dropped: 0 });
  expect(await testDb.$count(bufferObjectCleanupIntents)).toBe(0);
});

test("a second hold leaves the work a first one owes as it is", async () => {
  const uploadId = await stage({ age: 1 });
  const release = await hold();
  await hold("entity");
  expect(await owedUploads()).toEqual([uploadId]);
  await release();
  const id = put(uploadId);
  await runOwed();
  expect(store.tags.get(id)).toBe(HELD_TAGGING);
});

type StopPoint = "after a refused tag" | "after the tag";

/** Carries the work to the point where its process ends. */
const stopAt = async (point: StopPoint, uploadId: SafeId<"pendingUpload">) => {
  if (point === "after a refused tag") {
    store.failNext({ method: "TAG", code: "AccessDenied", status: 403 });
  }
  const [row] = await testDb
    .select()
    .from(owedWork)
    .where(eq(owedWork.sourceId, uploadId));
  // Attempted without the runner, so nothing records how it ended.
  const outcome = await heldUploadWork.attempt(
    row ?? panic("The upload owes no work"),
    executeRowsDatabase(testDb),
  );
  expect(Result.isError(outcome)).toBe(point === "after a refused tag");
};

test("a hold released during the tag request does not wait, and the file goes", async () => {
  const uploadId = await stage({ age: 1 });
  const id = put(uploadId);
  const release = await hold();
  const tagging = store.holdNext({ method: "TAG", keyIncludes: uploadId });
  const working = runOwed();
  await tagging.reached;
  // Its own transaction: it would wait here for one left open by the work.
  await release();
  tagging.release();
  expect(await working).toMatchObject({ done: 1, retried: 0, dropped: 0 });

  expect(store.tags.get(id)).toBe(HELD_TAGGING);
  await runCleanup();
  expect(store.objects.has(id)).toBe(false);
  expect(await testDb.$count(bufferObjectCleanupIntents)).toBe(0);
});

test("a cleanup that takes the file during the tag request leaves nothing behind", async () => {
  const uploadId = await stage({ age: 1 });
  const id = put(uploadId);
  const release = await hold();
  const tagging = store.holdNext({ method: "TAG", keyIncludes: uploadId });
  const working = runOwed();
  await tagging.reached;
  await release();
  await runCleanup();
  expect(store.objects.has(id)).toBe(false);
  tagging.release();
  expect(await working).toMatchObject({ done: 1, retried: 0, dropped: 0 });
  expect(store.objects.has(id)).toBe(false);
  expect(await testDb.$count(bufferObjectCleanupIntents)).toBe(0);
});

test.each(["after a refused tag", "after the tag"] as const)(
  "work that ends %s keeps the file while a hold does, and no longer",
  async (point) => {
    const uploadId = await stage({ age: 1 });
    const id = put(uploadId);
    const release = await hold();
    await stopAt(point, uploadId);
    await runCleanup();
    expect(store.objects.has(id)).toBe(true);

    // The next run does it again and owes the one deletion still.
    expect(await runOwed()).toMatchObject({ done: 1, retried: 0, dropped: 0 });
    expect(store.tags.get(id)).toBe(HELD_TAGGING);
    expect(await testDb.$count(bufferObjectCleanupIntents)).toBe(1);

    await release();
    await runCleanup();
    expect(store.objects.has(id)).toBe(false);
    expect(await testDb.$count(bufferObjectCleanupIntents)).toBe(0);
  },
);

test.each(["after a refused tag", "after the tag"] as const)(
  "a hold released before work that ended %s runs again lets the file go",
  async (point) => {
    const uploadId = await stage({ age: 1 });
    const id = put(uploadId);
    const release = await hold();
    await stopAt(point, uploadId);
    await release();
    expect(await runOwed()).toMatchObject({ done: 1, retried: 0, dropped: 0 });
    await runCleanup();
    expect(store.objects.has(id)).toBe(false);
    expect(await testDb.$count(bufferObjectCleanupIntents)).toBe(0);
  },
);

/** Lets the time until the work's next run pass; answers how long it was. */
const passToNextRun = async (): Promise<number> => {
  const [waited] = await testDb
    .select({
      minutes: sql<string>`extract(epoch FROM ${owedWork.runAt} - now()) / 60`,
    })
    .from(owedWork);
  const minutes = Math.max(Number(waited?.minutes), 0);
  await testDb.update(owedWork).set({
    runAt: sql`now()`,
    keepUntil: sql`${owedWork.keepUntil} - make_interval(secs => ${minutes * 60}::float8)`,
  });
  return minutes;
};

test("a tag refused every time is tried until the first expiry, and reported once", async () => {
  const uploadId = await stage({ age: 7 });
  put(uploadId);
  await hold();
  store.failNext({
    method: "TAG",
    code: "AccessDenied",
    status: 403,
    times: 1000,
  });
  const minutesLeft = async () => {
    const [row] = await testDb
      .select({
        minutes: sql<string>`extract(epoch FROM ${owedWork.keepUntil} - now()) / 60`,
      })
      .from(owedWork);
    return row === undefined ? null : Number(row.minutes);
  };
  const analytics = installRecordingAnalytics();
  try {
    let lastTryBeforeExpiry = await minutesLeft();
    let tries = 0;
    for (;;) {
      await passToNextRun();
      const left = await minutesLeft();
      const run = await drainOwedWork({
        db: executeRowsDatabase(testDb),
        works: OWED_WORKS,
        limit: 50,
        signal: new AbortController().signal,
      });
      if (run.dropped === 1) {
        break;
      }
      expect(run).toMatchObject({ done: 0, retried: 1 });
      expect(analytics.exceptions()).toEqual([]);
      lastTryBeforeExpiry = left;
      tries += 1;
    }
    expect(tries).toBeGreaterThan(OWED_WORK_MAX_ATTEMPTS);
    expect(lastTryBeforeExpiry).toBeLessThanOrEqual(60);
    expect(analytics.exceptions()).toHaveLength(1);
    expect(await owedUploads()).toEqual([]);
  } finally {
    analytics.restore();
  }
});

test.each([
  { after: "0 microseconds", hours: 24 },
  { after: "1 microsecond", hours: 48 },
])(
  "an upload reserved $after after midnight may expire at the midnight $hours hours on",
  async ({ after, hours }) => {
    const uploadId = await stage({ age: 0 });
    const midnight = sql`date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;
    await testDb
      .update(pendingUploads)
      .set({ createdAt: sql`${midnight} + ${after}::interval` })
      .where(eq(pendingUploads.id, uploadId));
    await hold();
    const rows = await testDb
      .select({
        matches: sql<boolean>`${owedWork.keepUntil} = ${midnight} + make_interval(hours => ${hours}::int)`,
      })
      .from(owedWork);
    expect(rows).toEqual([{ matches: true }]);
  },
);

test("the member who places a hold or reserves an upload may only add the work", async () => {
  await hold();
  Result.unwrap(await reserve());
  expect(await owedUploads()).toHaveLength(1);
  const role = Result.unwrap(
    await memberDb()(
      async (tx) => await tx.execute(sql`SELECT current_user::text AS name`),
    ),
  );
  expect(JSON.stringify(role)).toContain('"name":"stella"');
  // The rows are the scheduler's: the request role neither reads nor changes one.
  const read = await memberDb()(
    async (tx) => await tx.select({ id: owedWork.sourceId }).from(owedWork),
  );
  expect(Result.isError(read)).toBe(true);
});

test("the document published from a held upload carries no upload tag", async () => {
  const uploadId = await stage({ age: 1 });
  const id = put(uploadId);
  await hold();
  await runOwed();
  expect(store.tags.get(id)).toBe(HELD_TAGGING);
  const published = `${ids.orgA}/${ids.wsA1}/${Bun.randomUUIDv7()}.pdf`;
  Result.unwrap(await copyObject(stagedKey(uploadId), published));
  expect(store.objects.has(stored(published))).toBe(true);
  expect(store.tags.has(stored(published))).toBe(false);
});

/** A hold as a server that did not owe the keeping of uploads placed it. */
const holdPlacedBefore = async (
  organizationId: SafeId<"organization">,
  workspaceId: SafeId<"workspace">,
) => {
  await testDb.insert(legalHolds).values({
    organizationId,
    scopeType: "matter",
    workspaceId,
    reason: "Preserve matter evidence",
    placedBy: ids.userA1,
  });
};

const backfillTask = (
  clock: ReturnType<typeof createTestClock>,
  verdict: "normal" | "stop",
) =>
  createHeldUploadBackfill({
    pageRows: 2,
    readVerdict: async () => ({ kind: verdict, signals: [] }),
    observeStatus: () => {},
    clock: () => clock.now(),
    // PGlite has one session and cannot exercise PostgreSQL advisory locks.
    createRuntime: (options) =>
      createScriptBackfillRuntime(
        onSuppliedSlot(options, {
          tryAcquire: async () => true,
          release: () => {},
        }),
      ),
  });

/** Runs the backfill as the scheduler does, until its job retires. */
const runBackfill = async () => {
  const clock = createTestClock();
  const db = executeRowsDatabase(testDb);
  const task = backfillTask(clock, "normal");
  await testDb.insert(schedulerJobs).values({
    id: SCHEDULER_BACKFILL_IDS.heldUploads,
    task: BACKFILL_HELD_UPLOADS_TASK,
    description: "Held upload backfill fixture",
    ...heldSchedulerLease("test-lease"),
    nextRunAt: new Date(clock.now()),
    schedule: { type: "interval", everyMs: 60_000 },
  });
  for (let runs = 1; runs < 20; runs += 1) {
    const job =
      (
        await testDb
          .select()
          .from(schedulerJobs)
          .where(eq(schedulerJobs.id, SCHEDULER_BACKFILL_IDS.heldUploads))
      ).at(0) ?? panic("Missing fixture job");
    if (job.payload?.["completed"] === true) {
      expect(job.enabled).toBe(false);
      return;
    }
    const outcome = await task({
      db,
      job,
      payload: job.payload,
      dueAt: DueSlot.of(job),
      runId: createSafeId<"schedulerJobRun">(),
      signal: new AbortController().signal,
      logger,
      scheduleContinuation: () => {},
    });
    if (outcome?.isErr() === true) {
      panic("The backfill failed", outcome.error);
    }
  }
  panic("The backfill did not retire");
};

const owedRows = async () =>
  await testDb.select().from(owedWork).orderBy(owedWork.sourceId);

test("uploads open under a hold from before are owed once, whatever their organization", async () => {
  const held = [
    await stage({ age: 0 }),
    await stage({ age: 3 }),
    await stage({ age: 20 }),
    await stage({ age: 20, status: "rejected" }),
    await stage({
      age: 20,
      organizationId: ids.orgB,
      workspaceId: ids.wsB1,
    }),
  ];
  // Published, gone from the bucket, or of a matter without a hold.
  await stage({ age: 20, status: "finalized" });
  await stage({ age: 49 });
  await stage({ age: 20, workspaceId: ids.wsA2 });
  await holdPlacedBefore(ids.orgA, ids.wsA1);
  await holdPlacedBefore(ids.orgB, ids.wsB1);
  expect(await owedUploads()).toEqual([]);

  await runBackfill();
  expect((await owedUploads()).toSorted()).toEqual(held.toSorted());

  // A second pass over the same uploads leaves the work as it is.
  const first = await owedRows();
  await testDb
    .delete(schedulerJobs)
    .where(eq(schedulerJobs.id, SCHEDULER_BACKFILL_IDS.heldUploads));
  await testDb
    .delete(databaseBackfillStates)
    .where(eq(databaseBackfillStates.name, SCHEDULER_BACKFILL_IDS.heldUploads));
  await runBackfill();
  expect(await owedRows()).toEqual(first);
});

test("a hold and an upload from before keep the file past the expiry", async () => {
  const uploadId = await stage({ age: 20 });
  const id = put(uploadId);
  await holdPlacedBefore(ids.orgA, ids.wsA1);
  await runBackfill();
  await runOwed();
  expect(store.tags.get(id)).toBe(HELD_TAGGING);
  expect(store.objects.has(id)).toBe(true);
});

test("a pass held for load is due again within minutes", async () => {
  await stage({ age: 20 });
  await holdPlacedBefore(ids.orgA, ids.wsA1);
  const clock = createTestClock();
  const { schedule } =
    DECLARED_SCHEDULER_JOBS.find(
      ({ id }) => id === SCHEDULER_BACKFILL_IDS.heldUploads,
    ) ?? panic("The backfill is not declared");
  const [job = panic("Missing fixture job")] = await testDb
    .insert(schedulerJobs)
    .values({
      id: SCHEDULER_BACKFILL_IDS.heldUploads,
      task: BACKFILL_HELD_UPLOADS_TASK,
      description: "Held upload backfill fixture",
      ...heldSchedulerLease("test-lease"),
      nextRunAt: new Date(clock.now()),
      schedule,
    })
    .returning();
  const outcome = await runJob({
    db: executeRowsDatabase(testDb),
    heartbeatIntervalMs: 1000,
    job,
    leaseMs: 60_000,
    maxRuntimeMs: 60_000,
    registry: new Map([
      [BACKFILL_HELD_UPLOADS_TASK, backfillTask(clock, "stop")],
    ]),
    runnerId: "test-runner",
    signal: undefined,
  });
  expect(outcome).toBe("success");
  expect(await owedUploads()).toEqual([]);

  const [after = panic("Missing fixture job")] = await testDb
    .select()
    .from(schedulerJobs)
    .where(eq(schedulerJobs.id, SCHEDULER_BACKFILL_IDS.heldUploads));
  expect(after.enabled).toBe(true);
  expect(
    after.nextRunAt.getTime() -
      (after.lastSuccessAt ?? panic("The run was not recorded")).getTime(),
  ).toBeLessThanOrEqual(5 * 60 * 1000);
});

test("an organization whose holds are all released owes nothing", async () => {
  await stage({ age: 20 });
  const release = await hold();
  await release();
  await testDb.delete(owedWork);
  await runBackfill();
  expect(await owedUploads()).toEqual([]);
});
