import { describe, expect, mock, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import { TimeoutError } from "@/api/lib/errors/tagged-errors";

import {
  createEntityDeletionCleanupReconciler,
  deliverEntityDeletionCleanupCandidates,
  enqueueEntityDeletionCleanupJob,
  getEntityDeletionCleanupRetryAt,
} from "./entity-deletion-cleanup-queue";

// What a job erases is proven in entities/deletion-cleanup-request.db.test.ts.

type RequestStatus = "pending" | "processing" | "completed" | "failed";

const requestId = toSafeId<"entityDeletionCleanupRequest">(
  "00000000-0000-0000-0000-000000000001",
);

describe("entity deletion cleanup queue", () => {
  test("replaces a completed queue job for nonterminal durable cleanup", async () => {
    const add = mock(async () => undefined);
    const remove = mock(async () => undefined);
    await enqueueEntityDeletionCleanupJob({
      cleanupQueue: {
        add,
        getJob: async () => ({
          getState: async () => "completed" as const,
          remove,
          retry: mock(async () => undefined),
        }),
      },
      requestId,
    });

    expect(remove).toHaveBeenCalledTimes(1);
    expect(add).toHaveBeenCalledTimes(1);
  });

  test("allows only one reconciliation pass at a time", async () => {
    let finishFirstRun: () => void = () => undefined;
    const firstRun = new Promise<void>((resolve) => {
      finishFirstRun = resolve;
    });
    let runCount = 0;
    const run = mock(async () => {
      runCount += 1;
      if (runCount === 1) {
        await firstRun;
      }
    });
    const onError = mock((_error: unknown) => undefined);
    const reconcile = createEntityDeletionCleanupReconciler({ onError, run });

    reconcile();
    reconcile();
    expect(run).toHaveBeenCalledTimes(1);

    finishFirstRun();
    await firstRun;
    await Promise.resolve();
    reconcile();

    expect(run).toHaveBeenCalledTimes(2);
    expect(onError).not.toHaveBeenCalled();
  });

  test("attempts every recovery state before surfacing a delivery failure", async () => {
    const enqueueCleanup = mock(
      async (
        _id: SafeId<"entityDeletionCleanupRequest">,
        status?: RequestStatus,
      ) => {
        if (status === "pending") {
          throw new TimeoutError({
            label: "entity-deletion-cleanup.queue.get-job",
            message: "queue timed out",
            timeoutMs: 5, // timeout under test
          });
        }
      },
    );
    const rejection: unknown = await rejectionOf(
      deliverEntityDeletionCleanupCandidates({
        enqueueCleanup,
        failedIds: [requestId],
        pendingIds: [requestId],
        processingIds: [requestId],
      }),
    );

    expect(rejection).toBeInstanceOf(TimeoutError);
    expect(enqueueCleanup).toHaveBeenCalledTimes(3);
    expect(enqueueCleanup.mock.calls.map((call) => call.at(1))).toEqual([
      "pending",
      "failed",
      "processing",
    ]);
  });

  test("keeps failed cleanup recoverable with capped durable backoff", () => {
    const now = new Date("2026-07-30T12:00:00.000Z");
    const firstRetry = getEntityDeletionCleanupRetryAt({
      attemptCount: 1,
      now,
    });
    const eventualRetry = getEntityDeletionCleanupRetryAt({
      attemptCount: 100,
      now,
    });

    expect(firstRetry).toEqual(new Date("2026-07-30T12:01:00.000Z"));
    expect(eventualRetry).toEqual(new Date("2026-07-31T12:00:00.000Z"));
  });
});
