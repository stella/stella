/**
 * The absorbed-counts repair projects again every row absorbed before
 * `20261215205312_case_law_absorbed_counts`, so a row that kept the earlier
 * projection's pending-text bucket leaves it. It owes nothing for a row
 * absorbed since, changes no stored decision value, resumes a stopped walk
 * from its cursor, and reads complete only once nothing is owed.
 */

import type { PGlite } from "@electric-sql/pglite";
import { Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";

import type { Verdict } from "@stll/db-load-gate/health";
import { createTestClock } from "@stll/test-kit";

import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import { BackfillHeldError } from "./backfill-runtime";
import { createCaseLawAbsorbedCountsRepair } from "./case-law-absorbed-counts-repair";
import type { OnlineMigrationConnection } from "./online-migration-connection";

const NORMAL = { kind: "normal", signals: [] } satisfies Verdict;
const STOP = { kind: "stop", signals: [] } satisfies Verdict;
const SOURCE = "00000000-0000-4000-8000-0000000000e1";
/** The decision the rows went into; it holds the text. */
const HOLDER = "00000000-0000-4000-8000-0000000000a0";
/** Rows absorbed before the migration into one decision, so walked by id. */
const ABSORBED = [
  "00000000-0000-4000-8000-0000000000a1",
  "00000000-0000-4000-8000-0000000000a2",
  "00000000-0000-4000-8000-0000000000a3",
] as const;
/** A listing-only row that awaits its own text: no record, still pending. */
const AWAITING = "00000000-0000-4000-8000-0000000000b1";
/** A row absorbed once the migration is applied, projected as it was absorbed. */
const ABSORBED_SINCE = "00000000-0000-4000-8000-0000000000c1";
const LISTING_ONLY = { _stellaPartialObservation: { isListingOnly: true } };
const PENDING_TEXT = '[{"kind":"pending-text","value":""}]';

/** Past any hold's back-off, so a later run is admitted. */
const LATER = 24 * 60 * 60 * 1000;
const testClock = createTestClock();

let client: PGlite;
// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(async () => {
  client = await createTestPglite();
  await client.query(
    "INSERT INTO case_law_sources (id, adapter_key, name) VALUES ($1, 'absorbed-counts-repair', 'Source')",
    [SOURCE],
  );
}, 60_000);
afterAll(async () => {
  await client.close();
});
beforeEach(async () => {
  await client.exec(
    "DELETE FROM case_law_decisions; TRUNCATE database_backfill_states",
  );
});

const connectionOf = (database: PGlite): OnlineMigrationConnection => ({
  query: async (query, params = []) =>
    (await database.query(query, [...params])).rows,
  execute: async (query, params = []) => {
    await database.query(query, [...params]);
  },
  release: () => undefined,
});

const repair = (
  readVerdict: () => Promise<Verdict> = async () => NORMAL,
  offsetMs = 0,
) =>
  createCaseLawAbsorbedCountsRepair({
    readVerdict,
    clock: () => testClock.now() + offsetMs,
    sleep: async () => {},
    log: () => undefined,
    batchSize: 2,
  });

const insertDecision = async (
  id: string,
  metadata: Record<string, unknown>,
  fulltext: string | null,
) => {
  await client.query(
    `INSERT INTO case_law_decisions
       (id, source_id, country, language, court, case_number, content_hash, metadata, fulltext, updated_at)
     VALUES ($1::text::uuid, $2, 'POL', 'pl', 'Court', $1::text, md5($1::text), $3::text::jsonb, $4,
       '2026-01-01T00:00:00Z')`,
    [id, SOURCE, JSON.stringify(metadata), fulltext],
  );
};

const absorbedInto = (id: string) => ({
  ...LISTING_ONLY,
  _stellaAbsorbedInto: {
    decisionId: HOLDER,
    kind: "reasons",
    sourceDocumentId: `syn-reasons-${id}`,
  },
});

/**
 * Projections as the release before the migration left them: still in the
 * pending-text bucket, as the earlier bucket function projected every
 * textless listing-only row. Written with the triggers off, as it was
 * stored, not as a later write projects it.
 */
const staleProjection = async (ids: readonly string[]) => {
  await client.query("SET session_replication_role = replica");
  try {
    await client.query(
      `UPDATE case_law_population_projections
          SET buckets = buckets || $2::text::jsonb
        WHERE decision_id = ANY ($1::uuid[])
          AND NOT buckets @> $2::text::jsonb`,
      [ids, PENDING_TEXT],
    );
  } finally {
    await client.query("SET session_replication_role = origin");
  }
};

/** The holder, the rows absorbed before the migration, and a row awaiting text. */
const storeBeforeTheMigration = async () => {
  await insertDecision(HOLDER, {}, "Tekst orzeczenia.");
  for (const id of ABSORBED) {
    await insertDecision(id, absorbedInto(id), null);
  }
  await insertDecision(AWAITING, LISTING_ONLY, null);
  await staleProjection([...ABSORBED]);
};

/** The ids whose projection holds the pending-text bucket. */
const pendingText = async () =>
  (
    await client.query(
      `SELECT decision_id::text AS id FROM case_law_population_projections
        WHERE buckets @> $1::text::jsonb ORDER BY decision_id`,
      [PENDING_TEXT],
    )
  ).rows.map((row) => asTestRaw<{ id: string }>(row).id);

/** Every stored decision, whole, so a repair that changed a value shows. */
const decisions = async () =>
  (
    await client.query(
      "SELECT to_jsonb(decision)::text AS row FROM case_law_decisions decision ORDER BY id",
    )
  ).rows;

test("a row absorbed before the migration is owed, and leaves the pending-text bucket with no stored change", async () => {
  await storeBeforeTheMigration();
  // The fixture reaches the fault: every absorbed row still awaits text.
  expect(await pendingText()).toEqual([...ABSORBED, AWAITING]);
  const before = await decisions();
  const connection = connectionOf(client);
  expect(await repair().readCompletion(connection)).toMatchObject({
    type: "incomplete",
  });

  expect(await repair().repair(connection)).toEqual({ type: "complete" });
  expect(await repair().readCompletion(connection)).toEqual({
    type: "complete",
  });
  // Only the row that awaits its own text stays pending, and no decision
  // value changed, its content stamp included.
  expect(await pendingText()).toEqual([AWAITING]);
  expect(await decisions()).toEqual(before);

  // Run again: nothing is owed, so nothing changes.
  expect(await repair().repair(connection)).toEqual({ type: "complete" });
  expect(await pendingText()).toEqual([AWAITING]);
  expect(await decisions()).toEqual(before);
});

test("a row absorbed once the migration is applied owes nothing", async () => {
  await insertDecision(HOLDER, {}, "Tekst orzeczenia.");
  await insertDecision(ABSORBED_SINCE, absorbedInto(ABSORBED_SINCE), null);
  await insertDecision(AWAITING, LISTING_ONLY, null);
  // The trigger projected it with the current bucket function.
  expect(await pendingText()).toEqual([AWAITING]);
  // A repair never started reads complete: nothing is owed.
  expect(await repair().readCompletion(connectionOf(client))).toEqual({
    type: "complete",
  });
});

test("a stopped walk reads pending and resumes from its cursor, not from the first row", async () => {
  await storeBeforeTheMigration();
  const connection = connectionOf(client);
  // The governor admits the first window and stops the walk before the next.
  let verdicts = 0;
  const stopAfterFirst = async () => {
    verdicts += 1;
    return verdicts === 1 ? NORMAL : STOP;
  };
  const held = await Result.tryPromise({
    try: async () => await repair(stopAfterFirst).repair(connection),
    catch: (cause: unknown) => cause,
  });
  expect(held.isErr() ? held.error : held.value).toBeInstanceOf(
    BackfillHeldError,
  );
  // The first window is written: the walk reads the absorbed rows alone, so
  // its two rows are the first two of them.
  expect(await pendingText()).toEqual([ABSORBED[2], AWAITING]);
  expect(await repair().readCompletion(connection)).toMatchObject({
    type: "pending",
  });

  // A row behind the cursor goes stale again: a walk that started over
  // would project it again, one that resumes never reads it.
  await staleProjection([ABSORBED[0]]);
  expect(await repair(async () => NORMAL, LATER).repair(connection)).toEqual({
    type: "complete",
  });
  expect(await pendingText()).toEqual([ABSORBED[0], AWAITING]);

  // That row is owed, so the repair does not read complete until a pass
  // writes it.
  expect((await repair().readCompletion(connection)).type).not.toBe("complete");
  expect(
    await repair(async () => NORMAL, 2 * LATER).repair(connection),
  ).toEqual({ type: "complete" });
  expect(await pendingText()).toEqual([AWAITING]);
  expect(await repair().readCompletion(connection)).toEqual({
    type: "complete",
  });
});
