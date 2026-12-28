import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import { LEGAL_HOLD_ACTIVE } from "@stll/api-contract/legal-holds";

import {
  contactExtractionUploads,
  legalHolds,
  schedulerJobs,
  systemAuditRuns,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { withAggregateTransaction } from "@/api/lib/db/aggregate-lock";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  CONTACT_EXTRACTION_SWEEP_PAGE_SIZE,
  CONTACT_EXTRACTION_UPLOAD_GRACE_MS,
  createSweepContactExtractionUploadsTask,
  SWEEP_CONTACT_EXTRACTION_UPLOADS_TASK,
} from "@/api/lib/scheduler/tasks/contact-extraction-upload-sweep";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { contactExtractionUploadKey } from "@/api/lib/uploads/contact-extraction-upload";
import type { DeleteStagedObject } from "@/api/lib/uploads/staged-object-deletion";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import { requireNoHoldAcross } from "@/api/lib/workspaces/legal-holds/holds";
import { createLeasedSchedulerJobFixture } from "@/api/tests/helpers/leased-scheduler-job";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

const JOB_ID = "test.contacts.sweepExtractionUploads";
const DUE_AT = new Date("2026-12-18T00:00:00Z");

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

beforeEach(async () => {
  await testDb.delete(contactExtractionUploads);
  await testDb.delete(schedulerJobs).where(eq(schedulerJobs.id, JOB_ID));
  await testDb.insert(schedulerJobs).values(
    createLeasedSchedulerJobFixture({
      id: JOB_ID,
      task: SWEEP_CONTACT_EXTRACTION_UPLOADS_TASK,
      nextRunAt: DUE_AT,
    }),
  );
});

afterAll(async () => {
  await testDb.delete(contactExtractionUploads);
  await testDb.delete(schedulerJobs).where(eq(schedulerJobs.id, JOB_ID));
  await releaseRlsFixture();
});

const CUTOFF_MS = DUE_AT.getTime() - CONTACT_EXTRACTION_UPLOAD_GRACE_MS;

type Upload = typeof contactExtractionUploads.$inferInsert;

const uploadRow = (
  expiresAtMs: number,
  state: Pick<
    Upload,
    "claimToken" | "processingStartedAt" | "status" | "usedAt"
  > = {},
) => ({
  id: createSafeId<"contactExtractionUpload">(),
  organizationId: ids.orgA,
  userId: ids.userA1,
  declaredName: "source.docx",
  declaredMime: "application/octet-stream",
  declaredSize: 1,
  declaredSha256: "a".repeat(64),
  expiresAt: new Date(expiresAtMs),
  ...state,
});

const keyOf = (uploadId: SafeId<"contactExtractionUpload">) =>
  contactExtractionUploadKey({ organizationId: ids.orgA, uploadId });

const refusedByHold = () =>
  Result.err(
    new LegalHoldActiveError({
      code: LEGAL_HOLD_ACTIVE,
      holds: [],
      message: "Held",
    }),
  );

const remaining = async () =>
  (
    await testDb
      .select({ id: contactExtractionUploads.id })
      .from(contactExtractionUploads)
  )
    .map(({ id }) => id)
    .toSorted();

type Refusal = Awaited<ReturnType<DeleteStagedObject>>;

/**
 * Run the sweep once, from the job row the last run left, over a store that
 * refuses the keys `refuse` answers for.
 */
const sweep = async (
  refuse: (key: string) => Refusal | Promise<Refusal> = () => undefined,
) => {
  const deletedKeys: string[] = [];
  const continuations: Date[] = [];
  const [job] = await testDb
    .select()
    .from(schedulerJobs)
    .where(eq(schedulerJobs.id, JOB_ID));
  if (job === undefined) {
    return panic("The sweep's job row is missing");
  }
  const runId = createSafeId<"schedulerJobRun">();
  const outcome = await createSweepContactExtractionUploadsTask({
    deleteObject: async (key) => {
      const refused = await refuse(key);
      if (refused === undefined) {
        deletedKeys.push(key);
      }
      return refused;
    },
  })(
    asTestRaw<SchedulerTaskContext>({
      db: testDb,
      dueAt: DueSlot.of({ nextRunAt: DUE_AT }),
      job,
      logger,
      payload: job.payload,
      runId,
      scheduleContinuation: (nextRunAt: Date) => {
        continuations.push(nextRunAt);
      },
      signal: new AbortController().signal,
    }),
  );
  const audited = await testDb
    .select({ counts: systemAuditRuns.counts })
    .from(systemAuditRuns)
    .where(
      and(
        eq(systemAuditRuns.subject, runId),
        eq(systemAuditRuns.actor, "system:contact-extraction-upload-sweep"),
      ),
    );
  return { audited, continuations, deletedKeys, outcome };
};

const MAX_RUNS_PER_LAP = 5;

/** Run the sweep until a run asks for no continuation. */
const sweepLap = async (refuse?: Parameters<typeof sweep>[0]) => {
  const runs: Awaited<ReturnType<typeof sweep>>[] = [];
  for (let run = 0; run < MAX_RUNS_PER_LAP; run += 1) {
    const swept = await sweep(refuse);
    expect(swept.outcome).toEqual(Result.ok(undefined));
    runs.push(swept);
    if (swept.continuations.length === 0) {
      return {
        audited: runs.flatMap(({ audited }) => audited),
        deletedKeys: runs.flatMap(({ deletedKeys }) => deletedKeys),
      };
    }
  }
  return panic("The sweep did not complete a lap");
};

test("an expired upload goes with its object, used or not", async () => {
  const claimed = new Date(CUTOFF_MS - 60_000);
  const expired = [
    uploadRow(CUTOFF_MS),
    uploadRow(CUTOFF_MS - 1, { status: "used", usedAt: claimed }),
    uploadRow(CUTOFF_MS - 2, {
      status: "processing",
      claimToken: Bun.randomUUIDv7(),
      processingStartedAt: claimed,
    }),
  ];
  const kept = [uploadRow(CUTOFF_MS + 1), uploadRow(DUE_AT.getTime() + 1)];
  await testDb.insert(contactExtractionUploads).values([...expired, ...kept]);

  const { audited, deletedKeys, outcome } = await sweep();

  expect(outcome).toEqual(Result.ok(undefined));
  expect(deletedKeys.toSorted()).toEqual(
    expired.map(({ id }) => keyOf(id)).toSorted(),
  );
  expect(await remaining()).toEqual(kept.map(({ id }) => id).toSorted());
  expect(audited).toEqual([{ counts: { sweptUploads: expired.length } }]);
  expect((await sweep()).deletedKeys).toEqual([]);
});

test("a lap over several pages records each page it deleted", async () => {
  await testDb
    .insert(contactExtractionUploads)
    .values(
      Array.from({ length: CONTACT_EXTRACTION_SWEEP_PAGE_SIZE + 1 }, () =>
        uploadRow(CUTOFF_MS),
      ),
    );

  const { audited } = await sweepLap();

  expect(await remaining()).toEqual([]);
  expect(
    audited
      .map(({ counts }) => counts["sweptUploads"] ?? 0)
      .toSorted((left, right) => right - left),
  ).toEqual([CONTACT_EXTRACTION_SWEEP_PAGE_SIZE, 1]);
});

test.each([
  ["one page", 1],
  ["more than a page", CONTACT_EXTRACTION_SWEEP_PAGE_SIZE + 1],
] as const)(
  "a stored cursor that cannot be read starts at the first upload, with %s due",
  async (_, due) => {
    await testDb
      .insert(contactExtractionUploads)
      .values(Array.from({ length: due }, () => uploadRow(CUTOFF_MS)));
    await testDb
      .update(schedulerJobs)
      .set({ payload: { walkCursor: "legacy-cursor" } })
      .where(eq(schedulerJobs.id, JOB_ID));

    const logs = installRecordingLogger();
    try {
      const { deletedKeys } = await sweepLap();
      expect(deletedKeys).toHaveLength(due);
      expect(logs.at("WARN").map(({ message }) => message)).toEqual([
        "scheduler.due_row_cursor_unreadable",
      ]);
      await sweep();
      expect(logs.at("WARN")).toHaveLength(1);
    } finally {
      logs.restore();
    }

    expect(await remaining()).toEqual([]);
    const [job] = await testDb
      .select({ payload: schedulerJobs.payload })
      .from(schedulerJobs)
      .where(eq(schedulerJobs.id, JOB_ID));
    expect(job?.payload).toEqual({ walkCursor: null });
  },
);

test("held uploads stay, and more than a page of them stops nobody else", async () => {
  const held = Array.from(
    { length: CONTACT_EXTRACTION_SWEEP_PAGE_SIZE + 1 },
    (_, index) => uploadRow(CUTOFF_MS - 1000 + index),
  );
  const free = uploadRow(CUTOFF_MS);
  await testDb.insert(contactExtractionUploads).values([...held, free]);
  const heldKeys = new Set(held.map(({ id }) => keyOf(id)));

  const { deletedKeys } = await sweepLap((key) =>
    heldKeys.has(key) ? refusedByHold() : undefined,
  );

  expect(deletedKeys).toEqual([keyOf(free.id)]);
  expect(await remaining()).toEqual(held.map(({ id }) => id).toSorted());
});

test("more refused uploads than a run reaches keep nothing of another organization", async () => {
  const refused = Array.from(
    { length: CONTACT_EXTRACTION_SWEEP_PAGE_SIZE + 1 },
    (_, index) => uploadRow(CUTOFF_MS - 2000 + index),
  );
  const free = {
    ...uploadRow(CUTOFF_MS),
    organizationId: ids.orgB,
    userId: ids.userB1,
  };
  const freeKey = contactExtractionUploadKey({
    organizationId: ids.orgB,
    uploadId: free.id,
  });
  await testDb.insert(contactExtractionUploads).values([...refused, free]);
  const refusedKeys = new Set(refused.map(({ id }) => keyOf(id)));
  const refuse = (key: string) =>
    refusedKeys.has(key) ? refusedByHold() : undefined;

  const first = await sweep(refuse);
  expect(first.deletedKeys).toEqual([]);
  expect(first.continuations).toHaveLength(1);

  const second = await sweep(refuse);
  expect(second.deletedKeys).toEqual([freeKey]);
  expect(second.continuations).toEqual([]);

  // The lap is complete, so the refused uploads are tried again from the first.
  const third = await sweep();
  expect(third.deletedKeys).toHaveLength(CONTACT_EXTRACTION_SWEEP_PAGE_SIZE);
  await sweep();
  expect(await remaining()).toEqual([]);
});

test("a legal hold on a matter does not reach the organization's uploads", async () => {
  const upload = uploadRow(CUTOFF_MS);
  await testDb.insert(contactExtractionUploads).values(upload);
  const holdId = createSafeId<"legalHold">();
  await testDb.insert(legalHolds).values({
    id: holdId,
    organizationId: ids.orgA,
    scopeType: "matter",
    workspaceId: ids.wsA1,
    reason: "Fixture",
    placedBy: ids.userA1,
  });

  const { deletedKeys } = await sweep(async (key) => {
    const hold = await withAggregateTransaction(
      testDb,
      async (tx) =>
        await requireNoHoldAcross({
          tx: testTransaction(tx),
          organizationIds: [ids.orgA],
          target: { type: "files", objectKeys: [key] },
        }),
    );
    return Result.isError(hold) ? hold : undefined;
  });
  await testDb.delete(legalHolds).where(eq(legalHolds.id, holdId));

  expect(deletedKeys).toEqual([keyOf(upload.id)]);
  expect(await remaining()).toEqual([]);
});

test("an object that cannot be deleted does not hold up the pages behind it", async () => {
  const uploads = Array.from(
    { length: CONTACT_EXTRACTION_SWEEP_PAGE_SIZE + 1 },
    (_, index) => uploadRow(CUTOFF_MS - 1000 + index),
  );
  const stuck = uploads.at(0) ?? panic("The fixture has uploads");
  await testDb.insert(contactExtractionUploads).values(uploads);
  const refuse = (key: string) => {
    if (key === keyOf(stuck.id)) {
      throw new TypeError("storage unavailable");
    }
    return undefined;
  };

  const first = await sweep(refuse);
  expect(first.outcome).toMatchObject({
    status: "error",
    error: { nextRun: "continuation" },
  });
  expect(first.continuations).toHaveLength(1);

  const second = await sweep(refuse);
  expect(second.outcome).toEqual(Result.ok(undefined));
  expect(second.continuations).toEqual([]);
  expect(await remaining()).toEqual([stuck.id]);
});

test("an object that cannot be deleted keeps its row and fails the run", async () => {
  const stuck = uploadRow(CUTOFF_MS - 1);
  const free = uploadRow(CUTOFF_MS);
  await testDb.insert(contactExtractionUploads).values([stuck, free]);

  const { audited, outcome } = await sweep((key) => {
    if (key === keyOf(stuck.id)) {
      throw new TypeError("storage unavailable");
    }
    return undefined;
  });

  expect(outcome !== undefined && Result.isError(outcome)).toBe(true);
  expect(await remaining()).toEqual([stuck.id]);
  expect(audited).toEqual([{ counts: { sweptUploads: 1 } }]);

  expect((await sweep()).deletedKeys).toEqual([keyOf(stuck.id)]);
  expect(await remaining()).toEqual([]);
});
