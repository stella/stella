import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import { compareCodeUnit } from "@stll/collation";

import { DEFAULT_STATEMENT_CEILING } from "@/api/lib/db/statement-ceiling";
import { BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK } from "@/api/lib/scheduler/tasks/case-law-redaction-tombstone-backfill";
import {
  REDACTION_TOMBSTONE_BACKFILL_JOB_ID,
  REDACTION_TOMBSTONE_BACKFILL_PAGE_SIZE,
} from "@/api/lib/scheduler/tasks/case-law-redaction-tombstone-backfill-job";

import { withTimedQueryPerfFixture } from "./fixture";
import {
  scaleViolations,
  scheduledJobBudgetProblems,
  writeScaleViolations,
} from "./measurement";
import {
  REDACTION_ACTIVE_GENERATIONS,
  redactionPageErasures,
  redactionTombstonePageCompleted,
  seedRedactionTombstoneScenario,
} from "./redaction-tombstone-seed";
import { measureScheduledJobRun } from "./scheduled-run";

const enabled = process.env["STELLA_RUN_QUERY_PERF_TESTS"] === "true";

describe.skipIf(!enabled)("redaction tombstone read budget (postgres)", () => {
  // timeout: clone creation, two bulk seeds and EXPLAIN runs share the fixture's 300-second deadline.
  test.each(["repair", "inline-raw", "settled"] as const)(
    "measures the full bounded %s page at both corpus sizes",
    async (cohort) => {
      // One clone per cohort, both sizes in it in a fixed order.
      await withTimedQueryPerfFixture({
        databaseUrl:
          process.env["DATABASE_URL"] ?? panic("Missing PostgreSQL test URL"),
        profileId: "redaction",
        timeoutMs: 300_000,
        run: async ({ db: database, cloneMs }) => {
          const measurements = [];
          for (const rows of [15_000, 30_000]) {
            // db-await-in-loop: each population starts from the same unprocessed audit page.
            await seedRedactionTombstoneScenario(
              database,
              { type: "redaction-tombstones", cohort, rows },
              { generations: REDACTION_ACTIVE_GENERATIONS },
            );
            // db-await-in-loop: measure the registered task at each independent population size.
            const measured = await measureScheduledJobRun({
              database,
              jobId: REDACTION_TOMBSTONE_BACKFILL_JOB_ID,
              task: BACKFILL_CASE_LAW_REDACTION_TOMBSTONES_TASK,
            });
            // Printed first, so a page over its budget shows where it went.
            console.info(
              "redaction-tombstone-read-budget",
              JSON.stringify({
                cohort,
                rows,
                cloneMs,
                ...measured.metrics,
                reads: measured.readMetrics,
                writes: measured.writeMetrics,
                writeRowsTouched: measured.writeRowsTouched,
                writtenRows: measured.writtenRows,
                statements: measured.statements,
              }),
            );
            expect(measured.planViolations).toEqual([]);
            // A writing job is held to its read and write limits separately.
            expect(
              scheduledJobBudgetProblems(
                "scheduled.caseLaw.redactionTombstones.v3",
                measured,
              ),
            ).toEqual([]);
            // db-await-in-loop: the assertion observes committed work before reseeding the next population.
            expect(await redactionTombstonePageCompleted(database)).toBe(true);
            // Each decision the page tombstones is erased from every active
            // generation in the measured run.
            expect(await redactionPageErasures(database)).toEqual(
              cohort === "repair"
                ? REDACTION_ACTIVE_GENERATIONS.map(({ generation }) => ({
                    generation,
                    erasures: REDACTION_TOMBSTONE_BACKFILL_PAGE_SIZE,
                  })).toSorted((left, right) =>
                    compareCodeUnit(left.generation, right.generation),
                  )
                : [],
            );
            expect(
              measured.statements.some(({ statement }) =>
                statement.startsWith(
                  'update "case_law_decisions" set "source_raw"',
                ),
              ),
            ).toBe(true);
            // One page stays under the scheduler's default statement ceiling.
            expect(measured.statements.length).toBeLessThanOrEqual(
              DEFAULT_STATEMENT_CEILING,
            );
            measurements.push(measured);
          }
          const [size, double] = measurements;
          if (size === undefined || double === undefined) {
            panic("Missing redaction measurements");
          }
          expect([
            ...scaleViolations({
              size: size.readMetrics.sharedBlocks,
              double: double.readMetrics.sharedBlocks,
              indexSearches: {
                size: size.readIndexSearches,
                double: double.readIndexSearches,
              },
            }),
            ...writeScaleViolations({ size, double }),
          ]).toEqual([]);
        },
      });
    },
    300_000,
  );
});
