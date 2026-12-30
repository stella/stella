import { panic } from "better-result";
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
import {
  seedRequestWorkCorpus,
  settleRequestWorkCorpus,
} from "./request-work-seed";
import { assertUnusedCopy } from "./seeded-tables";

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
