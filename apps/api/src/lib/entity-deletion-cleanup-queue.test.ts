import { type Result as BetterResult, Result } from "better-result";
import { beforeEach, describe, expect, mock, test } from "bun:test";

import { LEGAL_HOLD_ACTIVE } from "@stll/api-contract/legal-holds";
import { rejectionOf } from "@stll/property-testing/rejection";

import { type SafeId, toSafeId } from "@/api/lib/branded-types";
import { processEntityDeletionCleanupRequest } from "@/api/lib/entities/deletion-cleanup-request";
import { ENTITY_DELETION_EFFECT_KIND } from "@/api/lib/entity-deletion-effect-store";
import type { EntityDeletionEffectClaim } from "@/api/lib/entity-deletion-effect-store";
import { TimeoutError } from "@/api/lib/errors/tagged-errors";
import { S3Error } from "@/api/lib/files/utils";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

type RequestStatus = "pending" | "processing" | "completed" | "failed";

const requestId = toSafeId<"entityDeletionCleanupRequest">(
  "00000000-0000-0000-0000-000000000001",
);
const claim: EntityDeletionEffectClaim = asTestRaw({
  attemptCount: 1,
  chunkId: toSafeId<"entityDeletionEffectChunk">(
    "00000000-0000-0000-0000-000000000002",
  ),
  lease: {
    kind: ENTITY_DELETION_EFFECT_KIND,
    token: toSafeId<"effectLease">("00000000-0000-0000-0000-000000000003"),
  },
  requestId,
  s3Keys: ["org/workspace/file.pdf"],
});

const deleteS3KeysMock = mock(
  async (_keys: string[]): Promise<BetterResult<void, Error>> => Result.ok(),
);

const claimChunk = mock(async () => claim as EntityDeletionEffectClaim | null);
const completeChunk = mock(async () => true);
const ensureChunks = mock(async () => 0);
const failChunk = mock(async () => true);

const {
  createEntityDeletionCleanupReconciler,
  deliverEntityDeletionCleanupCandidates,
  enqueueEntityDeletionCleanupJob,
  getEntityDeletionCleanupRetryAt,
} = await import("./entity-deletion-cleanup-queue");

const cleanupDeps = asTestRaw<
  NonNullable<Parameters<typeof processEntityDeletionCleanupRequest>[1]>
>({
  claimChunk,
  completeChunk,
  deleteS3Keys: deleteS3KeysMock,
  ensureChunks,
  failChunk,
  storageDeleteTimeoutMs: 1000,
});

describe("entity deletion cleanup queue", () => {
  beforeEach(() => {
    claimChunk.mockReset();
    claimChunk.mockImplementationOnce(async () => claim);
    claimChunk.mockImplementation(async () => null);
    completeChunk.mockReset();
    completeChunk.mockImplementation(async () => true);
    deleteS3KeysMock.mockReset();
    deleteS3KeysMock.mockImplementation(async () => Result.ok());
    ensureChunks.mockReset();
    ensureChunks.mockImplementation(async () => 0);
    failChunk.mockReset();
    failChunk.mockImplementation(async () => true);
  });

  test("records a failed cleanup attempt for durable recovery", async () => {
    deleteS3KeysMock.mockImplementationOnce(async () =>
      Result.err(new Error("storage unavailable")),
    );

    const rejection: unknown = await rejectionOf(
      processEntityDeletionCleanupRequest(requestId, cleanupDeps),
    );
    expect(rejection).toMatchObject({ message: "storage unavailable" });
    expect(deleteS3KeysMock).toHaveBeenCalledTimes(1);
    expect(failChunk).toHaveBeenCalledWith(
      claim,
      expect.objectContaining({ message: "storage unavailable" }),
    );
    expect(completeChunk).not.toHaveBeenCalled();
  });

  test("goes on to the next chunk when a hold delays one", async () => {
    const next = { ...claim, s3Keys: ["free"] };
    claimChunk.mockReset();
    claimChunk.mockImplementationOnce(async () => claim);
    claimChunk.mockImplementationOnce(async () => next);
    claimChunk.mockImplementation(async () => null);
    deleteS3KeysMock.mockImplementationOnce(async () =>
      Result.err(
        new S3Error({
          message: "Failed to delete S3 objects",
          cause: new LegalHoldActiveError({
            code: LEGAL_HOLD_ACTIVE,
            message: "An active legal hold prevents deletion.",
            holds: [],
          }),
        }),
      ),
    );

    await processEntityDeletionCleanupRequest(requestId, cleanupDeps);

    expect(failChunk).toHaveBeenCalledTimes(1);
    expect(failChunk).toHaveBeenCalledWith(claim, expect.any(S3Error));
    expect(completeChunk).toHaveBeenCalledTimes(1);
    expect(completeChunk).toHaveBeenCalledWith(next);
  });

  test("retires storage keys only after cleanup completes", async () => {
    await processEntityDeletionCleanupRequest(requestId, cleanupDeps);

    expect(deleteS3KeysMock).toHaveBeenCalledWith(["org/workspace/file.pdf"]);
    expect(completeChunk).toHaveBeenCalledWith(claim);
    expect(failChunk).not.toHaveBeenCalled();
  });

  test("times out a stalled storage deletion and schedules durable recovery", async () => {
    deleteS3KeysMock.mockImplementationOnce(async () => {
      const neverSettles = new Promise<void>(() => {});
      await neverSettles;
      return Result.ok();
    });

    const rejection: unknown = await rejectionOf(
      processEntityDeletionCleanupRequest(requestId, {
        ...cleanupDeps,
        storageDeleteTimeoutMs: 5,
      }),
    );

    expect(rejection).toBeInstanceOf(TimeoutError);
    expect(rejection).toMatchObject({
      label: "entity-deletion-cleanup.storage-delete",
      timeoutMs: 5, // timeout under test
    });
    expect(failChunk).toHaveBeenCalledWith(claim, rejection);
  });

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
