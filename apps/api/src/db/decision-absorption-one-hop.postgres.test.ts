import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import type { Transaction } from "@/api/db/types";
import {
  ABSORBED_ROWS_MAX_CONSTRAINT,
  DECISION_ABSORBED_ROWS_MAX,
} from "@/api/lib/case-law/decision-absorption";
import {
  getPgErrorCode,
  isPgConstraintError,
  PG_ERROR,
} from "@/api/lib/pg-error";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { withInterleaving } from "@/api/tests/helpers/transaction-interleaving";

const databaseUrl = process.env["DATABASE_URL"];
const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

const FUNCTION = "case_law_decision_absorption_one_hop";
const A = "0198e331-e578-7000-8000-00000000000a";
const B = "0198e331-e578-7000-8000-00000000000b";
const C = "0198e331-e578-7000-8000-00000000000c";

type Absorption = { from: string; into: string };
type AbsorbedRow = { id: string; into: string | null };

/** Rows whose record names a row that went into another decision itself. */
const chained = (rows: readonly AbsorbedRow[]) => {
  const into = new Map(rows.map((row) => [row.id, row.into]));
  return rows.filter(
    (row) => row.into !== null && (into.get(row.into) ?? null) !== null,
  );
};

describe.skipIf(!enabled)("one hop under concurrent absorptions", () => {
  /**
   * Every order of two sessions that each absorb one row, on a table of the
   * two columns the rule reads, under the installed function and triggers.
   * `inC` further rows went into C before.
   */
  const interleave = async (a: Absorption, b: Absorption, inC = 0) => {
    if (databaseUrl === undefined) {
      panic("DATABASE_URL required");
    }
    return await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const client = openClient().sql;
      const schema = `one_hop_${Bun.randomUUIDv7().replaceAll("-", "")}`;
      const table = `${schema}.case_law_decisions`;
      const installed = await client.unsafe<{ definition: string }[]>(
        `SELECT pg_get_functiondef('public.${FUNCTION}()'::regprocedure) AS definition
         UNION ALL
         SELECT pg_get_triggerdef(oid) FROM pg_trigger
          WHERE tgrelid = 'public.case_law_decisions'::regclass
            AND tgfoid = 'public.${FUNCTION}()'::regprocedure`,
      );
      // The function, its insert trigger and its update trigger.
      expect(installed).toHaveLength(3);
      await client.unsafe(`CREATE SCHEMA ${schema}`);
      try {
        await client.unsafe(
          `CREATE TABLE ${table} (id uuid PRIMARY KEY, metadata jsonb)`,
        );
        for (const { definition } of installed) {
          await client.unsafe(
            definition
              .replaceAll("public.case_law_", () => `${schema}.case_law_`)
              .replaceAll(
                `EXECUTE FUNCTION ${FUNCTION}`,
                () => `EXECUTE FUNCTION ${schema}.${FUNCTION}`,
              ),
          );
        }
        const absorb =
          ({ from, into }: Absorption) =>
          async (tx: Transaction) =>
            await tx.execute(sql`
              UPDATE ${sql.raw(table)}
                 SET metadata = jsonb_build_object(
                       '_stellaAbsorbedInto',
                       jsonb_build_object('decisionId', ${into}::text)
                     )
               WHERE id = ${from}::uuid`);
        return await withInterleaving({
          databaseUrl,
          a: { steps: [{ name: "absorb", run: absorb(a) }] },
          b: { steps: [{ name: "absorb", run: absorb(b) }] },
          reset: async () => {
            await client.unsafe(`TRUNCATE ${table}`);
            await client.unsafe(
              `INSERT INTO ${table} (id) VALUES ('${A}'), ('${B}'), ('${C}')`,
            );
            await client.unsafe(
              `INSERT INTO ${table} (id, metadata)
               SELECT gen_random_uuid(),
                      jsonb_build_object('_stellaAbsorbedInto', jsonb_build_object('decisionId', '${C}'))
                 FROM generate_series(1, ${inC})`,
            );
          },
          readState: async () =>
            await client.unsafe<AbsorbedRow[]>(
              `SELECT id::text AS id, metadata -> '_stellaAbsorbedInto' ->> 'decisionId' AS into
                 FROM ${table}`,
            ),
          invariant: ({ outcomes, state }) => {
            expect(chained(state)).toEqual([]);
            // One absorption stands; the other is refused, never lost.
            const committed = [outcomes.a, outcomes.b].filter(
              ({ status }) => status === "committed",
            );
            expect(committed).toHaveLength(1);
            expect(state.filter(({ into }) => into !== null)).toHaveLength(
              inC + 1,
            );
          },
        });
      } finally {
        await client.unsafe(`DROP SCHEMA ${schema} CASCADE`);
      }
    });
  };

  test("B into C against A into B: the second is refused by the rule", async () => {
    const results = await interleave(
      { from: B, into: C },
      { from: A, into: B },
    );
    expect(results).toHaveLength(6);
    // Where both run before either commits, the second waits for the first.
    expect(results.filter(({ blocked }) => blocked.length > 0)).toHaveLength(4);
    for (const { outcomes } of results) {
      const refused = [outcomes.a, outcomes.b].find(
        (outcome) => outcome.status !== "committed",
      );
      expect(refused).toMatchObject({ status: "app-error" });
      expect(
        refused !== undefined && "error" in refused
          ? getPgErrorCode(refused.error)
          : null,
      ).toBe(PG_ERROR.CHECK_VIOLATION);
    }
  });

  test("A into C against B into C with one place left: one takes it", async () => {
    const results = await interleave(
      { from: A, into: C },
      { from: B, into: C },
      DECISION_ABSORBED_ROWS_MAX - 1,
    );
    expect(results).toHaveLength(6);
    // Where both run before either commits, the second waits for the first.
    expect(results.filter(({ blocked }) => blocked.length > 0)).toHaveLength(4);
    for (const { outcomes } of results) {
      const refused = [outcomes.a, outcomes.b].find(
        (outcome) => outcome.status !== "committed",
      );
      expect(
        refused !== undefined &&
          "error" in refused &&
          isPgConstraintError(
            refused.error,
            PG_ERROR.CHECK_VIOLATION,
            ABSORBED_ROWS_MAX_CONSTRAINT,
          ),
      ).toBe(true);
    }
  });

  test("A into B against B into A: one stands", async () => {
    expect(
      await interleave({ from: A, into: B }, { from: B, into: A }),
    ).toHaveLength(6);
  });
});
