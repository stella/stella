import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { rejectionOf } from "@stll/property-testing/rejection";

import {
  BUFFER_OBJECT_CLEANUP_INTENT_STATUS,
  bufferObjectCleanupIntents,
} from "@/api/db/schema";
import { createSafeId, toSafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

import { withQueryPerfFixture } from "./fixture";
import { measureLibraryUsageRecountHistory } from "./library-usage-recount-run";
import {
  seedRequestWorkCorpus,
  settleRequestWorkCorpus,
} from "./request-work-seed";
import { assertUnusedCopy } from "./seeded-tables";
import { QUERY_PERF_CONNECTION_SETTINGS } from "./settings";

const enabled = process.env["STELLA_RUN_QUERY_PERF_TESTS"] === "true";
const SEED_STATISTICS_TIMEOUT_MS = 300_000;

const statisticsRow = v.strictObject({ column: v.string(), stats: v.string() });

/**
 * Every column and index expression statistic of the public schema, as
 * text: what the planner prices a measured statement from.
 */
const publicStatistics = async (database: GatedTestDb) =>
  v.parse(
    v.array(statisticsRow),
    executedRows(
      await database.execute(sql`SELECT tablename || '.' || attname AS "column",
          row(inherited, null_frac, avg_width, n_distinct, most_common_vals::text,
            most_common_freqs::text, histogram_bounds::text, correlation,
            most_common_elems::text, most_common_elem_freqs::text,
            elem_count_histogram::text)::text AS stats
        FROM pg_stats
        WHERE schemaname = 'public'
        ORDER BY 1, inherited`),
    ),
  );

describe.skipIf(!enabled)("query-perf seed statistics", () => {
  test(
    "settling the seeded corpus again leaves every statistic as it was",
    async () => {
      await withQueryPerfFixture({
        databaseUrl:
          process.env["DATABASE_URL"] ??
          panic("DATABASE_URL required for the seed statistics check"),
        profileId: "seed_statistics",
        timeoutMs: SEED_STATISTICS_TIMEOUT_MS,
        run: async (db, deadline) => {
          await deadline.run(
            "seed",
            async () =>
              await seedRequestWorkCorpus(db, {
                languageAlternates: true,
                broadTopic: true,
              }),
          );
          const seeded = await publicStatistics(db);
          await deadline.run(
            "settle again",
            async () => await settleRequestWorkCorpus(db),
          );
          expect(seeded.length).toBeGreaterThan(0);
          expect(await publicStatistics(db)).toEqual(seeded);
        },
      });
    },
    SEED_STATISTICS_TIMEOUT_MS + 60_000, // timeout: seeds the corpus and analyzes it twice inside the fixture's own deadline.
  );

  test(
    "a session that still reads what a fixture deleted changes no measured page",
    async () => {
      const writePages = async (heldBack: boolean) => {
        let pages: number[] = [];
        await withQueryPerfFixture({
          databaseUrl:
            process.env["DATABASE_URL"] ??
            panic("DATABASE_URL required for the held snapshot check"),
          profileId: "seed_statistics",
          timeoutMs: SEED_STATISTICS_TIMEOUT_MS,
          run: async (_db, _deadline, openClient) => {
            // The fixture clears its rows before each of the two sizes; the
            // statement after the second time says that VACUUM has run.
            const clearedTwice = Promise.withResolvers<undefined>();
            let vacuums = 0;
            const logger = {
              logQuery: (query: string) => {
                if (query.startsWith("VACUUM")) {
                  vacuums += query.includes("library_usage_events") ? 1 : 0;
                } else if (vacuums === 2) {
                  clearedTwice.resolve(undefined);
                }
              },
            };
            const measure = async () => {
              const runs = await measureLibraryUsageRecountHistory((options) =>
                openClient({ logger, ...options }),
              );
              pages = runs.map(({ writeMetrics }) => writeMetrics.sharedBlocks);
            };
            if (!heldBack) {
              await measure();
              return;
            }
            const { db: reader } = openClient({
              connection: QUERY_PERF_CONNECTION_SETTINGS,
            });
            const measuring = await reader.transaction(
              async (tx) => {
                await tx.execute(
                  sql`SELECT count(*) FROM library_usage_events`,
                );
                const running = Result.tryPromise(measure);
                await Promise.race([clearedTwice.promise, running]);
                return { running };
              },
              { isolationLevel: "repeatable read" },
            );
            Result.unwrap(await measuring.running);
          },
        });
        return pages;
      };

      const undisturbed = await writePages(false);
      const disturbed = await writePages(true);

      expect(undisturbed).toHaveLength(2);
      expect(disturbed.at(-1)).toBe(undisturbed.at(-1));
    },
    SEED_STATISTICS_TIMEOUT_MS + 60_000, // timeout: copies the migrated database twice, each inside the fixture's own deadline.
  );

  test(
    "a copy is refused once a table of a matter held a row, though the row is gone",
    async () => {
      await withQueryPerfFixture({
        databaseUrl:
          process.env["DATABASE_URL"] ??
          panic("DATABASE_URL required for the unused copy check"),
        profileId: "seed_statistics",
        timeoutMs: SEED_STATISTICS_TIMEOUT_MS,
        run: async (db) => {
          await assertUnusedCopy(db);
          const id = createSafeId<"pendingUpload">();
          await db.insert(bufferObjectCleanupIntents).values({
            id,
            objectKey: `office/${id}.txt`,
            organizationId: toSafeId<"organization">("office"),
            status: BUFFER_OBJECT_CLEANUP_INTENT_STATUS.ORPHANED,
          });
          await db
            .delete(bufferObjectCleanupIntents)
            .where(eq(bufferObjectCleanupIntents.id, id));
          expect(await rejectionOf(assertUnusedCopy(db))).toMatchObject({
            message: expect.stringContaining(
              "buffer_object_cleanup_intents (1 pages)",
            ),
          });
          await db.execute(sql`VACUUM ${bufferObjectCleanupIntents}`);
          expect(await rejectionOf(assertUnusedCopy(db))).toMatchObject({
            message: expect.stringContaining(
              "buffer_object_cleanup_intents (0 pages)",
            ),
          });
        },
      });
    },
    SEED_STATISTICS_TIMEOUT_MS + 60_000, // timeout: copies the migrated database inside the fixture's own deadline.
  );
});
