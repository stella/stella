import { Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";

import { LEGAL_HOLD_ACTIVE } from "@stll/api-contract/legal-holds";

import { contactExtractionUploads, systemAuditRuns } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import {
  CONTACT_EXTRACTION_SWEEP_PAGE_SIZE,
  CONTACT_EXTRACTION_UPLOAD_GRACE_MS,
  createSweepContactExtractionUploadsTask,
} from "@/api/lib/scheduler/tasks/contact-extraction-upload-sweep";
import type { SchedulerTaskContext } from "@/api/lib/scheduler/types";
import { contactExtractionUploadKey } from "@/api/lib/uploads/contact-extraction-upload";
import type { DeleteStagedObject } from "@/api/lib/uploads/staged-object-deletion";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";
import type { TestIds } from "@/api/tests/security/rls-helpers";
import type { TestDatabase } from "@/api/tests/security/test-utils";

let testDb: TestDatabase;
let ids: TestIds;

beforeAll(async () => {
  const fixture = await getRlsFixture();
  testDb = fixture.testDb;
  ids = fixture.ids;
});

beforeEach(async () => {
  await testDb.delete(contactExtractionUploads);
});

afterAll(async () => {
  await testDb.delete(contactExtractionUploads);
  await releaseRlsFixture();
});

const DUE_AT = new Date("2026-12-18T00:00:00Z");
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

const remaining = async () =>
  (
    await testDb
      .select({ id: contactExtractionUploads.id })
      .from(contactExtractionUploads)
  )
    .map(({ id }) => id)
    .toSorted();

/** Run the sweep over a store that refuses the keys `refuse` answers for. */
const sweep = async (
  refuse: (key: string) => Awaited<ReturnType<DeleteStagedObject>> = () =>
    undefined,
) => {
  const deletedKeys: string[] = [];
  const runId = createSafeId<"schedulerJobRun">();
  const outcome = await createSweepContactExtractionUploadsTask({
    deleteObject: async (key) => {
      const refused = refuse(key);
      if (refused === undefined) {
        deletedKeys.push(key);
      }
      return await Promise.resolve(refused);
    },
    now: () => 0,
  })(
    asTestRaw<SchedulerTaskContext>({
      db: testDb,
      dueAt: DueSlot.of({ nextRunAt: DUE_AT }),
      logger,
      runId,
      scheduleContinuation: () => undefined,
      signal: new AbortController().signal,
    }),
  );
  const audited = await testDb
    .select({ counts: systemAuditRuns.counts })
    .from(systemAuditRuns)
    .where(eq(systemAuditRuns.subject, runId));
  return { audited, deletedKeys, outcome };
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

test("a run over several pages records each page it deleted", async () => {
  await testDb
    .insert(contactExtractionUploads)
    .values(
      Array.from({ length: CONTACT_EXTRACTION_SWEEP_PAGE_SIZE + 1 }, () =>
        uploadRow(CUTOFF_MS),
      ),
    );

  const { audited } = await sweep();

  expect(await remaining()).toEqual([]);
  expect(
    audited
      .map(({ counts }) => counts["sweptUploads"] ?? 0)
      .toSorted((left, right) => right - left),
  ).toEqual([CONTACT_EXTRACTION_SWEEP_PAGE_SIZE, 1]);
});

test("held uploads stay, and more than a page of them stops nobody else", async () => {
  const held = Array.from(
    { length: CONTACT_EXTRACTION_SWEEP_PAGE_SIZE + 1 },
    (_, index) => uploadRow(CUTOFF_MS - 1000 + index),
  );
  const free = uploadRow(CUTOFF_MS);
  await testDb.insert(contactExtractionUploads).values([...held, free]);
  const heldKeys = new Set(held.map(({ id }) => keyOf(id)));

  const { deletedKeys, outcome } = await sweep((key) =>
    heldKeys.has(key)
      ? Result.err(
          new LegalHoldActiveError({
            code: LEGAL_HOLD_ACTIVE,
            holds: [],
            message: "Held",
          }),
        )
      : undefined,
  );

  expect(outcome).toEqual(Result.ok(undefined));
  expect(deletedKeys).toEqual([keyOf(free.id)]);
  expect(await remaining()).toEqual(held.map(({ id }) => id).toSorted());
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
