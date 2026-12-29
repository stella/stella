import type { PGlite } from "@electric-sql/pglite";
import { panic } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";
import * as v from "valibot";

import {
  assertProperty,
  propertyConfig,
  propertyTestTimeout,
} from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import {
  caseLawCalendarSeedState,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import {
  type BrowseCalendar,
  readBrowseCalendarHandler,
  readCalendarLevel,
} from "@/api/handlers/case-law/decisions/browse-hubs";
import { HttpStatusResponse } from "@/api/http/status";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { executedRows } from "@/api/lib/db/executed-rows";
import { caseLawCalendarCountsInvariant } from "@/api/lib/observability/data-invariants/case-law-calendar";
import { logger } from "@/api/lib/observability/logger";
import { createCaseLawCalendarSeedTask } from "@/api/lib/scheduler/tasks/case-law-calendar-seed";
import type { SchedulerTask } from "@/api/lib/scheduler/types";
import { isRecord } from "@/api/lib/type-guards";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { captureSeededRows } from "@/api/tests/helpers/seeded-rows";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/**
 * The calendar counts answer every browse calendar level exactly as the walk
 * over the published decisions does, through every state change a decision or
 * its source goes through, and never show a withheld source to the reader.
 */

const DB_TEST_TIMEOUT_MS = 120_000;
const COUNTRY = "CZE";
const COURTS = ["Calendar Court A", "Calendar Court B"] as const;
/** Never changed: keeps the country's population row, so readiness is decided by the seed state. */
const ANCHOR_COURT = "Calendar Anchor Court";
const DATES = [
  "2019-12-31",
  "2020-01-01",
  "2020-02-29",
  "2020-06-15",
  "2021-06-15",
  null,
] as const;
const LISTING_ONLY = { _stellaPartialObservation: { isListingOnly: true } };
const REDACTED_AT = new Date("2026-01-01T00:00:00.000Z");

const openSourceId = createSafeId<"caseLawSource">();
const withheldSourceId = createSafeId<"caseLawSource">();
const withheldDescriptor = (allowsRedistribution: boolean) =>
  ({
    allowsDerivedAi: false,
    allowsRedistribution,
    attribution: null,
    license: "restricted",
  }) as const;

let client: PGlite;
let db: ReturnType<typeof drizzle>;
let caseLawDb: CaseLawPublicReadDb;
let restoreSeededRows: () => Promise<void>;

const readerDb = async <T>(
  fn: (tx: CaseLawPublicReadTransaction) => Promise<T>,
) =>
  await withPublicLawReaderRole(db, async (roleTx) => {
    // SAFETY: the role transaction supplies the select surface the read uses.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test handle stands in for a transaction
    const tx = roleTx as unknown as CaseLawPublicReadTransaction;
    return await fn(tx);
  });

const foldAll = async () => {
  for (let round = 0; round < 64; round += 1) {
    // db-await-in-loop: each fold batch must commit before the next reads the queue.
    const row = executedRows(
      await db.execute(
        sql`SELECT population.done AND calendar.done AS done
          FROM public.fold_case_law_population_counts(2048) population,
            public.fold_case_law_calendar_counts(2048) calendar`,
      ),
    ).at(0);
    if (isRecord(row) && row["done"] === true) {
      return;
    }
  }
  panic("The fold did not drain");
};

/** Readiness off: the seed has not passed the country's sources. */
const answerByWalk = async () => {
  await db
    .update(caseLawCalendarSeedState)
    .set({ phase: "scan", sourceId: null, cursor: null })
    .where(eq(caseLawCalendarSeedState.slot, 0));
};

const answerByCalendar = async () => {
  await db
    .update(caseLawCalendarSeedState)
    .set({ phase: "complete", sourceId: null, cursor: null })
    .where(eq(caseLawCalendarSeedState.slot, 0));
};

type Level = { court: string; year?: number; month?: number };

const calendarAt = async (level: Level) => {
  const answer = await readBrowseCalendarHandler(
    { country: COUNTRY, ...level },
    caseLawDb,
  );
  return answer instanceof HttpStatusResponse
    ? panic(`The calendar refused ${JSON.stringify(level)}`)
    : answer;
};

/** One level as the reader reads it from the folded counts. */
const countsAt = async (level: Level) =>
  await readerDb(
    async (tx) => await readCalendarLevel(tx, COUNTRY, level, "counts"),
  );

/** Every level a reader can reach for the courts, walked from the years down. */
const everyLevel = async (read: (level: Level) => Promise<BrowseCalendar>) => {
  const levels: { level: Level; answer: unknown }[] = [];
  for (const court of COURTS) {
    // db-await-in-loop: one court's levels at a time, each read on its own transaction.
    const years = await read({ court });
    levels.push({ level: { court }, answer: years });
    for (const { value: year } of years.periods) {
      // db-await-in-loop: the months of each year the years level names.
      const months = await read({ court, year });
      levels.push({ level: { court, year }, answer: months });
      for (const { value: month } of months.periods) {
        // db-await-in-loop: the days of each month the months level names.
        levels.push({
          level: { court, year, month },
          answer: await read({ court, year, month }),
        });
      }
    }
  }
  return levels;
};

const expectCalendarEqualsWalk = async () => {
  await answerByWalk();
  const walked = await everyLevel(calendarAt);
  await answerByCalendar();
  const counted = await everyLevel(countsAt);
  expect(counted).toEqual(walked);
};

/** Every level the walk names, read from the counts with their pending queue. */
const expectPendingEqualsWalk = async () => {
  await answerByWalk();
  const walked = await everyLevel(calendarAt);
  const pending = await readerDb(async (tx) => {
    const levels: { level: Level; answer: unknown }[] = [];
    for (const { level } of walked) {
      // db-await-in-loop: the levels the walk named, read in one transaction.
      levels.push({
        level,
        answer: await readCalendarLevel(tx, COUNTRY, level, "counts-pending"),
      });
    }
    return levels;
  });
  expect(pending).toEqual(walked);
};

const resetCourts = async () => {
  await db
    .delete(caseLawDecisions)
    .where(inArray(caseLawDecisions.court, [...COURTS]));
  await db
    .update(caseLawSources)
    .set({ descriptor: withheldDescriptor(false) })
    .where(eq(caseLawSources.id, withheldSourceId));
  await foldAll();
};

type DecisionState = {
  court: (typeof COURTS)[number];
  source: "open" | "withheld";
  date: string | null;
  publication: "published" | "redacted" | "listing";
};

const decisionValues = (
  id: SafeId<"caseLawDecision">,
  state: DecisionState,
) => ({
  id,
  caseNumber: `calendar ${id}`,
  country: COUNTRY,
  court: state.court,
  language: "cs",
  sourceId: state.source === "open" ? openSourceId : withheldSourceId,
  decisionDate: state.date,
  redactedAt: state.publication === "redacted" ? REDACTED_AT : null,
  metadata: state.publication === "listing" ? LISTING_ONLY : {},
});

const stateArbitrary: fc.Arbitrary<DecisionState> = fc.record({
  court: fc.constantFrom(...COURTS),
  source: fc.constantFrom("open", "withheld"),
  date: fc.constantFrom(...DATES),
  publication: fc.constantFrom("published", "redacted", "listing"),
});

/**
 * A state change: rewrite one decision (publish, withdraw, court rename or
 * merge, date correction to and from undated, source move), delete one, or
 * flip the withheld source's redistribution.
 */
type Change =
  | { type: "rewrite"; index: number; to: Partial<DecisionState> }
  | { type: "delete"; index: number }
  | { type: "flip" };

const changeArbitrary: fc.Arbitrary<Change> = fc.oneof(
  fc.record({
    type: fc.constant("rewrite" as const),
    index: fc.nat({ max: 7 }),
    to: fc.record(
      {
        court: fc.constantFrom(...COURTS),
        source: fc.constantFrom("open", "withheld"),
        date: fc.constantFrom(...DATES),
        publication: fc.constantFrom("published", "redacted", "listing"),
      },
      { requiredKeys: [] },
    ),
  }),
  fc.record({
    type: fc.constant("delete" as const),
    index: fc.nat({ max: 7 }),
  }),
  fc.record({ type: fc.constant("flip" as const) }),
);

// timeout: an embedded Postgres pushes the whole schema before the seed.
beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client });
    // SAFETY: brand-only wrapper; the read never inspects the marker.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the branded handle carries no behaviour
    caseLawDb = readerDb as unknown as CaseLawPublicReadDb;
    await db.insert(caseLawSources).values([
      caseLawSourceRow({ adapterKey: "open", id: openSourceId, name: "open" }),
      caseLawSourceRow({
        adapterKey: "withheld",
        descriptor: withheldDescriptor(false),
        id: withheldSourceId,
        name: "withheld",
      }),
    ]);
    await db.insert(caseLawDecisions).values({
      caseNumber: "anchor",
      country: COUNTRY,
      court: ANCHOR_COURT,
      language: "cs",
      sourceId: openSourceId,
      decisionDate: "2020-01-01",
    });
    await foldAll();
    restoreSeededRows = await captureSeededRows({ $client: client });
  },
  { timeout: DB_TEST_TIMEOUT_MS },
);

// Every case starts from the seeded rows, whatever ran before it.
beforeEach(async () => {
  await restoreSeededRows();
});

afterAll(async () => {
  await client.close();
});

test(
  "the calendar counts answer every level as the walk does through every state change",
  async () => {
    await assertProperty(
      "the calendar counts answer every level as the walk does through every state change",
      fc.asyncProperty(
        fc.array(stateArbitrary, { minLength: 1, maxLength: 8 }),
        fc.array(changeArbitrary, { maxLength: 8 }),
        fc.boolean(),
        async (initial, changes, foldBeforeReading) => {
          await resetCourts();
          const ids = initial.map(() => createSafeId<"caseLawDecision">());
          const states = new Map(
            initial.map((state, index) => [ids[index], state]),
          );
          await db
            .insert(caseLawDecisions)
            .values(
              initial.map((state, index) =>
                decisionValues(ids[index] ?? panic("id"), state),
              ),
            );
          let withheldAllowed = false;
          for (const change of changes) {
            const id =
              "index" in change ? ids[change.index % ids.length] : undefined;
            const state = id === undefined ? undefined : states.get(id);
            switch (change.type) {
              case "flip":
                withheldAllowed = !withheldAllowed;
                // db-await-in-loop: each change commits before the next applies.
                await db
                  .update(caseLawSources)
                  .set({ descriptor: withheldDescriptor(withheldAllowed) })
                  .where(eq(caseLawSources.id, withheldSourceId));
                break;
              case "delete":
                if (id !== undefined && state !== undefined) {
                  states.delete(id);
                  // db-await-in-loop: each change commits before the next applies.
                  await db
                    .delete(caseLawDecisions)
                    .where(eq(caseLawDecisions.id, id));
                }
                break;
              case "rewrite":
                if (id !== undefined && state !== undefined) {
                  const next = { ...state, ...change.to };
                  const { id: _id, ...values } = decisionValues(id, next);
                  if (
                    state.publication === "redacted" &&
                    next.publication !== "redacted"
                  ) {
                    const before = await db
                      .select({
                        court: caseLawDecisions.court,
                        sourceId: caseLawDecisions.sourceId,
                        decisionDate: caseLawDecisions.decisionDate,
                        redactedAt: caseLawDecisions.redactedAt,
                        metadata: caseLawDecisions.metadata,
                      })
                      .from(caseLawDecisions)
                      .where(eq(caseLawDecisions.id, id));
                    // db-await-in-loop: clearing redacted_at on an erased row is refused and leaves state unchanged.
                    const refused = await rejectionOf(
                      db
                        .update(caseLawDecisions)
                        .set(values)
                        .where(eq(caseLawDecisions.id, id)),
                    );
                    expect(Bun.inspect(refused)).toContain(
                      "Cannot clear redacted_at on an erased case-law decision",
                    );
                    const after = await db
                      .select({
                        court: caseLawDecisions.court,
                        sourceId: caseLawDecisions.sourceId,
                        decisionDate: caseLawDecisions.decisionDate,
                        redactedAt: caseLawDecisions.redactedAt,
                        metadata: caseLawDecisions.metadata,
                      })
                      .from(caseLawDecisions)
                      .where(eq(caseLawDecisions.id, id));
                    expect(after).toEqual(before);
                    break;
                  }
                  states.set(id, next);
                  // db-await-in-loop: each change commits before the next applies.
                  await db
                    .update(caseLawDecisions)
                    .set(values)
                    .where(eq(caseLawDecisions.id, id));
                }
                break;
              default:
                change satisfies never;
            }
          }
          // Before the fold: the counts with their queue equal the walk.
          if (!foldBeforeReading) {
            await expectPendingEqualsWalk();
          }
          // After it: what a request reads equals the walk.
          await foldAll();
          await expectCalendarEqualsWalk();
        },
      ),
      propertyConfig({ numRuns: 12 }),
    );
  },
  propertyTestTimeout(240_000),
);

test(
  "the backfill projects earlier decisions once, while writers change them",
  async () => {
    await assertProperty(
      "the backfill projects earlier decisions once, while writers change them",
      fc.asyncProperty(
        fc.array(stateArbitrary, { minLength: 1, maxLength: 12 }),
        fc.array(fc.tuple(fc.nat({ max: 11 }), stateArbitrary), {
          maxLength: 6,
        }),
        fc.integer({ min: 1, max: 4 }),
        async (initial, writes, batchSize) => {
          await resetCourts();
          // Decisions written before the calendar existed: no projection.
          await db.execute(
            sql`ALTER TABLE public.case_law_decisions DISABLE TRIGGER case_law_calendar_decision_write`,
          );
          const ids = initial.map(() => createSafeId<"caseLawDecision">());
          await db
            .insert(caseLawDecisions)
            .values(
              initial.map((state, index) =>
                decisionValues(ids[index] ?? panic("id"), state),
              ),
            );
          await db.execute(
            sql`ALTER TABLE public.case_law_decisions ENABLE TRIGGER case_law_calendar_decision_write`,
          );
          await db
            .update(caseLawCalendarSeedState)
            .set({ phase: "scan", sourceId: null, cursor: null })
            .where(eq(caseLawCalendarSeedState.slot, 0));
          // Seed batches and writes interleave until the seed completes.
          const redacted = new Set<SafeId<"caseLawDecision">>(
            initial.flatMap((state, index) =>
              state.publication === "redacted"
                ? [ids[index] ?? panic("id")]
                : [],
            ),
          );
          let pending = [...writes];
          for (let round = 0; round < 512; round += 1) {
            const write = pending.at(0);
            if (write !== undefined) {
              pending = pending.slice(1);
              const [index, state] = write;
              const id = ids[index % ids.length] ?? panic("id");
              const { id: _id, ...values } = decisionValues(id, state);
              if (redacted.has(id) && state.publication !== "redacted") {
                const before = await db
                  .select({
                    court: caseLawDecisions.court,
                    sourceId: caseLawDecisions.sourceId,
                    decisionDate: caseLawDecisions.decisionDate,
                    redactedAt: caseLawDecisions.redactedAt,
                    metadata: caseLawDecisions.metadata,
                  })
                  .from(caseLawDecisions)
                  .where(eq(caseLawDecisions.id, id));
                // db-await-in-loop: clearing redacted_at on an erased row is refused and leaves state unchanged.
                const refused = await rejectionOf(
                  db
                    .update(caseLawDecisions)
                    .set(values)
                    .where(eq(caseLawDecisions.id, id)),
                );
                expect(Bun.inspect(refused)).toContain(
                  "Cannot clear redacted_at on an erased case-law decision",
                );
                const after = await db
                  .select({
                    court: caseLawDecisions.court,
                    sourceId: caseLawDecisions.sourceId,
                    decisionDate: caseLawDecisions.decisionDate,
                    redactedAt: caseLawDecisions.redactedAt,
                    metadata: caseLawDecisions.metadata,
                  })
                  .from(caseLawDecisions)
                  .where(eq(caseLawDecisions.id, id));
                expect(after).toEqual(before);
              } else {
                // db-await-in-loop: a write commits between two seed batches.
                await db
                  .update(caseLawDecisions)
                  .set(values)
                  .where(eq(caseLawDecisions.id, id));
                if (state.publication === "redacted") {
                  redacted.add(id);
                }
              }
            }
            // db-await-in-loop: one bounded seed batch per round, as the scheduler runs it.
            const seeded = executedRows(
              await db.execute(
                sql`SELECT done FROM public.seed_case_law_calendar_counts(${batchSize})`,
              ),
            ).at(0);
            if (
              isRecord(seeded) &&
              seeded["done"] === true &&
              pending.length === 0
            ) {
              break;
            }
          }
          await foldAll();
          await expectCalendarEqualsWalk();
        },
      ),
      propertyConfig({ numRuns: 10 }),
    );
  },
  propertyTestTimeout(240_000),
);

/** What the reader role sees of the withheld source, directly and live. */
const withheldRowsSeenByReader = async () =>
  await readerDb(async (tx) => {
    const count = async (relation: string) => {
      const row = executedRows(
        await tx.execute(
          sql`SELECT count(*)::int AS rows FROM ${sql.raw(relation)} WHERE source_id = ${withheldSourceId}`,
        ),
      ).at(0);
      return isRecord(row) && typeof row["rows"] === "number"
        ? row["rows"]
        : panic(`No count for ${relation}`);
    };
    return {
      counts: await count("public.case_law_calendar_counts"),
      deltas: await count("public.case_law_calendar_deltas"),
      live: await count("public.case_law_calendar_counts_live"),
    };
  });

// timeout: four flips, each read three ways, on an embedded Postgres.
test(
  "the reader never sees a withheld source's calendar rows, before or after a redistribution flip",
  async () => {
    await resetCourts();
    await db.insert(caseLawDecisions).values(
      decisionValues(createSafeId<"caseLawDecision">(), {
        court: COURTS[0],
        source: "withheld",
        date: "2020-06-15",
        publication: "published",
      }),
    );
    const flip = async (allowed: boolean) => {
      await db
        .update(caseLawSources)
        .set({ descriptor: withheldDescriptor(allowed) })
        .where(eq(caseLawSources.id, withheldSourceId));
    };
    const none = { counts: 0, deltas: 0, live: 0 };

    // Pending: the withheld rows are queued, not folded.
    expect(await withheldRowsSeenByReader()).toEqual(none);
    await flip(true);
    expect(await withheldRowsSeenByReader()).toEqual({
      // A dated decision: its year, month and day rows.
      counts: 0,
      deltas: 3,
      live: 3,
    });
    await flip(false);
    expect(await withheldRowsSeenByReader()).toEqual(none);

    // Folded: the same rows, now counted.
    await foldAll();
    expect(await withheldRowsSeenByReader()).toEqual(none);
    await flip(true);
    expect(await withheldRowsSeenByReader()).toEqual({
      counts: 3,
      deltas: 0,
      live: 3,
    });
    await flip(false);
    expect(await withheldRowsSeenByReader()).toEqual(none);

    // The projections are not the reader's to read at all.
    const projections = await rejectionOf(
      readerDb(
        async (tx) =>
          await tx.execute(
            sql`SELECT count(*) FROM public.case_law_calendar_projections`,
          ),
      ),
    );
    expect(projections).toMatchObject({
      cause: {
        message: "permission denied for table case_law_calendar_projections",
      },
    });
    await answerByCalendar();
    const answer = await countsAt({ court: COURTS[0] });
    expect(answer.periods).toEqual([]);
  },
  DB_TEST_TIMEOUT_MS,
);

/**
 * The owner's census connection. After each transaction's first statement
 * it records the isolation and access the transaction actually runs under.
 */
const censusModes: unknown[] = [];
const censusStatements: Parameters<typeof db.execute>[0][] = [];
const censusDb = {
  transaction: async <T>(
    run: (tx: { execute: typeof db.execute }) => Promise<T>,
  ): Promise<T> =>
    await db.transaction(async (tx) => {
      let first = true;
      const recording = {
        execute: async (statement: Parameters<typeof db.execute>[0]) => {
          censusStatements.push(statement);
          const result = await tx.execute(statement);
          if (first) {
            first = false;
            censusModes.push(
              ...executedRows(
                await tx.execute(
                  sql`SELECT current_setting('transaction_isolation') AS isolation, current_setting('transaction_read_only') AS "readOnly"`,
                ),
              ),
            );
          }
          return result;
        },
      };
      return await run(asTestRaw(recording));
    }),
};

const census = () =>
  caseLawCalendarCountsInvariant({ db: censusDb, countries: [COUNTRY] });

const censusAt = (hour: number) => ({
  now: new Date(Date.UTC(2026, 11, 1, hour)),
  signal: new AbortController().signal,
});

const publishedIn = (court: (typeof COURTS)[number], date: string) =>
  decisionValues(createSafeId<"caseLawDecision">(), {
    court,
    source: "open",
    date,
    publication: "published",
  });

// timeout: the census reads every compared range twice on an embedded Postgres.
test(
  "the census holds on consistent counts, in one read-only repeatable-read snapshot, with the queue beyond the request window",
  async () => {
    await resetCourts();
    await db
      .insert(caseLawDecisions)
      .values(COURTS.map((court) => publishedIn(court, "2020-06-15")));
    await foldAll();
    await answerByCalendar();
    censusModes.length = 0;
    expect(await census().check(censusAt(10))).toEqual({
      status: "held",
      checked: 3,
    });
    expect(censusModes).toEqual([
      { isolation: "repeatable read", readOnly: "on" },
    ]);

    // Pending deltas, and the queue's identities far past the fold: requests
    // fall back to the walk, the census still compares the whole queue.
    await db
      .insert(caseLawDecisions)
      .values(COURTS.map((court) => publishedIn(court, "2020-06-16")));
    await db.execute(sql`
      SELECT setval(pg_get_serial_sequence('public.case_law_calendar_deltas', 'id'),
        (SELECT last_value FROM public.case_law_calendar_deltas_id_seq) + 20000)
    `);
    expect(
      executedRows(
        await db.execute(
          sql`SELECT public.case_law_calendar_ready(${COUNTRY}) AS ready`,
        ),
      ),
    ).toEqual([{ ready: false }]);
    expect(await census().check(censusAt(10))).toEqual({
      status: "held",
      checked: 3,
    });
    // Two more folds: one to look, one to settle past the jump.
    await foldAll();
    await foldAll();
    await db.execute(
      sql`SELECT * FROM public.fold_case_law_calendar_counts(2048)`,
    );
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: the census reads every compared range twice on an embedded Postgres.
test(
  "the census finds drift in a withheld source's counts",
  async () => {
    await resetCourts();
    await db.insert(caseLawDecisions).values([
      publishedIn(COURTS[0], "2020-06-15"),
      decisionValues(createSafeId<"caseLawDecision">(), {
        court: COURTS[0],
        source: "withheld",
        date: "2020-06-15",
        publication: "published",
      }),
    ]);
    await foldAll();
    await answerByCalendar();
    expect(await census().check(censusAt(10))).toMatchObject({
      status: "held",
    });
    await db.execute(sql`
      UPDATE public.case_law_calendar_counts SET total = total + 1
      WHERE court = ${COURTS[0]} AND source_id = ${withheldSourceId} AND granularity = 'day'
    `);
    expect(await census().check(censusAt(10))).toMatchObject({
      status: "violated",
      findings: [
        { target: `${COUNTRY}:${COURTS[0]}`, reason: "calendar-mismatch" },
      ],
    });
    await resetCourts();
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: a day of hourly census runs on an embedded Postgres.
test(
  "over a day of hourly runs the census reaches drift in an older month",
  async () => {
    await resetCourts();
    await db
      .insert(caseLawDecisions)
      .values([
        publishedIn(COURTS[0], "2018-03-10"),
        publishedIn(COURTS[0], "2019-03-10"),
        publishedIn(COURTS[0], "2020-06-15"),
      ]);
    await foldAll();
    await answerByCalendar();
    await db.execute(sql`
      UPDATE public.case_law_calendar_counts SET total = total + 1
      WHERE court = ${COURTS[0]} AND granularity = 'month' AND period = '2018-03-01'
    `);
    const verdicts = [];
    for (let hour = 0; hour < 24; hour += 1) {
      // db-await-in-loop: one census run per hour of the day.
      verdicts.push(await census().check(censusAt(hour)));
    }
    expect(verdicts.some(({ status }) => status === "violated")).toBe(true);
    await resetCourts();
  },
  DB_TEST_TIMEOUT_MS,
);

// timeout: a seed batch and its drain on an embedded Postgres.
test(
  "a seed batch folds what it emitted and what was queued ahead before it commits",
  async () => {
    await resetCourts();
    await db.execute(
      sql`ALTER TABLE public.case_law_decisions DISABLE TRIGGER case_law_calendar_decision_write`,
    );
    await db
      .insert(caseLawDecisions)
      .values(
        Array.from({ length: 200 }, (_, index) =>
          publishedIn(
            COURTS[index % COURTS.length] ?? panic("court"),
            `2020-${String(1 + (index % 12)).padStart(2, "0")}-${String(1 + (index % 28)).padStart(2, "0")}`,
          ),
        ),
      );
    await db.execute(
      sql`ALTER TABLE public.case_law_decisions ENABLE TRIGGER case_law_calendar_decision_write`,
    );
    // A queue ahead of the seed's own deltas, netting to nothing.
    await db.execute(sql`
      INSERT INTO public.case_law_calendar_deltas (country, court, granularity, period, source_id, delta)
      SELECT ${COUNTRY}, 'Calendar Neutral Court', 'day', '2020-01-01', ${openSourceId},
        CASE WHEN step % 2 = 0 THEN 1 ELSE -1 END
      FROM generate_series(1, 3000) step
    `);
    await db
      .update(caseLawCalendarSeedState)
      .set({ phase: "scan", sourceId: null, cursor: null })
      .where(eq(caseLawCalendarSeedState.slot, 0));
    await db.execute(
      sql`SELECT * FROM public.seed_case_law_calendar_counts(256)`,
    );
    expect(
      executedRows(
        await db.execute(
          sql`SELECT count(*)::integer AS pending FROM public.case_law_calendar_deltas`,
        ),
      ),
    ).toEqual([{ pending: 0 }]);
    for (let round = 0; round < 32; round += 1) {
      // db-await-in-loop: the seed's batches run one after another.
      const row = executedRows(
        await db.execute(
          sql`SELECT done FROM public.seed_case_law_calendar_counts(256)`,
        ),
      ).at(0);
      if (isRecord(row) && row["done"] === true) {
        break;
      }
    }
    await expectCalendarEqualsWalk();
  },
  DB_TEST_TIMEOUT_MS,
);

test("the calendar seed is governed on the decisions it locks", async () => {
  await db
    .update(caseLawCalendarSeedState)
    .set({ phase: "scan" })
    .where(eq(caseLawCalendarSeedState.slot, 0));
  const governed: string[] = [];
  const task: SchedulerTask = createCaseLawCalendarSeedTask({
    createRuntime: (options) => {
      governed.push(options.tableName);
      return panic("Governance recorded");
    },
  });
  await rejectionOf(
    Promise.resolve(
      task({
        db: asTestRaw(db),
        logger,
        runId: createSafeId<"schedulerJobRun">(),
        signal: new AbortController().signal,
        scheduleContinuation: () => {},
        dueAt: asTestRaw({ claimedAtDate: () => new Date(0) }),
        job: asTestRaw({}),
        payload: null,
      }),
    ),
  );
  expect(governed).toEqual(["case_law_decisions"]);
  await db
    .update(caseLawCalendarSeedState)
    .set({ phase: "complete", sourceId: null, cursor: null })
    .where(eq(caseLawCalendarSeedState.slot, 0));
});

test("the counts answer only once the population seed is complete", async () => {
  await db.execute(
    sql`UPDATE public.case_law_population_seed_state SET phase = 'complete' WHERE slot = 0`,
  );
  await answerByCalendar();
  const ready = async () =>
    executedRows(
      await db.execute(
        sql`SELECT public.case_law_calendar_ready(${COUNTRY}) AS ready`,
      ),
    );
  expect(await ready()).toEqual([{ ready: true }]);
  await db.execute(
    sql`UPDATE public.case_law_population_seed_state SET phase = 'scan' WHERE slot = 0`,
  );
  expect(await ready()).toEqual([{ ready: false }]);
});

// timeout: a handful of writes and every level read twice on an embedded Postgres.
test(
  "an unrelated update leaves the projection untouched, and a new id moves it",
  async () => {
    await resetCourts();
    const decision = publishedIn(COURTS[0], "2020-06-15");
    await db.insert(caseLawDecisions).values(decision);
    const lockedBy = async (id: SafeId<"caseLawDecision">) =>
      executedRows(
        await db.execute(sql`
          SELECT xmax::text AS locked_by FROM public.case_law_calendar_projections
          WHERE decision_id = ${id}
        `),
      );
    expect(await lockedBy(decision.id)).toEqual([{ locked_by: "0" }]);
    await db
      .update(caseLawDecisions)
      .set({ language: "sk" })
      .where(eq(caseLawDecisions.id, decision.id));
    expect(await lockedBy(decision.id)).toEqual([{ locked_by: "0" }]);

    const moved = createSafeId<"caseLawDecision">();
    await db
      .update(caseLawDecisions)
      .set({ id: moved })
      .where(eq(caseLawDecisions.id, decision.id));
    expect(
      executedRows(
        await db.execute(sql`
          SELECT decision_id::text AS id FROM public.case_law_calendar_projections
          WHERE decision_id IN (${decision.id}, ${moved})
        `),
      ),
    ).toEqual([{ id: moved }]);
    await foldAll();
    await expectCalendarEqualsWalk();
  },
  DB_TEST_TIMEOUT_MS,
);

type PlanNode = Record<string, unknown>;

/** A plan node and every node below it, each checked to be a record. */
const planNodes = (node: unknown): PlanNode[] => {
  if (!isRecord(node)) {
    return [];
  }
  const children = node["Plans"];
  return [
    node,
    ...(Array.isArray(children) ? children.flatMap(planNodes) : []),
  ];
};

const textOf = (value: unknown) => (typeof value === "string" ? value : "");

// timeout: every census statement explained on an embedded Postgres.
test(
  "the census reads a court's decisions by date range from the court-date index",
  async () => {
    await resetCourts();
    await db
      .insert(caseLawDecisions)
      .values([
        publishedIn(COURTS[0], "2019-03-10"),
        publishedIn(COURTS[0], "2020-06-15"),
      ]);
    await foldAll();
    await answerByCalendar();
    censusStatements.length = 0;
    await census().check(censusAt(10));
    // Only the court-date index stays, in a transaction that rolls back: the
    // question is whether it can bound each read, not which index a tiny
    // table happens to prefer.
    const rolledBack = new Error("Explained");
    let decisionScans: PlanNode[] = [];
    const explained = db.transaction(async (tx) => {
      const others = v.parse(
        v.array(v.object({ name: v.string() })),
        executedRows(
          await tx.execute(sql`
            SELECT index_class.relname AS name
            FROM pg_index entry
            JOIN pg_class index_class ON index_class.oid = entry.indexrelid
            WHERE entry.indrelid = 'public.case_law_decisions'::regclass
              AND index_class.relname <> 'case_law_decisions_country_court_date_published_idx'
              AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = entry.indexrelid)
          `),
        ),
      );
      for (const { name } of others) {
        // db-await-in-loop: each index dropped inside the rolled-back transaction.
        await tx.execute(sql.raw(`DROP INDEX public."${name}"`));
      }
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const scans: PlanNode[] = [];
      for (const statement of censusStatements.slice(1)) {
        // db-await-in-loop: each census statement explained in turn.
        const [row] = executedRows(
          await tx.execute(sql`EXPLAIN (FORMAT JSON) ${statement}`),
        );
        const plan = isRecord(row) ? row["QUERY PLAN"] : undefined;
        const first: unknown = Array.isArray(plan) ? plan.at(0) : undefined;
        const root = isRecord(first) ? first["Plan"] : undefined;
        scans.push(
          ...planNodes(root ?? panic("No plan")).filter(
            (node) =>
              node["Relation Name"] === "case_law_decisions" ||
              textOf(node["Index Name"]).startsWith("case_law_decisions_"),
          ),
        );
      }
      decisionScans = scans;
      throw rolledBack;
    });
    expect(await rejectionOf(explained)).toBe(rolledBack);
    const dateConditions = decisionScans.filter((node) =>
      textOf(node["Index Cond"]).includes("decision_date"),
    );
    expect(decisionScans.length).toBeGreaterThan(0);
    // Every walk of the census bounds its index read by the date range.
    expect(dateConditions.length).toBe(
      decisionScans.filter((node) => node["Index Cond"] !== undefined).length,
    );
    expect(dateConditions.length).toBeGreaterThan(0);
    await resetCourts();
  },
  DB_TEST_TIMEOUT_MS,
);
