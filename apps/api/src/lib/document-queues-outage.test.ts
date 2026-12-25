/**
 * Document work is recorded in PostgreSQL before it is handed to a queue, so a
 * queue that is down may refuse the hand-off but must never hold up the upload,
 * the deletion or the sweep that asked for it. Run against the real clients,
 * aimed at a port nothing listens on.
 */

import { expect, test } from "bun:test";

import { settledWithin } from "@stll/test-kit";
import { createTestState } from "@stll/test-state";

import { envBase } from "@/api/env-base";
import { toSafeId } from "@/api/lib/branded-types";

const UNREACHABLE_REDIS_URL = "redis://127.0.0.1:1";
const testState = createTestState({ file: import.meta.path, config: envBase });
testState.setConfig("REDIS_URL", UNREACHABLE_REDIS_URL);

const {
  enqueueDocumentDeadlineScout,
  enqueueDocumentDescriptionRun,
  enqueueDocumentProcessingRun,
} = await import("@/api/lib/document-processing-enqueue");
const { readRepairScanCursor, writeRepairScanCursor } =
  await import("@/api/lib/document-processing-queue");
const { getDocumentOcrAvailability } =
  await import("@/api/lib/document-processing-readiness");
const { enqueueEntityDeletionCleanup } =
  await import("@/api/lib/entity-deletion-cleanup-queue");

// Each queue command is given two seconds, and the first one fails.
const SETTLE_BUDGET_MS = 4000;

const runId = toSafeId<"documentProcessingRun">(
  "01930000-0000-7000-8000-000000000001",
);
const cleanupId = toSafeId<"entityDeletionCleanupRequest">(
  "01930000-0000-7000-8000-000000000002",
);

test("while the queue store is down, document work is refused within seconds instead of waiting", async () => {
  expect(envBase.REDIS_URL).toBe(UNREACHABLE_REDIS_URL);

  const [read, describe, scan, cleanup, resume, save] = await settledWithin(
    Promise.allSettled([
      enqueueDocumentProcessingRun(runId),
      enqueueDocumentDescriptionRun(runId),
      enqueueDocumentDeadlineScout({ sourceRunId: runId }),
      enqueueEntityDeletionCleanup(cleanupId),
      readRepairScanCursor(),
      writeRepairScanCursor({ expectedCursor: null, nextCursor: null }),
    ]),
    { description: "every hand-off to settle", timeoutMs: SETTLE_BUDGET_MS },
  );

  expect({
    cleanup: cleanup.status,
    describe: describe.status,
    read: read.status,
    resume: resume.status,
    save: save.status,
    scan: scan.status,
  }).toEqual({
    cleanup: "rejected",
    describe: "rejected",
    read: "rejected",
    resume: "rejected",
    save: "rejected",
    scan: "rejected",
  });
});

test("while the queue store is down, text recognition is reported as unavailable instead of keeping the page waiting", async () => {
  expect(
    await settledWithin(getDocumentOcrAvailability(), {
      description: "the availability answer",
      timeoutMs: SETTLE_BUDGET_MS,
    }),
  ).toEqual({ type: "unconfigured" });
});
