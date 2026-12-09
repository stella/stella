import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import { executedRows } from "@/api/lib/db/executed-rows";
import type { GatedTestDb } from "@/api/tests/gated-test-database";

import {
  BOUNDED_READ_CASES,
  boundedReadViolations,
  type BoundedReadWork,
  measureBoundedRead,
} from "./bounded-reads";
import { withQueryPerfFixture } from "./fixture";
import {
  seedSkewedFixture,
  SKEW_SCALES,
  type SkewedFixture,
  type SkewScale,
} from "./skewed-fixture";

const enabled = process.env["STELLA_RUN_QUERY_PERF_TESTS"] === "true";

const Explained = v.tuple([
  v.object({
    "QUERY PLAN": v.tuple([
      v.object({ Plan: v.object({ "Plan Rows": v.number() }) }),
    ]),
  }),
]);

/** What the planner expects of the large source, and what it holds. */
const largeSourceRows = async (
  database: GatedTestDb,
  fixture: SkewedFixture,
) => {
  const [explained] = v.parse(
    Explained,
    executedRows(
      await database.execute(
        sql`EXPLAIN (FORMAT JSON) SELECT id FROM case_law_decisions WHERE source_id = ${fixture.sources.large}`,
      ),
    ),
  );
  const [held] = v.parse(
    v.tuple([v.object({ rows: v.number() })]),
    executedRows(
      await database.execute(
        sql`SELECT count(*)::integer AS rows FROM case_law_decisions WHERE source_id = ${fixture.sources.large}`,
      ),
    ),
  );
  return {
    planned: explained["QUERY PLAN"][0].Plan["Plan Rows"],
    held: held.rows,
  };
};

describe.skipIf(!enabled)(
  "bounded reads on a skewed population (postgres)",
  () => {
    // timeout: two clones, two fixture builds and every case's measurement share it.
    test("each bounded read touches the rows of its page at 1x and at 4x", async () => {
      const measured = new Map<SkewScale, BoundedReadWork[]>();
      for (const scale of SKEW_SCALES) {
        // db-await-in-loop: each scale builds its own clone, one after the other.
        await withQueryPerfFixture({
          databaseUrl:
            process.env["DATABASE_URL"] ?? panic("Missing PostgreSQL test URL"),
          profileId: "work_meter",
          timeoutMs: 90_000,
          run: async (database) => {
            const fixture = await seedSkewedFixture(database, scale);
            // The planner sees production's large source; the fixture holds
            // its own, which grows with the scale.
            expect(await largeSourceRows(database, fixture)).toEqual({
              planned: 100_000,
              held: fixture.children.large,
            });
            const works: BoundedReadWork[] = [];
            for (const readCase of BOUNDED_READ_CASES) {
              // db-await-in-loop: each case is its own rolled-back measurement.
              works.push(await measureBoundedRead(database, readCase, fixture));
            }
            measured.set(scale, works);
          },
        });
      }
      console.info("bounded-read-work", JSON.stringify([...measured]));
      const violations = BOUNDED_READ_CASES.flatMap((readCase) => {
        const [base, scaled] = SKEW_SCALES.map(
          (scale) =>
            measured.get(scale)?.find(({ id }) => id === readCase.id) ??
            panic(`Missing ${readCase.id} at ${String(scale)}x`),
        );
        return base === undefined || scaled === undefined
          ? panic(`Missing ${readCase.id}`)
          : boundedReadViolations(readCase, { base, scaled });
      });
      expect(violations).toEqual([]);
    }, 180_000);
  },
);
