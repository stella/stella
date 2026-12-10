import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import type { Transaction } from "@/api/db/root";
import { corpusChangeLog } from "@/api/db/schema";
import { corpusChangeLogSizeInvariant } from "@/api/lib/observability/data-invariants/corpus-change-log";
import type { DataInvariantReadDb } from "@/api/lib/observability/data-invariants/invariant";
import {
  resetMetricLineSinkForTesting,
  setMetricLineSinkForTesting,
} from "@/api/lib/observability/request-metrics";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let readDb: DataInvariantReadDb;

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  readDb = async (read) =>
    await db.transaction(async (tx) => await read(asTestRaw<Transaction>(tx)));
});

afterEach(() => {
  resetMetricLineSinkForTesting();
});

afterAll(async () => {
  await client.close();
});

const check = async () => {
  const lines: unknown[] = [];
  setMetricLineSinkForTesting((line) => {
    lines.push(JSON.parse(line));
  });
  const verdict = await corpusChangeLogSizeInvariant({ db: readDb }).check({
    now: new Date("2026-12-09T12:00:00.000Z"),
    signal: new AbortController().signal,
  });
  return { verdict, lines };
};

test("an empty change log holds and reports no appended rows", async () => {
  const { verdict, lines } = await check();
  expect(verdict).toEqual({ status: "held", checked: 1 });
  expect(lines).toEqual([
    {
      event: "corpus_change_log.size",
      CorpusChangeLogBytes: expect.any(Number),
      CorpusChangeLogEstimatedRows: 0,
      CorpusChangeLogAppendedRows: 0,
    },
  ]);
});

test("appended rows count every row the log ever drew, pruned or not", async () => {
  for (let index = 0; index < 3; index += 1) {
    await db.execute(sql`
      INSERT INTO ${corpusChangeLog} (decision_id, family, epoch, op)
      VALUES ('0198e331-e578-7000-8000-000000000c02'::uuid, 'case_law', 1, 'upsert')
    `);
  }
  await db.execute(sql`DELETE FROM ${corpusChangeLog}`);
  const { verdict, lines } = await check();
  expect(verdict).toEqual({ status: "held", checked: 1 });
  expect(lines).toMatchObject([{ CorpusChangeLogAppendedRows: 3 }]);
});
