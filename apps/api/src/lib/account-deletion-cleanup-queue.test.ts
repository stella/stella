import { type Result as BetterResult, Result } from "better-result";
import { beforeEach, describe, expect, mock, test } from "bun:test";

import { LEGAL_HOLD_ACTIVE } from "@stll/api-contract/legal-holds";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { AccountDeletionEffectClaim } from "@/api/lib/account-deletion-effect-store";
import { ACCOUNT_DELETION_EFFECT_KIND } from "@/api/lib/account-deletion-effect-store";
import { toSafeId } from "@/api/lib/branded-types";
import { S3Error } from "@/api/lib/files/utils";
import { LegalHoldActiveError } from "@/api/lib/workspaces/legal-holds/errors";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

const requestId = toSafeId<"accountDeletionRequest">(
  "00000000-0000-0000-0000-000000000001",
);
const claim: AccountDeletionEffectClaim = asTestRaw({
  attemptCount: 1,
  chunkId: toSafeId<"accountDeletionEffectChunk">(
    "00000000-0000-0000-0000-000000000002",
  ),
  lease: {
    kind: ACCOUNT_DELETION_EFFECT_KIND,
    token: toSafeId<"effectLease">("00000000-0000-0000-0000-000000000003"),
  },
  requestId,
  s3Keys: ["user/file-a", "user/file-b"],
});

const claimChunk = mock(async () => claim as AccountDeletionEffectClaim | null);
const completeChunk = mock(async () => true);
const deleteS3KeysMock = mock(
  async (_keys: string[]): Promise<BetterResult<void, Error>> => Result.ok(),
);
const ensureChunks = mock(async () => 0);
const failChunk = mock(async () => true);

const {
  enqueueAccountDeletionCleanupJob,
  processAccountDeletionCleanupRequest,
} = await import("./account-deletion-cleanup-queue");

const cleanupDeps = asTestRaw<
  NonNullable<Parameters<typeof processAccountDeletionCleanupRequest>[1]>
>({
  claimChunk,
  completeChunk,
  deleteS3Keys: deleteS3KeysMock,
  ensureChunks,
  failChunk,
});

describe("account deletion cleanup queue", () => {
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

  test("deletes one bounded effect and settles its lease", async () => {
    await processAccountDeletionCleanupRequest(requestId, cleanupDeps);

    expect(ensureChunks).toHaveBeenCalledWith(requestId);
    expect(deleteS3KeysMock).toHaveBeenCalledWith([
      "user/file-a",
      "user/file-b",
    ]);
    expect(completeChunk).toHaveBeenCalledWith(claim);
    expect(failChunk).not.toHaveBeenCalled();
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

    await processAccountDeletionCleanupRequest(requestId, cleanupDeps);

    expect(failChunk).toHaveBeenCalledTimes(1);
    expect(failChunk).toHaveBeenCalledWith(claim, expect.any(S3Error));
    expect(completeChunk).toHaveBeenCalledTimes(1);
    expect(completeChunk).toHaveBeenCalledWith(next);
  });

  test("durably fails the owned effect before rethrowing", async () => {
    deleteS3KeysMock.mockImplementation(async () =>
      Result.err(new Error("s3 unavailable")),
    );

    const rejection: unknown = await rejectionOf(
      processAccountDeletionCleanupRequest(requestId, cleanupDeps),
    );

    expect(rejection).toMatchObject({ message: "s3 unavailable" });
    expect(failChunk).toHaveBeenCalledWith(
      claim,
      expect.objectContaining({ message: "s3 unavailable" }),
    );
    expect(completeChunk).not.toHaveBeenCalled();
  });

  test("stops when no eligible chunk can be claimed", async () => {
    claimChunk.mockReset();
    claimChunk.mockImplementation(async () => null);

    await processAccountDeletionCleanupRequest(requestId, cleanupDeps);

    expect(deleteS3KeysMock).not.toHaveBeenCalled();
    expect(completeChunk).not.toHaveBeenCalled();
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
        requestId,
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
});
