import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";

import {
  entityDeletionCleanupRequests as requests,
  entityDeletionEffectChunks as chunks,
} from "@/api/db/schema";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import {
  claimNextEntityDeletionEffectChunk,
  completeEntityDeletionEffectChunk,
  ensureEntityDeletionEffectChunks,
  failEntityDeletionEffectChunk,
} from "@/api/lib/entity-deletion-effect-store";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";

import {
  createWorkflow,
  expectedStep,
  keys,
  memoryStore,
  outcomes,
  type Store,
} from "./workflow";

const postgresStore = (
  db: GatedTestDb,
  requestId: Store["requestId"],
): Store => ({
  requestId,
  claimChunk: async (id) => await claimNextEntityDeletionEffectChunk(id, db),
  ensureChunks: async (id) => await ensureEntityDeletionEffectChunks(id, db),
  completeChunk: async (claim) =>
    await completeEntityDeletionEffectChunk(claim, db),
  failChunk: async (claim, error) =>
    await failEntityDeletionEffectChunk(claim, error, db),
  async advance() {
    const past = new Date(0);
    await db
      .update(chunks)
      .set({ leaseExpiresAt: past })
      .where(
        and(eq(chunks.requestId, requestId), eq(chunks.status, "processing")),
      );
    await db
      .update(chunks)
      .set({ nextAttemptAt: past })
      .where(and(eq(chunks.requestId, requestId), eq(chunks.status, "failed")));
  },
});

const databaseUrl = process.env["DATABASE_URL"];
const runPostgresTests = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
if (!databaseUrl || !runPostgresTests) {
  describe.skip("cleanup recovery parity", () => {
    test("requires STELLA_RUN_POSTGRES_TESTS=true and DATABASE_URL", () => {});
  });
} else {
  describe("cleanup recovery parity", () => {
    for (const first of outcomes) {
      for (const second of outcomes) {
        test(`${first} then ${second} recovers and tolerates redelivery`, async () => {
          await withGatedTestClients(databaseUrl, async ({ openClient }) => {
            const { db } = openClient();
            const requestId = createSafeId<"entityDeletionCleanupRequest">();
            await db.insert(requests).values({
              id: requestId,
              organizationId: toSafeId<"organization">("org_cleanup_recovery"),
              s3Keys: [...keys],
            });
            try {
              const simulate = createWorkflow(memoryStore());
              const run = createWorkflow(postgresStore(db, requestId));
              let previous = { remaining: keys.length, completed: false };
              for (const outcome of [first, second, "ok"] as const) {
                const expected = expectedStep(outcome, previous);
                const { successor: modeled, ...model } =
                  await simulate(outcome);
                const { successor, ...observed } = await run(outcome);
                expect({ ...model, takeover: modeled !== null }).toEqual(
                  expected,
                );
                expect(observed).toEqual(model);
                const pendingStatus = expected.takeover
                  ? "processing"
                  : "failed";
                const status = expected.completed ? "completed" : pendingStatus;
                const retained = expected.completed ? [] : keys;
                expect(
                  await db
                    .select({ status: requests.status, keys: requests.s3Keys })
                    .from(requests)
                    .where(eq(requests.id, requestId)),
                ).toEqual([{ status, keys: retained }]);
                expect(
                  await db
                    .select({
                      status: chunks.status,
                      token: chunks.leaseToken,
                      keys: chunks.s3Keys,
                    })
                    .from(chunks)
                    .where(eq(chunks.requestId, requestId))
                    .orderBy(chunks.chunkIndex),
                ).toEqual([
                  {
                    status,
                    token: successor?.lease.token ?? null,
                    keys: retained.slice(0, -1),
                  },
                  { status: "completed", token: null, keys: [] },
                ]);
                previous = expected;
              }
            } finally {
              await db.delete(requests).where(eq(requests.id, requestId));
            }
          });
        });
      }
    }
  });
}
