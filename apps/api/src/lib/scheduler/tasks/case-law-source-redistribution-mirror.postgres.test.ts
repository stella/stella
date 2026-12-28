import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import * as fc from "fast-check";
import * as v from "valibot";

import { assertProperty } from "@stll/property-testing";

import {
  createScriptBackfillRuntime,
  onSuppliedSlot,
} from "@/api/db/backfill-runtime";
import {
  caseLawSources,
  databaseBackfillStates,
  schedulerJobs,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { DECISION_SOURCE_REDISTRIBUTION } from "@/api/lib/case-law/redistribution-sql";
import { executedRows } from "@/api/lib/db/executed-rows";
import type { CorpusSourceDescriptor } from "@/api/lib/legal-search/corpus-source";
import { logger } from "@/api/lib/observability/logger";
import { SCHEDULER_BACKFILL_IDS } from "@/api/lib/scheduler/backfill-config";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import {
  createCaseLawSourceRedistributionMirrorTask,
  MIRROR_CASE_LAW_SOURCE_REDISTRIBUTION_TASK,
  mirrorSourceRedistributionStep,
} from "./case-law-source-redistribution-mirror";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const MIRROR_TEST_TIMEOUT_MS = 240_000;

const descriptorFor = (
  allowsRedistribution: boolean,
): CorpusSourceDescriptor => ({
  license: allowsRedistribution ? "public-domain" : "restricted",
  attribution: null,
  allowsRedistribution,
  allowsDerivedAi: false,
});

const databaseUrl = () =>
  process.env["DATABASE_URL"] ??
  panic("The source redistribution mirror proof requires DATABASE_URL");

/**
 * Committed sources of the test's own, removed with their decisions at the
 * end: the mirror reads other transactions' commits, which a fixture rolled
 * back in one transaction would never let it see.
 */
const withSources = async (
  count: number,
  work: (
    db: GatedTestDb,
    sources: SafeId<"caseLawSource">[],
    openClient: () => GatedTestDb,
  ) => Promise<void>,
) => {
  await withGatedTestClients(databaseUrl(), async ({ openClient }) => {
    const { db } = openClient({ max: 1 });
    const sources = Array.from({ length: count }, () =>
      createSafeId<"caseLawSource">(),
    );
    await db.insert(caseLawSources).values(
      sources.map((id, index) =>
        caseLawSourceRow({
          id,
          adapterKey: `redistribution-mirror-${String(index)}`,
          name: `Redistribution mirror ${id}`,
          descriptor: descriptorFor(true),
        }),
      ),
    );
    try {
      await work(db, sources, () => openClient({ max: 1 }).db);
    } finally {
      await db
        .delete(caseLawSources)
        .where(inArray(caseLawSources.id, sources));
    }
  });
};

let decisionCounter = 0;

const insertDecisions = async (
  db: Pick<GatedTestDb, "execute">,
  sourceId: SafeId<"caseLawSource">,
  count: number,
) => {
  const first = decisionCounter;
  decisionCounter += count;
  await db.execute(sql`
    INSERT INTO case_law_decisions
      (id, source_id, case_number, country, court, language, decision_date)
    SELECT gen_random_uuid(), ${sourceId}::uuid,
      '31 Cdo ' || (${first}::integer + i)::text || '/2024',
      'CZE', 'Nejvyšší soud', 'cs', DATE '2024-03-01' + i
    FROM generate_series(1, ${count}::integer) AS i
  `);
};

const setPolicy = async (
  db: GatedTestDb,
  sourceId: SafeId<"caseLawSource">,
  allowsRedistribution: boolean,
) => {
  await db.execute(sql`
    UPDATE case_law_sources
    SET descriptor = ${JSON.stringify(descriptorFor(allowsRedistribution))}::text::jsonb
    WHERE id = ${sourceId}::uuid
  `);
};

/** One governed step, in a transaction of its own, as the task runs it. */
const step = async (db: GatedTestDb, cursor: string | null, size: number) =>
  await db.transaction(async (tx) => {
    const next = await mirrorSourceRedistributionStep(tx, cursor, size);
    return {
      cursor: next.walk === null ? null : JSON.stringify(next.walk),
      phase: next.phase,
    };
  });

/** Steps until no source owes a walk; a bounded number of them. */
const mirrorUntilIdle = async (
  db: GatedTestDb,
  cursor: string | null,
  size: number,
) => {
  let current = cursor;
  for (let attempt = 0; attempt < 400; attempt += 1) {
    // db-await-in-loop: the mirror's steps are sequential by design; each reads the commit of the last.
    const next = await step(db, current, size);
    if (next.phase === "idle") {
      return;
    }
    current = next.cursor;
  }
  panic("The mirror did not settle within 400 steps");
};

const mirrorStateSchema = v.object({
  mismatched: v.number(),
  unowned: v.number(),
  unmirrored: v.number(),
});

/**
 * `mismatched`: decisions whose copy differs from their source's policy.
 * `unowned`: such decisions of a source the mirror counts as settled, which
 * nothing would ever correct. `unmirrored`: sources owed a walk.
 */
const readMirrorState = async (
  db: GatedTestDb,
  sources: readonly SafeId<"caseLawSource">[],
) =>
  v.parse(
    mirrorStateSchema,
    executedRows(
      await db.execute(sql`
        SELECT
          count(*) FILTER (WHERE decision.source_redistribution <> expected.value)::integer AS mismatched,
          count(*) FILTER (
            WHERE decision.source_redistribution <> expected.value
              AND source.redistribution_mirrored_epoch = source.redistribution_epoch
          )::integer AS unowned,
          (
            SELECT count(*)::integer FROM case_law_sources
            WHERE id = ANY(string_to_array(${sources.join(",")}, ',')::uuid[])
              AND redistribution_mirrored_epoch < redistribution_epoch
          ) AS unmirrored
        FROM case_law_decisions AS decision
        JOIN case_law_sources AS source ON source.id = decision.source_id
        CROSS JOIN LATERAL (
          SELECT CASE
            WHEN source.descriptor IS NULL
              OR (source.descriptor ->> 'allowsRedistribution') = 'true'
            THEN ${DECISION_SOURCE_REDISTRIBUTION.allowed}
            ELSE ${DECISION_SOURCE_REDISTRIBUTION.withheld}
          END AS value
        ) AS expected
        WHERE decision.source_id = ANY(string_to_array(${sources.join(",")}, ',')::uuid[])
      `),
    ).at(0),
  );

const operationArbitrary = fc.oneof(
  fc.record({
    type: fc.constant("insert" as const),
    source: fc.nat(1),
    count: fc.integer({ min: 1, max: 6 }),
  }),
  fc.record({
    type: fc.constant("policy" as const),
    source: fc.nat(1),
    allowsRedistribution: fc.boolean(),
  }),
  fc.record({
    type: fc.constant("step" as const),
    size: fc.integer({ min: 1, max: 4 }),
  }),
);

describe.skipIf(!enabled)("case-law source redistribution mirror", () => {
  test(
    "every decision carries its source's policy whatever the writer sets",
    async () => {
      await withSources(1, async (db, [sourceId]) => {
        const source = sourceId ?? panic("one source");
        await setPolicy(db, source, false);
        await insertDecisions(db, source, 2);
        // A writer naming the column gets the policy, not its own value.
        await db.execute(sql`
          UPDATE case_law_decisions SET source_redistribution = 'allowed'
          WHERE source_id = ${source}::uuid
        `);
        expect(await readMirrorState(db, [source])).toMatchObject({
          mismatched: 0,
        });
        // A writer cannot settle the mirror ahead of the policy.
        await db.execute(sql`
          UPDATE case_law_sources
          SET redistribution_mirrored_epoch = redistribution_epoch + 5,
            redistribution_epoch = 1
          WHERE id = ${source}::uuid
        `);
        const [epochs] = executedRows(
          await db.execute(sql`
            SELECT redistribution_epoch::integer AS epoch,
              redistribution_mirrored_epoch::integer AS mirrored
            FROM case_law_sources WHERE id = ${source}::uuid
          `),
        );
        expect(epochs).toEqual({ epoch: 2, mirrored: 0 });
      });
    },
    MIRROR_TEST_TIMEOUT_MS, // timeout: commits and walks real decisions through separate transactions on the shared test database.
  );

  test(
    "a walk waits for a writer that read the policy before it changed",
    async () => {
      await withSources(1, async (db, [sourceId], openClient) => {
        const source = sourceId ?? panic("one source");
        const writer = openClient();
        await setPolicy(db, source, false);
        await mirrorUntilIdle(db, null, 4);
        let releaseWriter = () => {};
        const writerHeld = new Promise<void>((resolve) => {
          releaseWriter = resolve;
        });
        let writerInserted = () => {};
        const inserted = new Promise<void>((resolve) => {
          writerInserted = resolve;
        });
        // The writer derives `withheld`, then stays open across the change.
        const writing = writer.transaction(async (tx) => {
          await insertDecisions(tx, source, 3);
          writerInserted();
          await writerHeld;
        });
        await inserted;
        const walked = await (async () => {
          try {
            await setPolicy(db, source, true);
            const started = await step(db, null, 4);
            // The walk takes no step past the writer it found open.
            const blocked = await step(db, started.cursor, 4);
            return { started, blocked };
          } finally {
            releaseWriter();
            await writing;
          }
        })();
        expect(walked.started.phase).toBe("started");
        expect(walked.blocked.phase).toBe("waiting");
        await mirrorUntilIdle(db, walked.blocked.cursor, 4);
        expect(await readMirrorState(db, [source])).toEqual({
          mismatched: 0,
          unowned: 0,
          unmirrored: 0,
        });
      });
    },
    MIRROR_TEST_TIMEOUT_MS, // timeout: commits and walks real decisions through separate transactions on the shared test database.
  );

  test(
    "a walk stops at a decision another writer holds and rewrites it once it is free",
    async () => {
      await withSources(1, async (db, [sourceId], openClient) => {
        const source = sourceId ?? panic("one source");
        const writer = openClient();
        await insertDecisions(db, source, 4);
        await mirrorUntilIdle(db, null, 4);
        await setPolicy(db, source, false);
        const started = await step(db, null, 4);
        const held = Promise.withResolvers<undefined>();
        const released = Promise.withResolvers<undefined>();
        // The third in id order, taken after the walk began. Found before it is
        // locked: a locking query also locks the rows its OFFSET passes over.
        const writing = writer.transaction(async (tx) => {
          await tx.execute(sql`
            SELECT id FROM case_law_decisions
            WHERE id = (
              SELECT id FROM case_law_decisions
              WHERE source_id = ${source}::uuid
              ORDER BY id OFFSET 2 LIMIT 1
            )
            FOR NO KEY UPDATE
          `);
          held.resolve(undefined);
          await released.promise;
        });
        const walked = await (async () => {
          try {
            await Promise.race([held.promise, writing]);
            const before = await step(db, started.cursor, 4);
            const mismatched = await readMirrorState(db, [source]);
            return {
              before,
              mismatched,
              blocked: await step(db, before.cursor, 4),
            };
          } finally {
            released.resolve(undefined);
            await writing;
          }
        })();
        expect(walked.before.phase).toBe("walked");
        expect(walked.mismatched).toMatchObject({ mismatched: 2, unowned: 0 });
        expect(walked.blocked).toEqual({
          cursor: walked.before.cursor,
          phase: "waiting",
        });
        await mirrorUntilIdle(db, walked.blocked.cursor, 4);
        expect(await readMirrorState(db, [source])).toEqual({
          mismatched: 0,
          unowned: 0,
          unmirrored: 0,
        });
      });
    },
    MIRROR_TEST_TIMEOUT_MS, // timeout: commits and walks real decisions through separate transactions on the shared test database.
  );

  test(
    "the scheduled task walks every source it owes under a normal verdict",
    async () => {
      await withSources(2, async (db, sources) => {
        const [withheld, allowed] = sources;
        await insertDecisions(db, withheld ?? panic("two sources"), 7);
        await insertDecisions(db, allowed ?? panic("two sources"), 3);
        await setPolicy(db, withheld ?? panic("two sources"), false);
        const runId = createSafeId<"schedulerJobRun">();
        const [job] = await db
          .insert(schedulerJobs)
          .values({
            id: `source-redistribution-mirror-${runId}`,
            description: "Source redistribution mirror fixture",
            nextRunAt: new Date("2026-11-30T12:00:00Z"),
            schedule: { type: "interval", everyMs: 60_000 },
            task: MIRROR_CASE_LAW_SOURCE_REDISTRIBUTION_TASK,
          })
          .returning();
        const scheduled =
          job ?? panic("The scheduler fixture was not inserted");
        try {
          const task = createCaseLawSourceRedistributionMirrorTask({
            createRuntime: (options) =>
              createScriptBackfillRuntime({
                ...onSuppliedSlot(options, {
                  tryAcquire: async () => true,
                  release: () => {},
                }),
                readVerdict: async () => ({ kind: "normal", signals: [] }),
              }),
          });
          const outcome = await task({
            db: asTestRaw<SchedulerDb>(db),
            job: scheduled,
            dueAt: DueSlot.of(scheduled),
            payload: null,
            runId,
            scheduleContinuation: () => {},
            signal: new AbortController().signal,
            logger,
          });
          expect(outcome === undefined || outcome.isOk()).toBe(true);
          expect(await readMirrorState(db, sources)).toEqual({
            mismatched: 0,
            unowned: 0,
            unmirrored: 0,
          });
        } finally {
          await db
            .delete(schedulerJobs)
            .where(eq(schedulerJobs.id, scheduled.id));
          await db
            .delete(databaseBackfillStates)
            .where(
              eq(
                databaseBackfillStates.name,
                SCHEDULER_BACKFILL_IDS.sourceRedistribution,
              ),
            );
        }
      });
    },
    MIRROR_TEST_TIMEOUT_MS, // timeout: commits and walks real decisions through separate transactions on the shared test database.
  );

  test(
    "the mirror follows any sequence of writes and policy changes",
    async () => {
      await withSources(2, async (db, sources) => {
        const sourceAt = (index: number) =>
          sources.at(index) ?? panic(`source ${String(index)}`);
        await assertProperty(
          "the mirror follows any sequence of writes and policy changes",
          fc.asyncProperty(
            fc.array(operationArbitrary, { minLength: 1, maxLength: 14 }),
            async (operations) => {
              await db.execute(sql`
                DELETE FROM case_law_decisions WHERE source_id = ANY(string_to_array(${sources.join(",")}, ',')::uuid[])
              `);
              let cursor: string | null = null;
              for (const operation of operations) {
                switch (operation.type) {
                  case "insert":
                    // db-await-in-loop: the operations are a sequence; each commits before the next.
                    await insertDecisions(
                      db,
                      sourceAt(operation.source),
                      operation.count,
                    );
                    break;
                  case "policy":
                    // db-await-in-loop: the operations are a sequence; each commits before the next.
                    await setPolicy(
                      db,
                      sourceAt(operation.source),
                      operation.allowsRedistribution,
                    );
                    break;
                  case "step":
                    // db-await-in-loop: the operations are a sequence; each commits before the next.
                    cursor = (await step(db, cursor, operation.size)).cursor;
                    break;
                  default:
                    operation satisfies never;
                }
                // A decision that disagrees with its policy belongs to a
                // source the mirror still owes a walk.
                // db-await-in-loop: the invariant holds after every operation.
                expect((await readMirrorState(db, sources)).unowned).toBe(0);
              }
              await mirrorUntilIdle(db, cursor, 3);
              expect(await readMirrorState(db, sources)).toEqual({
                mismatched: 0,
                unowned: 0,
                unmirrored: 0,
              });
            },
          ),
          { numRuns: 25 },
        );
      });
    },
    MIRROR_TEST_TIMEOUT_MS, // timeout: commits and walks real decisions through separate transactions on the shared test database.
  );
});
