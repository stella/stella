import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import type { TransactionOf } from "@/api/db/scoped";
import { executedRows } from "@/api/lib/db/executed-rows";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { withQueryPerfRollback } from "@/api/tests/query-perf/rollback";

type Tx = TransactionOf<GatedTestDb>;

const ownerFunctionSchema = v.object({
  name: v.string(),
  owner: v.string(),
  rolbypassrls: v.boolean(),
  rolsuper: v.boolean(),
  source: v.string(),
});

const guardedTableSchema = v.object({
  forced: v.boolean(),
  owner: v.string(),
  table: v.string(),
});

const policySchema = v.object({
  command: v.picklist(["*", "a", "d", "r", "w"]),
  expression: v.string(),
  policy: v.string(),
  reader: v.string(),
  table: v.string(),
});

const rowsOf = async <TSchema extends v.GenericSchema>(
  tx: Tx,
  schema: TSchema,
  query: ReturnType<typeof sql>,
) => v.parse(v.array(schema), executedRows(await tx.execute(query)));

/** `pg_policy.polcmd` of each statement a function can run on a table. */
const STATEMENTS = [
  { command: "r", keyword: "(?:from|join|using)" },
  { command: "w", keyword: "update" },
  { command: "a", keyword: "insert\\s+into" },
  { command: "d", keyword: "delete\\s+from" },
] as const;

const TABLE_NAME = '(?:only\\s+)?(?:"?public"?\\.)?"?(\\w+)"?';

const usesOf = (source: string) => {
  const body = source.replaceAll(/--[^\n]*|\/\*[\s\S]*?\*\//gu, "");
  const uses = STATEMENTS.flatMap(({ command, keyword }) =>
    [...body.matchAll(new RegExp(`\\b${keyword}\\s+${TABLE_NAME}`, "giu"))].map(
      (match) => ({ command, table: match[1] }),
    ),
  );
  const listed = [
    ...body.matchAll(/,\s*"?public"?\."?(\w+)"?(?!\s*\()/giu),
  ].map((match) => ({ command: "r" as const, table: match[1] }));
  return [...uses, ...listed];
};

/** The settings a policy asks for; one the function never names stays unset. */
const settingsOf = (expression: string) =>
  [...expression.matchAll(/current_setting\('([\w.]+)'/gu)].map(
    (match) => match[1] ?? panic("A setting has a name"),
  );

/**
 * Every statement of a SECURITY DEFINER function, triggers included, on a table
 * whose row security applies to the function's owner and admits it by no policy.
 */
const unreachableTables = async (tx: Tx) => {
  const functions = await rowsOf(
    tx,
    ownerFunctionSchema,
    sql`
      SELECT routine.proname AS name, owner.rolname AS owner,
        owner.rolsuper, owner.rolbypassrls,
        coalesce(pg_catalog.pg_get_function_sqlbody(routine.oid), routine.prosrc) AS source
      FROM pg_catalog.pg_proc AS routine
      JOIN pg_catalog.pg_roles AS owner ON owner.oid = routine.proowner
      WHERE routine.pronamespace = 'public'::pg_catalog.regnamespace
        AND routine.prosecdef
    `,
  );
  const tables = new Map(
    (
      await rowsOf(
        tx,
        guardedTableSchema,
        sql`
          SELECT relation.relname AS table, relation.relforcerowsecurity AS forced,
            pg_catalog.pg_get_userbyid(relation.relowner) AS owner
          FROM pg_catalog.pg_class AS relation
          WHERE relation.relnamespace = 'public'::pg_catalog.regnamespace
            AND relation.relrowsecurity
        `,
      )
    ).map((row) => [row.table, row]),
  );
  const policies = await rowsOf(
    tx,
    policySchema,
    sql`
      WITH reader AS (
        SELECT DISTINCT proowner AS oid FROM pg_catalog.pg_proc
        WHERE pronamespace = 'public'::pg_catalog.regnamespace AND prosecdef
      ), policy AS (
        SELECT polrelid, polname, polcmd, polroles,
          concat(pg_catalog.pg_get_expr(polqual, polrelid), ' ',
            pg_catalog.pg_get_expr(polwithcheck, polrelid)) AS expression
        FROM pg_catalog.pg_policy WHERE polpermissive
      )
      SELECT relation.relname AS table, policy.polname AS policy,
        policy.polcmd::text AS command, policy.expression,
        pg_catalog.pg_get_userbyid(reader.oid) AS reader
      FROM policy
      JOIN pg_catalog.pg_class AS relation ON relation.oid = policy.polrelid
        AND relation.relnamespace = 'public'::pg_catalog.regnamespace
      CROSS JOIN reader
      WHERE EXISTS (
          SELECT 1 FROM unnest(policy.polroles) AS granted(role)
          WHERE granted.role = 0
            OR pg_catalog.pg_has_role(reader.oid, granted.role, 'USAGE')
        )
        AND (policy.expression NOT LIKE '%relowner%' OR relation.relowner = reader.oid)
    `,
  );
  const policiesOf = Map.groupBy(
    policies,
    ({ reader, table }) => `${reader}:${table}`,
  );
  const gaps = functions.flatMap(({ name, owner, source }) =>
    usesOf(source).flatMap(({ command, table: named }) => {
      const table = named === undefined ? undefined : tables.get(named);
      if (table === undefined || (table.owner === owner && !table.forced)) {
        return [];
      }
      const admitted = (policiesOf.get(`${owner}:${table.table}`) ?? []).some(
        (policy) =>
          (policy.command === "*" || policy.command === command) &&
          settingsOf(policy.expression).every((setting) =>
            source.includes(setting),
          ),
      );
      return admitted ? [] : [`${name}: ${command} ${table.table}`];
    }),
  );
  return { functions, gaps: [...new Set(gaps)].toSorted() };
};

/**
 * A SECURITY DEFINER function runs as its owner. Where row security applies to
 * that owner, the owner needs a policy of its own, or the function reads and
 * writes nothing without saying so. A superuser never notices, which the
 * embedded test database runs as.
 */
describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "owner functions",
  () => {
    const inspect = async (run: (tx: Tx) => Promise<void>) => {
      const databaseUrl =
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      await withGatedTestClients(databaseUrl, async ({ openClient }) => {
        await withQueryPerfRollback(openClient({ max: 1 }).db, run);
      });
    };

    test("can reach every table they name", async () => {
      await inspect(async (tx) => {
        const { functions, gaps } = await unreachableTables(tx);
        expect(functions.length).toBeGreaterThan(0);
        expect(
          functions.filter(
            ({ rolbypassrls, rolsuper }) => rolbypassrls || rolsuper,
          ),
        ).toEqual([]);
        expect(gaps).toEqual([]);
      });
    });

    test("are reported once a table no longer admits their owner", async () => {
      await inspect(async (tx) => {
        await tx.execute(
          sql`DROP POLICY seller_profiles_owner_select ON seller_profiles`,
        );
        await tx.execute(
          sql`DROP POLICY invoice_advance_deductions_owner_select ON invoice_advance_deductions`,
        );
        expect((await unreachableTables(tx)).gaps).toEqual([
          "invoice_link_advance_deductions: r invoice_advance_deductions",
          "invoice_link_seller: r seller_profiles",
          "stella_invoice_advance_deduction_guard: r invoice_advance_deductions",
        ]);
      });
    });
  },
);
