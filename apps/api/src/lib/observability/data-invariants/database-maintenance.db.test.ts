import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { initialBatchState } from "@stll/db-load-gate/health";

import { databaseBackfillStates } from "@/api/db/schema";
import { databaseIndexBloatInvariant } from "@/api/lib/observability/data-invariants/database-index-bloat";
import { databaseMaintenanceOwedInvariant } from "@/api/lib/observability/data-invariants/database-maintenance-owed";
import type { DataInvariantReadDb } from "@/api/lib/observability/data-invariants/invariant";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
let readDb: DataInvariantReadDb;

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  readDb = async (read) =>
    await db.transaction(async (tx) => await read(testTransaction(tx)));
});

afterAll(async () => {
  await client.close();
});

const checkAt = async (
  invariant:
    | ReturnType<typeof databaseIndexBloatInvariant>
    | ReturnType<typeof databaseMaintenanceOwedInvariant>,
  now = "2026-12-20T12:00:00.000Z",
) =>
  await invariant.check({
    now: new Date(now),
    signal: new AbortController().signal,
  });

test("a drained partial index is reported until it is rebuilt; filled ones never are", async () => {
  await client.exec(`
    CREATE TABLE bloat_fixture (id integer PRIMARY KEY, pending boolean NOT NULL)
      WITH (autovacuum_enabled = false);
    CREATE INDEX bloat_fixture_pending_idx ON bloat_fixture (id) WHERE pending;
    INSERT INTO bloat_fixture SELECT n, true FROM generate_series(1, 20000) AS n;
  `);
  await client.exec("VACUUM ANALYZE bloat_fixture");
  const invariant = databaseIndexBloatInvariant({
    db: readDb,
    limits: { minBytes: 200_000, maxBytesPerEntry: 10_000 },
  });
  expect(await checkAt(invariant)).toEqual({ status: "held", checked: 2 });

  // The table keeps every row; only the partial index loses its entries.
  await client.exec("UPDATE bloat_fixture SET pending = false");
  await client.exec("VACUUM ANALYZE bloat_fixture");
  expect(await checkAt(invariant)).toEqual({
    status: "violated",
    checked: 2,
    findings: [
      {
        target: "public.bloat_fixture_pending_idx",
        reason: "index-mostly-empty",
        observed: expect.any(Number),
        expected: expect.stringContaining("--maintenance-unit=space-reclaim"),
      },
    ],
  });

  await client.exec("REINDEX INDEX bloat_fixture_pending_idx");
  expect(await checkAt(invariant)).toEqual({ status: "held", checked: 1 });
});

test("an unfinished maintenance unit is reported from its seventh day", async () => {
  const unit = "maintenance-owed-fixture";
  const invariant = databaseMaintenanceOwedInvariant({
    db: readDb,
    entries: [
      {
        // A stamp whose last six digits are no time of day.
        introducedBy: "20261213006000_fixture",
        values: [{ name: unit, isComplete: (receipt) => receipt === "done" }],
      },
    ],
  });
  const owed = {
    status: "violated",
    checked: 1,
    findings: [
      {
        target: unit,
        reason: "maintenance-unfinished",
        observed: 7,
        expected: expect.stringContaining(`--maintenance-unit=${unit}`),
      },
    ],
  } as const satisfies Awaited<ReturnType<typeof checkAt>>;

  expect(await checkAt(invariant, "2026-12-19T23:59:59.000Z")).toEqual({
    status: "held",
    checked: 1,
  });
  expect(await checkAt(invariant)).toEqual(owed);

  await db
    .insert(databaseBackfillStates)
    .values({ name: unit, cursor: "started", batch: initialBatchState() });
  expect(await checkAt(invariant)).toEqual(owed);

  await db
    .update(databaseBackfillStates)
    .set({ cursor: "done" })
    .where(eq(databaseBackfillStates.name, unit));
  expect(await checkAt(invariant)).toEqual({ status: "held", checked: 1 });
});
