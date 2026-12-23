import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";

import type { TransactionOf } from "@/api/db/scoped";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import {
  readOwnerFunctionReach,
  tableUsesOf,
} from "@/api/tests/helpers/owner-function-reach";
import { withQueryPerfRollback } from "@/api/tests/query-perf/rollback";

type Tx = TransactionOf<GatedTestDb>;

const PROBE_TIMEOUT_MS = 120_000;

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

    // timeout: hundreds of statements run one after another
    test(
      "reach every table they name",
      async () => {
        await inspect(async (tx) => {
          const reach = await readOwnerFunctionReach(tx);
          expect(reach.unrestricted).toEqual([]);
          expect(reach.unread).toEqual([]);
          expect(reach.gaps).toEqual([]);
          expect(reach.reached).toEqual(
            expect.arrayContaining([
              "detach_agent_skill_draft_file: delete agent_skill_draft_files",
              "detach_agent_skill_draft_file: update agent_skill_draft_files",
              "invoice_link_seller: read seller_profiles",
            ]),
          );
        });
      },
      PROBE_TIMEOUT_MS,
    );

    // timeout: hundreds of statements run one after another
    test(
      "are reported once a table no longer admits their owner",
      async () => {
        await inspect(async (tx) => {
          await tx.execute(
            sql`DROP POLICY seller_profiles_owner_select ON seller_profiles`,
          );
          await tx.execute(
            sql`DROP POLICY invoice_advance_deductions_owner_select ON invoice_advance_deductions`,
          );
          // An update or delete finds its rows by reading them.
          await tx.execute(
            sql`CREATE POLICY unread_draft_files ON agent_skill_draft_files AS RESTRICTIVE FOR SELECT USING (false)`,
          );
          const { gaps } = await readOwnerFunctionReach(tx);
          expect(gaps).toEqual(
            expect.arrayContaining([
              "detach_agent_skill_draft_file: delete agent_skill_draft_files: no row",
              "detach_agent_skill_draft_file: update agent_skill_draft_files: no row",
              "invoice_link_advance_deductions: read invoice_advance_deductions: no row",
              "invoice_link_seller: read seller_profiles: no row",
              "stella_invoice_advance_deduction_guard: read invoice_advance_deductions: no row",
            ]),
          );
        });
      },
      PROBE_TIMEOUT_MS,
    );
  },
);

describe("the tables an owner function names", () => {
  const TABLES = new Set(["ledgers", "entries", "Mixed"]);

  test.each([
    { source: "SELECT 1 FROM public.entries", uses: ["read entries"] },
    { source: "SELECT 1 FROM PUBLIC.ENTRIES", uses: ["read entries"] },
    { source: 'SELECT 1 FROM public."Mixed"', uses: ["read Mixed"] },
    {
      source: "SELECT 1 FROM ledgers l, entries e",
      uses: ["read ledgers", "read entries"],
    },
    {
      source: "SELECT 1 FROM ledgers JOIN entries e ON true FOR UPDATE OF e",
      uses: ["read ledgers", "read entries", "lock entries"],
    },
    {
      source: "SELECT 1 FROM ledgers FOR NO KEY UPDATE; SELECT 1 FROM entries",
      uses: ["read ledgers", "lock ledgers", "read entries"],
    },
    {
      source:
        "INSERT INTO entries VALUES (1) ON CONFLICT (id) DO UPDATE SET id = 2",
      uses: ["insert entries", "read entries", "update entries"],
    },
    { source: "INSERT INTO entries VALUES (1)", uses: ["insert entries"] },
    {
      source: "DELETE FROM ONLY entries USING ledgers",
      uses: ["read entries", "read ledgers", "delete entries"],
    },
    {
      source: "EXECUTE 'UPDATE public.entries SET id = 1'",
      uses: ["update entries"],
    },
    { source: "-- FROM entries\n/* ledgers */ SELECT 1", uses: [] },
    {
      source:
        "DROP POLICY IF EXISTS shown ON entries; CREATE POLICY shown ON entries USING (EXISTS (SELECT 1 FROM ledgers))",
      uses: [],
    },
    {
      source: "DROP POLICY shown ON entries; DELETE FROM entries",
      uses: ["read entries", "delete entries"],
    },
  ])("$source", ({ source, uses }) => {
    const found = tableUsesOf(source, TABLES);
    expect(found.unread).toEqual([]);
    expect(
      found.uses
        .map(({ statement, table }) => `${statement} ${table}`)
        .toSorted(),
    ).toEqual(uses.toSorted());
  });

  test.each([
    { source: "MERGE INTO entries USING ledgers ON true", form: "MERGE" },
    { source: "TRUNCATE entries", form: "TRUNCATE" },
    { source: "COPY entries FROM STDIN", form: "COPY" },
    { source: "LOCK TABLE entries", form: "LOCK TABLE" },
    {
      source: "EXECUTE format('SELECT 1 FROM public.%I', name)",
      form: "a table named at run time",
    },
    {
      source: "EXECUTE format('UPDATE %1$I.%2$I SET id = 1', a, b)",
      form: "a table named at run time",
    },
    { source: "EXECUTE query", form: "a statement built elsewhere" },
  ])("$source is left to a person", ({ source, form }) => {
    expect(tableUsesOf(source, TABLES).unread).toEqual([form]);
  });
});
