import { Result, TaggedError } from "better-result";

import { toSafeId } from "@/api/lib/branded-types";
import { S3_DELETION_EFFECT_CHUNK_SIZE } from "@/api/lib/destructive-effect-chunks";
import { createEffectLease } from "@/api/lib/effect-lease";
import {
  type EntityDeletionCleanupRequestDeps,
  processEntityDeletionCleanupRequest,
} from "@/api/lib/entities/deletion-cleanup-request";
import {
  ENTITY_DELETION_EFFECT_KIND,
  type EntityDeletionEffectClaim,
} from "@/api/lib/entity-deletion-effect-store";

export const outcomes = ["failed", "stale-failed", "stale-ok", "ok"] as const;
export type Outcome = (typeof outcomes)[number];
export const keys = Array.from(
  { length: S3_DELETION_EFFECT_CHUNK_SIZE + 1 },
  (_, i) => `org/storage/${String(i).padStart(3, "0")}.pdf`,
);

type Claim = EntityDeletionEffectClaim;
export type Store = Omit<
  EntityDeletionCleanupRequestDeps,
  "deleteS3Keys" | "storageDeleteTimeoutMs"
> & {
  requestId: Claim["requestId"];
  advance: () => Promise<void>;
};

class StorageUnavailable extends TaggedError("StorageUnavailable")<{
  message: string;
}> {}

// The two pages are independently eligible. A tick releases both retry delays
// and abandoned leases. Tokens are opaque and never enter a replay snapshot.
export const memoryStore = (): Store => {
  const requestId = toSafeId<"entityDeletionCleanupRequest">(
    "00000000-0000-4000-8000-000000000121",
  );
  const pages = [keys.slice(0, -1), keys.slice(-1)].map((s3Keys, index) => ({
    s3Keys,
    chunkId: toSafeId<"entityDeletionEffectChunk">(
      `00000000-0000-4000-8000-00000000013${index}`,
    ),
    attempts: 0,
  }));
  const blocked = new Map<Claim["chunkId"], Claim | null>();
  return {
    requestId,
    ensureChunks: async () => await Promise.resolve(0),
    advance: async () => {
      blocked.clear();
      await Promise.resolve();
    },
    claimChunk: async () => {
      const page = pages.find((p) => !blocked.has(p.chunkId));
      if (!page) {
        return null;
      }
      const claim = {
        requestId,
        s3Keys: [...page.s3Keys],
        chunkId: page.chunkId,
        attemptCount: ++page.attempts,
        lease: createEffectLease(ENTITY_DELETION_EFFECT_KIND),
      };
      blocked.set(page.chunkId, claim);
      return await Promise.resolve(claim);
    },
    completeChunk: async (claim) => {
      if (blocked.get(claim.chunkId)?.lease.token !== claim.lease.token) {
        return false;
      }
      blocked.delete(claim.chunkId);
      pages.splice(
        pages.findIndex((p) => p.chunkId === claim.chunkId),
        1,
      );
      return await Promise.resolve(true);
    },
    failChunk: async (claim) => {
      if (blocked.get(claim.chunkId)?.lease.token !== claim.lease.token) {
        return false;
      }
      blocked.set(claim.chunkId, null);
      return await Promise.resolve(true);
    },
  };
};

export const createWorkflow = (store: Store) => {
  const remaining = new Set(keys);
  let completedPages = 0;
  return async (outcome: Outcome) => {
    const events: string[] = [];
    const takeover: { successor: Claim | null } = { successor: null };
    let first = true;
    const failure = new StorageUnavailable({ message: "Storage unavailable" });
    await store.advance();
    const deliver = async () => {
      const result = await Result.tryPromise({
        try: async () =>
          await processEntityDeletionCleanupRequest(store.requestId, {
            ...store,
            storageDeleteTimeoutMs: 30_000,
            deleteS3Keys: async (batch) => {
              const action = first ? outcome : "ok";
              first = false;
              events.push(`delete:${batch.length}`);
              if (action === "stale-ok" || action === "stale-failed") {
                await store.advance();
                takeover.successor = await store.claimChunk(store.requestId);
              }
              if (action === "failed" || action === "stale-failed") {
                throw failure;
              }
              for (const key of batch) {
                remaining.delete(key);
              }
              return Result.ok();
            },
            completeChunk: async (claim) => {
              const accepted = await store.completeChunk(claim);
              if (accepted) {
                completedPages++;
              }
              events.push(`complete:${accepted}`);
              return accepted;
            },
            failChunk: async (claim, error) => {
              const accepted = await store.failChunk(claim, error);
              events.push(`fail:${accepted}`);
              return accepted;
            },
          }),
        catch: (cause) => cause,
      });
      if (result.isErr() && result.error !== failure) {
        throw result.error;
      }
      events.push(result.isErr() ? "rejected" : "returned");
    };
    await deliver();
    // Before time advances a duplicate may drain another page, never the
    // successor's lease or a page waiting for its retry deadline.
    await deliver();
    return {
      events,
      remaining: remaining.size,
      completed: completedPages === 2,
      successor: takeover.successor,
    };
  };
};

// An independent trace oracle. A success continues draining in the same
// delivery, even when fenced. On failure only the duplicate may continue.
export const expectedStep = (
  outcome: Outcome,
  previous: { remaining: number; completed: boolean },
) => {
  const events: string[] = [];
  if (previous.completed) {
    return {
      events: ["returned", "returned"],
      remaining: 0,
      completed: true,
      takeover: false,
    };
  }
  const failed = outcome === "failed" || outcome === "stale-failed";
  const takeover = outcome === "stale-failed" || outcome === "stale-ok";
  events.push(
    `delete:${S3_DELETION_EFFECT_CHUNK_SIZE}`,
    `${failed ? "fail" : "complete"}:${!takeover}`,
  );
  if (failed) {
    events.push("rejected");
  }
  if (previous.remaining === keys.length) {
    events.push("delete:1", "complete:true");
  }
  if (!failed) {
    events.push("returned");
  }
  events.push("returned");
  return {
    events,
    remaining: failed
      ? Math.min(previous.remaining, S3_DELETION_EFFECT_CHUNK_SIZE)
      : 0,
    completed: outcome === "ok",
    takeover,
  };
};
