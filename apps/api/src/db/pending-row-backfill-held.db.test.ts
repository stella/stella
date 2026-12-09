/**
 * A pending-row backfill's completion follows its own walk: a pass that
 * stopped on the way reads pending until a pass walks to its end, also when
 * the stop came after the last owed row was written (the pass held on the
 * scan proving nothing is left). The migrate run resumes such a repair and
 * never takes a hold for a finished one.
 */

import type { PGlite } from "@electric-sql/pglite";
import { Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import type { Verdict } from "@stll/db-load-gate/health";
import { createTestClock } from "@stll/test-kit";

import { createTestPglite } from "@/api/tests/pglite-test-db";

import { BackfillHeldError } from "./backfill-runtime";
import { createCaseLawUohsInstanceBackfill } from "./case-law-uohs-instance-backfill";
import type { OnlineMigrationConnection } from "./online-migration-connection";

const NORMAL = { kind: "normal", signals: [] } satisfies Verdict;
const STOP = { kind: "stop", signals: [] } satisfies Verdict;
const FIRST = "https://uohs.gov.cz/cs/ciselniky/instance/1.html";

let client: PGlite;
// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(async () => {
  client = await createTestPglite();
}, 60_000);
afterAll(async () => {
  await client.close();
});

const connectionOf = (database: PGlite): OnlineMigrationConnection => ({
  query: async (query, params = []) =>
    (await database.query(query, [...params])).rows,
  execute: async (query, params = []) => {
    await database.query(query, [...params]);
  },
  release: () => undefined,
});

/** Past any hold's back-off, so a later run is admitted. */
const LATER = 24 * 60 * 60 * 1000;
const testClock = createTestClock();

const backfill = (verdict: Verdict, offsetMs = 0) =>
  createCaseLawUohsInstanceBackfill({
    readVerdict: async () => verdict,
    clock: () => testClock.now() + offsetMs,
    sleep: async () => {},
    log: () => undefined,
    batchSize: 2,
  });

const reset = async (owed: number) => {
  await client.exec(
    `TRUNCATE database_backfill_states;
     DELETE FROM case_law_decisions;
     DELETE FROM case_law_sources;`,
  );
  await client.query(
    `INSERT INTO case_law_sources (id, adapter_key, name)
     VALUES (gen_random_uuid(), $1, 'ÚOHS')`,
    [ADAPTER_KEYS.CZ_UOHS],
  );
  for (let index = 0; index < owed; index += 1) {
    await client.query(
      `INSERT INTO case_law_decisions
         (id, source_id, country, language, court, case_number, content_hash, metadata)
       SELECT gen_random_uuid(), source.id, 'CZE', 'cs', 'ÚOHS', $1::text, md5($1::text), $2::text::jsonb
         FROM case_law_sources AS source WHERE source.adapter_key = $3`,
      [
        `owed ${index}`,
        JSON.stringify({
          instance: [FIRST],
          _stellaPartialObservation: { isListingOnly: true },
        }),
        ADAPTER_KEYS.CZ_UOHS,
      ],
    );
  }
};

const heldRepair = async (verdict: Verdict) => {
  const connection = connectionOf(client);
  const attempt = await Result.tryPromise({
    try: async () => await backfill(verdict).repair(connection),
    catch: (cause: unknown) => cause,
  });
  return attempt.isErr() ? attempt.error : attempt.value;
};

test.each([0, 3])(
  "a held pass reads pending, with %i rows owed",
  async (owed) => {
    await reset(owed);
    const connection = connectionOf(client);
    expect(await heldRepair(STOP)).toBeInstanceOf(BackfillHeldError);
    // Nothing owed is no proof the pass ended: it may have held on the scan
    // after its last write.
    expect(await backfill(NORMAL).readCompletion(connection)).toMatchObject({
      type: "pending",
    });

    // The next run walks to the end, and only then the repair is complete.
    expect(await backfill(NORMAL, LATER).repair(connection)).toEqual({
      type: "complete",
    });
    expect(await backfill(NORMAL).readCompletion(connection)).toEqual({
      type: "complete",
    });
  },
);

test.each([0, 1])(
  "a watermarked repair never seen complete owes every row unread, with %i rows owed",
  async (owed) => {
    await reset(owed);
    const connection = connectionOf(client);
    // Only a pass proves it complete, so its table is not probed.
    expect(await backfill(NORMAL).readCompletion(connection)).toMatchObject({
      type: "incomplete",
      rowsUnread: true,
    });
  },
);
