/**
 * The listing-only backfill loses nothing: it sets only `listing_only` and,
 * through its trigger, `published`, to the values the triggers derive for
 * every later write, only on decisions stored before either column (or
 * between the two migrations: `listing_only` set, `published` NULL), leaves
 * every other column exactly as stored (including `updated_at`), retires its
 * job once at its fixed point, and changes nothing after.
 */

import { panic } from "better-result";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { Verdict } from "@stll/db-load-gate/health";
import { createTestState } from "@stll/test-state";

import {
  createScriptBackfillRuntime,
  onSuppliedSlot,
} from "@/api/db/backfill-runtime";
import { schedulerJobs } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { logger } from "@/api/lib/observability/logger";
import { DueSlot } from "@/api/lib/scheduler/due-slot";
import type { SchedulerDb } from "@/api/lib/scheduler/types";
import { heldSchedulerLease } from "@/api/tests/helpers/scheduler-lease";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import {
  BACKFILL_CASE_LAW_LISTING_ONLY_TASK,
  createCaseLawListingOnlyBackfill,
} from "./case-law-listing-only-backfill";
import {
  CASE_LAW_LISTING_ONLY_BACKFILL_JOB_ID,
  readCaseLawListingOnlyBackfillCompletion,
} from "./case-law-listing-only-backfill-job";

const state = createTestState({ file: import.meta.path, config: {} });

const JOB_ID = CASE_LAW_LISTING_ONLY_BACKFILL_JOB_ID;
const NORMAL = { kind: "normal", signals: [] } satisfies Verdict;
const SOURCE = "00000000-0000-4000-8000-0000000000d1";
let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: SchedulerDb;

state.beforeAll(async () => {
  client = await createTestPglite();
  db = asTestRaw<SchedulerDb>(drizzle({ client }));
  await client.query(
    "INSERT INTO case_law_sources (id, adapter_key, name) VALUES ($1, 'listing-only-backfill', 'Source')",
    [SOURCE],
  );
});
afterAll(async () => await client.close());
beforeEach(async () => {
  await client.exec(
    "DELETE FROM case_law_decisions; DELETE FROM database_backfill_states; DELETE FROM system_audit_runs; DELETE FROM scheduler_jobs",
  );
  await db.insert(schedulerJobs).values({
    id: JOB_ID,
    task: BACKFILL_CASE_LAW_LISTING_ONLY_TASK,
    description: "Listing-only backfill fixture",
    ...heldSchedulerLease("test-lease"),
    nextRunAt: new Date("2026-12-10T12:00:00Z"),
    schedule: { type: "interval", everyMs: 300_000 },
  });
});

type Fixture = {
  name: string;
  metadata: string;
  redacted?: true;
  listingOnly: boolean;
  published: boolean;
};

/** Stored shapes and the values the columns must end with. */
const FIXTURES: readonly Fixture[] = [
  {
    name: "listing only",
    metadata: '{"_stellaPartialObservation":{"isListingOnly":true}}',
    listingOnly: true,
    published: false,
  },
  {
    name: "listing only as text",
    metadata: '{"_stellaPartialObservation":{"isListingOnly":"true"}}',
    listingOnly: true,
    published: false,
  },
  {
    name: "marked false",
    metadata: '{"_stellaPartialObservation":{"isListingOnly":false}}',
    listingOnly: false,
    published: true,
  },
  {
    name: "marked null",
    metadata: '{"_stellaPartialObservation":{"isListingOnly":null}}',
    listingOnly: false,
    published: true,
  },
  {
    name: "marker not an object",
    metadata: '{"_stellaPartialObservation":"listing"}',
    listingOnly: false,
    published: true,
  },
  {
    name: "no marker",
    metadata: '{"court":"x"}',
    listingOnly: false,
    published: true,
  },
  { name: "empty", metadata: "{}", listingOnly: false, published: true },
  {
    name: "redacted",
    metadata: "{}",
    redacted: true,
    listingOnly: false,
    published: false,
  },
];

/** Stored between the two migrations: `listing_only` held, `published` not. */
const BETWEEN = "between";

const insertDecision = async ({
  name,
  metadata,
  redacted,
}: {
  name: string;
  metadata: string;
  redacted?: true;
}) => {
  await client.query(
    `INSERT INTO case_law_decisions
       (id, source_id, country, language, court, case_number, content_hash, metadata, redacted_at, updated_at)
     VALUES (gen_random_uuid(), $1, 'CZE', 'cs', 'Court', $2::text,
       -- A redacted decision holds no payload.
       CASE WHEN $3::boolean THEN NULL ELSE md5($2::text) END, $4::text::jsonb,
       CASE WHEN $3::boolean THEN '2026-01-02T00:00:00Z'::timestamptz END,
       '2026-01-01T00:00:00Z')`,
    [SOURCE, name, redacted === true, metadata],
  );
};

/**
 * Decisions as releases before the columns stored them: none of the fixtures
 * holds either value, and one more holds `listing_only` but not `published`.
 */
const storeBeforeTheColumns = async () => {
  for (const fixture of FIXTURES) {
    await insertDecision(fixture);
  }
  await insertDecision({
    name: BETWEEN,
    metadata: '{"_stellaPartialObservation":{"isListingOnly":true}}',
  });
  // Every other trigger has run, as on a stored row; only the columns are
  // left as the migrations found them. No trigger fires on these writes.
  await client.exec(`
    SET session_replication_role = replica;
    UPDATE case_law_decisions SET published = NULL;
    UPDATE case_law_decisions SET listing_only = NULL WHERE case_number <> '${BETWEEN}';
    SET session_replication_role = origin;
  `);
};

type DecisionSnapshot = {
  name: string;
  listingOnly: boolean | null;
  derived: boolean;
  published: boolean | null;
  publishedDerived: boolean;
  rest: string;
};

/** Every fixture decision: the columns, their derivations, every other column. */
const snapshot = async () =>
  (
    await client.query(
      `SELECT case_number AS name,
         listing_only AS "listingOnly",
         case_law_listing_only(metadata) AS derived,
         published,
         case_law_published(redacted_at, case_law_listing_only(metadata), retired_at)
           AS "publishedDerived",
         (to_jsonb(decision) - 'listing_only' - 'published')::text AS rest
       FROM case_law_decisions decision
       ORDER BY case_number`,
    )
  ).rows.map((row) => asTestRaw<DecisionSnapshot>(row));

const completion = async () =>
  await readCaseLawListingOnlyBackfillCompletion({
    query: async (query, params = []) =>
      (await client.query(query, [...params])).rows,
  });

const job = async () =>
  (
    await db.select().from(schedulerJobs).where(eq(schedulerJobs.id, JOB_ID))
  ).at(0) ?? panic("Missing fixture job");

const fixture = (
  options: Partial<Parameters<typeof createCaseLawListingOnlyBackfill>[0]> = {},
) => {
  const events: string[] = [];
  const continuations: Date[] = [];
  const task = createCaseLawListingOnlyBackfill({
    pageRows: 2,
    readVerdict: async () => NORMAL,
    observeStatus: () => {},
    clock: () => Date.parse("2026-12-10T12:00:00Z"),
    // PGlite has one session and cannot exercise PostgreSQL advisory locks.
    createRuntime: (runtimeOptions) =>
      createScriptBackfillRuntime(
        onSuppliedSlot(runtimeOptions, {
          tryAcquire: async () => true,
          release: () => {},
        }),
      ),
    ...options,
  });
  return {
    events,
    continuations,
    run: async () => {
      const stored = await job();
      const result = await task({
        db,
        job: stored,
        payload: stored.payload,
        dueAt: DueSlot.of(stored),
        runId: createSafeId<"schedulerJobRun">(),
        signal: new AbortController().signal,
        logger: {
          ...logger,
          info: (event) => {
            events.push(event);
          },
        },
        scheduleContinuation: (at) => {
          continuations.push(at);
        },
      });
      expect(result?.isErr()).not.toBe(true);
    },
  };
};

/** Runs until the job retires, as the scheduler's continuations would. */
const runToRetirement = async () => {
  const backfill = fixture();
  for (let run = 0; run < 20; run += 1) {
    if ((await job()).payload?.["completed"] === true) {
      return backfill;
    }
    await backfill.run();
  }
  return panic("The backfill did not retire");
};

test("stored decisions get the derived value, and nothing else changes", async () => {
  await storeBeforeTheColumns();
  const before = await snapshot();
  // The fixture reaches the fault: every stored decision lacks a value.
  expect(before).toHaveLength(FIXTURES.length + 1);
  expect(before.every(({ published }) => published === null)).toBeTrue();
  expect(
    before.filter(({ listingOnly }) => listingOnly !== null),
  ).toMatchObject([{ name: BETWEEN, listingOnly: true }]);
  expect(await completion()).toEqual({ type: "pending", cursor: null });

  const backfill = await runToRetirement();
  // One window of two rows per run, then the run that finds none left.
  expect(backfill.continuations).toHaveLength(
    Math.ceil((FIXTURES.length + 1) / 2),
  );
  expect(await completion()).toEqual({ type: "complete" });
  expect(await job()).toMatchObject({
    enabled: false,
    payload: { completed: true },
  });

  const after = await snapshot();
  expect(after).toEqual(
    before.map((row) => ({
      ...row,
      listingOnly: row.derived,
      published: row.publishedDerived,
    })),
  );
  expect(
    Object.fromEntries(
      after.map(({ name, listingOnly, published }) => [
        name,
        { listingOnly, published },
      ]),
    ),
  ).toEqual(
    Object.fromEntries([
      ...FIXTURES.map(({ name, listingOnly, published }) => [
        name,
        { listingOnly, published },
      ]),
      [BETWEEN, { listingOnly: true, published: false }],
    ]),
  );

  // A retired job reads nothing and writes nothing.
  const later = fixture({
    createRuntime: () =>
      panic("Completed backfill must not construct a runtime"),
  });
  await later.run();
  expect(await snapshot()).toEqual(after);
  expect(later.events).toEqual([]);
});

test("a decision written after a completed pass is derived by its trigger", async () => {
  await storeBeforeTheColumns();
  await runToRetirement();
  await insertDecision({
    name: "late",
    metadata: '{"_stellaPartialObservation":{"isListingOnly":true}}',
  });
  expect(await completion()).toEqual({ type: "complete" });
  const late = (await snapshot()).find(({ name }) => name === "late");
  expect(late?.listingOnly).toBeTrue();
  expect(late?.published).toBeFalse();
});

test("a held governor writes nothing and keeps the job pending", async () => {
  await storeBeforeTheColumns();
  const before = await snapshot();
  const held = fixture({
    readVerdict: async () => ({ kind: "stop", signals: [] }),
  });
  await held.run();
  expect(held.events).toEqual([
    "scheduler.case_law_listing_only_backfill_held",
  ]);
  expect(held.continuations).toEqual([]);
  expect(await snapshot()).toEqual(before);
  expect(await completion()).toEqual({ type: "pending", cursor: null });
  expect(await job()).toMatchObject({ enabled: true, payload: null });
});

test("a job disabled without reaching its fixed point is not complete", async () => {
  await storeBeforeTheColumns();
  await db
    .update(schedulerJobs)
    .set({ enabled: false })
    .where(eq(schedulerJobs.id, JOB_ID));
  expect(await completion()).toEqual({ type: "pending", cursor: null });
  await client.exec("DELETE FROM scheduler_jobs");
  expect(await completion()).toEqual({ type: "pending", cursor: null });
});
