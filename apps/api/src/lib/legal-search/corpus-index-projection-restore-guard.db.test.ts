import { Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql, TransactionRollbackError } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import {
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import { corpusIndexProjectionRevisionIsRestorable } from "@/api/lib/legal-search/corpus-index-projection-sql";
import { legacyProjectionDatabase } from "@/api/tests/helpers/corpus-projection-legacy-database";
import { corpusProjectionLegacyFixture } from "@/api/tests/helpers/corpus-projection-legacy-fixture";
import { optOutOfCorpusProjectionSeedingGuard } from "@/api/tests/helpers/corpus-projection-seeding-guard";

/**
 * The database guard and the restore predicate agree on every history the
 * earlier release can leave. A file of its own, for a process of its own: a
 * closed PGlite keeps its memory until the process ends.
 */

let db: ReturnType<typeof drizzle>;

const {
  fingerprint,
  installProjectionDdl,
  run,
  servedEntity,
  changeDesired,
  previousPrepare,
  previousClaim,
  previousSweepCleanup,
  seedGeneration,
} = corpusProjectionLegacyFixture(() => db);

const setupDatabase = legacyProjectionDatabase({
  connect: async (client) => {
    await optOutOfCorpusProjectionSeedingGuard(client, {
      reason:
        "Exercises the projection store, executor and serving pipeline on canonical rows and desired states this suite stands up as fixtures; no desired writer runs here, and the writer suites keep the guard.",
    });
    db = drizzle({ client });
  },
  installProjectionDdl,
  seed: seedGeneration,
});

describe("the restore guard", () => {
  setupDatabase("current");

  test("corpus-projection.restore-guard-matches-predicate", async () => {
    await assertProperty(
      "corpus-projection.restore-guard-matches-predicate",
      fc.asyncProperty(
        fc.record({
          claimedBefore: fc.boolean(),
          lastError: fc.boolean(),
          desiredAtRecorded: fc.boolean(),
          erasedBeforeQueueing: fc.boolean(),
          desiredContent: fc.constantFrom("other" as const, "same" as const),
          changedAfterQueueing: fc.constantFrom(
            "unchanged" as const,
            "upsert" as const,
            "erase" as const,
          ),
        }),
        async ({
          claimedBefore,
          lastError,
          desiredAtRecorded,
          erasedBeforeQueueing,
          desiredContent,
          changedAfterQueueing,
        }) => {
          const upsertAs = (other: string) =>
            desiredContent === "same" ? fingerprint(0) : other;
          const { entityId, revision } = await servedEntity({
            desiredAtRecorded,
          });
          let epoch = 1;
          if (erasedBeforeQueueing) {
            epoch += 1;
            await changeDesired(
              entityId,
              epoch,
              { action: "erase" },
              { desiredAtRecorded },
            );
          }
          epoch += 1;
          await changeDesired(
            entityId,
            epoch,
            { action: "upsert", fingerprint: upsertAs(fingerprint(1)) },
            { desiredAtRecorded },
          );
          await previousPrepare(entityId, revision);
          if (claimedBefore) {
            await previousClaim(revision);
            await previousSweepCleanup(revision);
            await run(sql`
              UPDATE corpus_index_projection_intents SET last_error = NULL
              WHERE id = ${revision}
            `);
          }
          if (lastError) {
            await run(sql`
              UPDATE corpus_index_projection_intents
              SET last_error = 'projection revision scheduled by erasure'
              WHERE id = ${revision}
            `);
          }
          if (changedAfterQueueing !== "unchanged") {
            await changeDesired(
              entityId,
              epoch + 1,
              changedAfterQueueing === "upsert"
                ? { action: "upsert", fingerprint: upsertAs(fingerprint(2)) }
                : { action: "erase" },
              { desiredAtRecorded },
            );
          }
          const intents = corpusIndexProjectionIntents;
          const states = corpusIndexProjectionStates;
          const predicate = (
            await db
              .select({
                restorable: corpusIndexProjectionRevisionIsRestorable({
                  revisionId: intents.id,
                  appliedRevision: states.appliedRevision,
                  desiredAction: states.desiredAction,
                  appliedAction: states.appliedAction,
                  revisionEpoch: intents.epoch,
                  revisionFingerprint: intents.fingerprint,
                  revisionIndexId: intents.indexId,
                  cleanupAttempts: intents.cleanupAttempts,
                  revisionAppliedAt: intents.appliedAt,
                  lastError: intents.lastError,
                  appliedEpoch: states.appliedEpoch,
                  desiredEpoch: states.desiredEpoch,
                  desiredFingerprint: states.desiredFingerprint,
                  desiredIndexId: states.desiredIndexId,
                }).mapWith(Boolean),
              })
              .from(intents)
              .innerJoin(states, eq(states.appliedRevision, intents.id))
              .where(
                eq(
                  intents.id,
                  toSafeId<"corpusIndexProjectionIntent">(revision),
                ),
              )
          ).at(0)?.restorable;
          const accepted = await Result.tryPromise(
            async () =>
              await db.transaction(async (tx) => {
                await tx.execute(sql`
                  UPDATE corpus_index_projection_intents
                  SET status = 'applied', cleanup_not_before = NULL,
                      lease_token = NULL, lease_expires_at = NULL
                  WHERE id = ${revision}
                `);
                tx.rollback();
              }),
          );
          // A rollback after the update means the guard admitted it.
          const admitted =
            accepted.isErr() &&
            accepted.error.cause instanceof TransactionRollbackError;
          expect({ admitted }).toEqual({ admitted: predicate === true });
          // Whether `desired_at` was ever recorded does not matter.
          const oneChange =
            !erasedBeforeQueueing && changedAfterQueueing === "unchanged";
          expect(predicate).toBe(
            !claimedBefore &&
              !lastError &&
              changedAfterQueueing !== "erase" &&
              (oneChange || desiredContent === "same"),
          );
        },
      ),
      { numRuns: 64 },
    );
  });
});
