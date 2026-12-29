import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import { assertProperty } from "@stll/property-testing";

import { corpusProjectionCleanupDecisionQuery } from "@/api/lib/legal-search/corpus-index-projection-cleanup-store";
import { legacyProjectionDatabase } from "@/api/tests/helpers/corpus-projection-legacy-database";
import { corpusProjectionLegacyFixture } from "@/api/tests/helpers/corpus-projection-legacy-fixture";
import {
  corpusProjectionMigrationDdl,
  replayableProjectionDdl,
} from "@/api/tests/helpers/corpus-projection-migration-ddl";
import { optOutOfCorpusProjectionSeedingGuard } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import {
  revisionId,
  supersededCopyFixture,
} from "@/api/tests/helpers/corpus-projection-superseded-copy-fixture";
import { testTransaction } from "@/api/tests/helpers/test-transaction";

/**
 * The database guard admits exactly the restores the cleanup claim makes of a
 * queued copy a state still names. The claim's own decisions are in
 * corpus-index-projection-superseded-copy.db.test.ts.
 */

let db: ReturnType<typeof drizzle>;

const caseLaw = corpusProjectionLegacyFixture(() => db, "case_law");
const {
  fingerprint,
  installProjectionDdl,
  run,
  servedEntity,
  changeDesired,
  previousPrepare,
  previousClaim,
  previousSweepCleanup,
  recordWithdrawal,
} = caseLaw;
const {
  guardAdmitsRestore,
  queueThenDrift,
  recordJob,
  redactRow,
  replaceText,
} = supersededCopyFixture(() => db, caseLaw);

const setupDatabase = legacyProjectionDatabase({
  connect: async (client) => {
    await optOutOfCorpusProjectionSeedingGuard(client, {
      reason:
        "Stands canonical rows, desired states and an earlier release's queued copies up as direct fixture writes (`changeDesired`, `previousPrepare`, the canonical updates) the seeding rule does not hold for; the writer suites keep the guard.",
    });
    db = drizzle({ client });
  },
  installProjectionDdl,
  seed: async () => {
    await caseLaw.seedGeneration();
  },
});

describe("the restore guard", () => {
  setupDatabase("migration");

  const RESTORE_MIGRATION =
    "20261124143000_corpus_projection_superseded_copy_restore";

  const installBefore = async (before: string) => {
    for (const ddl of await corpusProjectionMigrationDdl({ before })) {
      // db-await-in-loop: DDL applies in migration order
      await db.execute(sql.raw(ddl));
    }
  };

  const applyMigration = async (name: string) => {
    const text = await Bun.file(
      new URL(`../../../drizzle/${name}/migration.sql`, import.meta.url),
    ).text();
    const functions = text
      .split("--> statement-breakpoint")
      .filter((part) => /CREATE (?:OR REPLACE )?FUNCTION/u.test(part));
    expect(functions.length).toBeGreaterThan(0);
    for (const statement of functions) {
      const replayed = replayableProjectionDdl(statement.trim());
      if (replayed !== undefined) {
        // db-await-in-loop: DDL applies in order
        await db.execute(sql.raw(replayed));
      }
    }
  };

  test("the migration admits the restore of a drifted copy with no recorded erasure, and only that", async () => {
    await installBefore(RESTORE_MIGRATION);
    const kept = await servedEntity();
    await queueThenDrift(kept);
    const withdrawn = await servedEntity();
    await queueThenDrift(withdrawn, recordWithdrawal);
    const oneChange = await servedEntity();
    await changeDesired(oneChange.entityId, 2, {
      action: "upsert",
      fingerprint: fingerprint(1),
    });
    await previousPrepare(oneChange.entityId, oneChange.revision);
    const restores = async () => ({
      kept: await guardAdmitsRestore(kept.revision),
      withdrawn: await guardAdmitsRestore(withdrawn.revision),
      oneChange: await guardAdmitsRestore(oneChange.revision),
    });
    expect(await restores()).toEqual({
      kept: false,
      withdrawn: false,
      oneChange: true,
    });

    await applyMigration(RESTORE_MIGRATION);
    expect(await restores()).toEqual({
      kept: true,
      withdrawn: false,
      oneChange: true,
    });
  });

  test("corpus-projection.superseded-restore-guard-matches-claim", async () => {
    await installProjectionDdl(true);
    await assertProperty(
      "corpus-projection.superseded-restore-guard-matches-claim",
      fc.asyncProperty(
        fc.record({
          withdrawal: fc.constantFrom(
            "none" as const,
            "before_reservation" as const,
            "failed" as const,
            "since_reservation" as const,
          ),
          redaction: fc.constantFrom(
            "none" as const,
            "trail" as const,
            "row" as const,
          ),
          document: fc.constantFrom(
            "stored" as const,
            "replaced" as const,
            "replacement_pending" as const,
            "settled_without" as const,
          ),
          claimedBefore: fc.boolean(),
          lastError: fc.boolean(),
          changes: fc.constantFrom(1 as const, 2 as const),
          desired: fc.constantFrom(
            "other_content" as const,
            "same_content" as const,
            "other_index" as const,
            "erase" as const,
          ),
        }),
        async ({
          withdrawal,
          redaction,
          document,
          claimedBefore,
          lastError,
          changes,
          desired,
        }) => {
          const served = await servedEntity({
            beforeReservation: async (entityId) => {
              if (withdrawal === "before_reservation") {
                await recordWithdrawal(entityId);
              }
            },
          });
          const { entityId, revision } = served;
          await changeDesired(entityId, 2, {
            action: "upsert",
            fingerprint:
              desired === "same_content" ? fingerprint(0) : fingerprint(1),
          });
          await previousPrepare(entityId, revision);
          if (withdrawal === "since_reservation") {
            await recordWithdrawal(entityId);
          }
          if (document === "replaced") {
            await replaceText(entityId);
          }
          if (document === "replacement_pending") {
            await run(sql`
              UPDATE case_law_decisions
              SET content_hash = NULL, corpus_mirror_status = 'pending'
              WHERE id = ${entityId}
            `);
          }
          if (document === "settled_without") {
            await run(sql`
              UPDATE case_law_decisions SET content_hash = NULL
              WHERE id = ${entityId}
            `);
          }
          if (withdrawal === "failed") {
            await recordJob(entityId, "withdraw", "failed");
          }
          if (redaction === "trail") {
            await recordJob(entityId, "redact", "failed");
          }
          if (redaction === "row") {
            await redactRow(entityId);
          }
          if (claimedBefore) {
            await previousClaim(revision);
            await previousSweepCleanup(revision);
          }
          await run(sql`
            UPDATE corpus_index_projection_intents
            SET last_error = ${lastError ? "projection revision scheduled by erasure" : null}
            WHERE id = ${revision}
          `);
          if (changes === 2) {
            await changeDesired(
              entityId,
              3,
              desired === "erase"
                ? { action: "erase" }
                : {
                    action: "upsert",
                    fingerprint:
                      desired === "same_content"
                        ? fingerprint(0)
                        : fingerprint(2),
                  },
            );
          }
          if (changes === 2 && desired === "other_index") {
            await run(sql`
              UPDATE case_law_decisions SET projection_epoch = 4
              WHERE id = ${entityId}
            `);
            await run(sql`
              UPDATE corpus_index_projection_states
              SET desired_epoch = 4, desired_index_id = 'case_law_v5_other'
              WHERE entity_id = ${entityId}
            `);
          }

          const decision =
            (
              await db.transaction(
                async (tx) =>
                  await corpusProjectionCleanupDecisionQuery(
                    testTransaction(tx),
                    {
                      family: caseLaw.family,
                      intentIds: [revisionId(revision)],
                    },
                  ),
              )
            ).at(0)?.disposition ?? panic("No decision");
          const restores =
            decision === "restorable" || decision === "kept_superseded";
          expect({ admitted: await guardAdmitsRestore(revision) }).toEqual({
            admitted: restores,
          });

          const oneChange = changes === 1;
          const erased = changes === 2 && desired === "erase";
          const sameContent = desired === "same_content";
          const recorded =
            withdrawal === "since_reservation" ||
            redaction !== "none" ||
            document === "settled_without";
          const untouched = !claimedBefore && !lastError && !erased;
          expect(decision).toBe(
            (() => {
              if (erased) {
                return "unserved";
              }
              if (untouched && (oneChange || sameContent)) {
                return "restorable";
              }
              if (claimedBefore) {
                return "served_after_delete";
              }
              return untouched && !recorded && desired !== "other_index"
                ? "kept_superseded"
                : "served_unproven";
            })(),
          );
        },
      ),
      { numRuns: 64 },
    );
  });
});
