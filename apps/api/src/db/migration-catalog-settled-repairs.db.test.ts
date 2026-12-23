/**
 * The exact-base rehearsal compares a database upgraded from a base with one
 * migrated clean, through this snapshot. What the two may differ in is only
 * the names an earlier release settled and this one no longer finalizes.
 */
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, test } from "bun:test";

import {
  compareCatalogs,
  snapshotCatalog,
} from "../../../../scripts/migration-catalog";
import { ONLINE_LIFECYCLE } from "./online-migration-entry";
import {
  ONLINE_MIGRATION_REPAIRS,
  SETTLED_REPAIRS_STATE,
} from "./online-migrations";
import { onlineStepLifecycle } from "./online-step-lifecycle";

const repairNames = (lifecycle: string) =>
  ONLINE_MIGRATION_REPAIRS.map(({ name }) => name).filter(
    (name) => onlineStepLifecycle("repair", name) === lifecycle,
  );
/** Sorted, as the migrator writes its record. */
const FINALIZED = repairNames(ONLINE_LIFECYCLE.finalized).toSorted();
/** Finalized by the base; reopened or removed since. */
const EARLIER = [
  ...repairNames(ONLINE_LIFECYCLE.pending),
  "a_repair_no_longer_registered",
];

const client = new PGlite();
beforeAll(async () => {
  await client.exec(`
    CREATE SCHEMA drizzle;
    CREATE TABLE drizzle.__drizzle_migrations (name text, hash text);
    CREATE TABLE public.database_backfill_states (
      name text PRIMARY KEY, cursor text, batch jsonb NOT NULL,
      updated_at timestamptz DEFAULT now() NOT NULL);`);
});
afterAll(async () => await client.close());

const snapshotOf = async (rows: Record<string, string | null>) => {
  await client.exec("TRUNCATE public.database_backfill_states");
  for (const [name, cursor] of Object.entries(rows)) {
    await client.query(
      "INSERT INTO public.database_backfill_states (name, cursor, batch) VALUES ($1, $2, '{}')",
      [name, cursor],
    );
  }
  return await snapshotCatalog({
    unsafe: async (query) =>
      (await client.query<Record<string, unknown>>(query)).rows,
  });
};
const settled = (names: readonly string[]) => ({
  "contact-vat-id": null,
  [SETTLED_REPAIRS_STATE]: JSON.stringify(names),
});
const differences = async (
  upgraded: Record<string, string | null>,
  clean: Record<string, string | null>,
) => compareCatalogs(await snapshotOf(upgraded), await snapshotOf(clean));

test("a repair an earlier release settled is no drift once it is reopened or removed", async () => {
  expect(FINALIZED.length).toBeGreaterThan(0);
  expect(
    await differences(
      settled([...EARLIER, ...FINALIZED].toSorted()),
      settled(FINALIZED),
    ),
  ).toEqual([]);
});

test("every other difference between the checkpoints is still drift", async () => {
  const clean = settled(FINALIZED);
  const drifted = [
    // A finalized repair the upgrade did not settle.
    settled(FINALIZED.slice(1)),
    settled([]),
    // The record is missing, or is not a list.
    { "contact-vat-id": null },
    { ...clean, [SETTLED_REPAIRS_STATE]: null },
    { ...clean, [SETTLED_REPAIRS_STATE]: "{}" },
    { ...clean, [SETTLED_REPAIRS_STATE]: "not json" },
    // It holds an entry that is no name, a name twice, or another order.
    ...[7, null, {}, [EARLIER.at(0)]].map((entry) => ({
      ...clean,
      [SETTLED_REPAIRS_STATE]: JSON.stringify([...FINALIZED, entry]),
    })),
    settled([...FINALIZED, ...FINALIZED.slice(0, 1)]),
    settled(FINALIZED.toReversed()),
    // Another backfill stands elsewhere, did not run, or ran only here.
    { ...clean, "contact-vat-id": "17" },
    { [SETTLED_REPAIRS_STATE]: JSON.stringify(FINALIZED) },
    { ...clean, "another-backfill": null },
    // Names from the record are only names in the record.
    { ...clean, "contact-vat-id": JSON.stringify(EARLIER) },
  ];
  for (const upgraded of drifted) {
    expect(await differences(upgraded, clean)).toEqual([
      expect.stringContaining("data.public.database_backfill_states"),
    ]);
  }
});
