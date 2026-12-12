import type { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { createTestPglite } from "@/api/tests/pglite-test-db";

import { admitCaseLawPopulationMaintenance } from "./population-maintenance-admission";

let client: PGlite;

beforeAll(async () => {
  client = await createTestPglite();
});

afterAll(async () => {
  await client.close();
});

test("ingestion admission measures the larger queue span and stops above high water", async () => {
  await client.transaction(async (tx) => {
    await tx.exec(`
      INSERT INTO public.case_law_population_deltas (id, kind, country, source_id, value, delta)
      OVERRIDING SYSTEM VALUE SELECT id, 'country', 'USA', gen_random_uuid(), 'USA', 1
      FROM (VALUES (10), (13)) ids(id);
      INSERT INTO public.case_law_calendar_deltas (id, country, court, granularity, period, source_id, delta)
      OVERRIDING SYSTEM VALUE SELECT id, 'USA', 'court', 'year', DATE '2020-01-01', gen_random_uuid(), 1
      FROM (VALUES (20), (26)) ids(id);
    `);
    const read = async () => {
      await tx.exec("SET LOCAL ROLE stella_ingestion");
      const verdict = await admitCaseLawPopulationMaintenance({
        warn: mock(() => undefined),
        query: async (statement, parameters) =>
          (await tx.query(statement, parameters?.slice())).rows,
        tableName: "case_law_decisions",
        clock: () => 0,
        verdict: { kind: "normal", signals: [] },
      });
      await tx.exec("RESET ROLE");
      return verdict.signals.at(0);
    };
    expect(await read()).toMatchObject({
      indicator: "population_backlog",
      kind: "normal",
      value: 7,
    });
    await tx.exec(`
      INSERT INTO public.case_law_population_deltas (id, kind, country, source_id, value, delta)
      OVERRIDING SYSTEM VALUE VALUES (10000, 'country', 'USA', gen_random_uuid(), 'USA', 1)
    `);
    expect(await read()).toMatchObject({
      indicator: "population_backlog",
      kind: "stop",
      value: 8193,
    });
  });
});

test.each([null, -1, 0, 1_000_001])("backlog refuses cap %s", async (cap) => {
  const error = await rejectionOf(
    client.transaction(async (tx) => {
      await tx.exec("SET LOCAL ROLE stella_ingestion");
      await tx.query(
        "SELECT public.case_law_population_maintenance_backlog($1::integer)",
        [cap],
      );
    }),
  );
  expect(error).toMatchObject({
    code: "P0001",
    message: "Backlog cap must be between 1 and 1000000",
  });
});
