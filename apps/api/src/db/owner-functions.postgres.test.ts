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

    const WITHDRAWS =
      "stella_end_chat_waiting_call_inputs: update chat_waiting_call_inputs";
    const OWNER = sql`current_user = (SELECT pg_get_userbyid(relowner) FROM pg_class WHERE oid = 'public.chat_waiting_call_inputs'::regclass)`;
    const admitOnly = async (tx: Tx, from: string, to: string) => {
      await tx.execute(
        sql`DROP POLICY chat_waiting_call_input_owner_update ON chat_waiting_call_inputs`,
      );
      await tx.execute(
        sql`CREATE POLICY chat_waiting_call_input_owner_update ON chat_waiting_call_inputs FOR UPDATE USING (${OWNER} AND state = ${sql.raw(`'${from}'`)}) WITH CHECK (${OWNER} AND state = ${sql.raw(`'${to}'`)})`,
      );
    };
    const rewrite = async (tx: Tx, word: string, by: string) => {
      const [routine] = await tx.execute<{ definition: string }>(
        sql`SELECT pg_get_functiondef('public.stella_end_chat_waiting_call_inputs()'::regprocedure) AS definition`,
      );
      const { definition } = routine ?? panic("The function exists");
      expect(definition).toContain(`'${word}'`);
      await tx.execute(
        sql.raw(definition.replaceAll(`'${word}'`, () => `'${by}'`)),
      );
    };

    const NO_ROW = "no row";
    const REFUSED_ROW =
      'new row violates row-level security policy for table "chat_waiting_call_inputs"';

    // timeout: hundreds of statements run one after another
    test.each([
      {
        change: async (tx: Tx) => {
          await admitOnly(tx, "waiting", "withdrawn");
        },
        name: "the step the function makes",
        reason: null,
      },
      {
        change: async (tx: Tx) => {
          await tx.execute(
            sql`DROP POLICY chat_waiting_call_input_owner_update ON chat_waiting_call_inputs`,
          );
        },
        name: "no update",
        reason: NO_ROW,
      },
      {
        change: async (tx: Tx) => {
          await admitOnly(tx, "waiting", "taken");
        },
        name: "a step to another word",
        reason: REFUSED_ROW,
      },
      {
        change: async (tx: Tx) => {
          await admitOnly(tx, "taken", "withdrawn");
        },
        name: "a step from another word",
        reason: NO_ROW,
      },
      {
        change: async (tx: Tx) => {
          await rewrite(tx, "withdrawn", "taken");
        },
        name: "another word than the function writes",
        reason: REFUSED_ROW,
      },
      {
        change: async (tx: Tx) => {
          await rewrite(tx, "waiting", "taken");
        },
        name: "another word than the function looks for",
        reason: NO_ROW,
      },
    ])(
      "are held to the step they make where their policy admits $name",
      async ({ change, reason }) => {
        await inspect(async (tx) => {
          await change(tx);
          const { gaps, reached } = await readOwnerFunctionReach(tx);
          expect(gaps).toEqual(
            reason === null ? [] : [`${WITHDRAWS}: ${reason}`],
          );
          expect(reached.includes(WITHDRAWS)).toBe(reason === null);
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
    {
      source:
        "UPDATE public.entries AS e SET state = 'done' WHERE e.id = given AND e.state = 'open'",
      changes: [{ column: "state", from: "open", to: "done" }],
    },
    {
      source:
        "IF found THEN UPDATE ONLY entries SET \"State\" = 'it''s, done', kind = 'b' WHERE entries.kind = 'a' AND \"State\" = 'x AND y' AND id = old.id",
      changes: [
        { column: "State", from: "x AND y", to: "it''s, done" },
        { column: "kind", from: "a", to: "b" },
      ],
    },
    {
      source:
        "IF note = 'update ledgers' THEN UPDATE entries SET state = 'done' WHERE state = 'open'",
      changes: [{ column: "state", from: "open", to: "done" }],
    },
  ])("the words $source moves a column between", ({ source, changes }) => {
    expect(
      tableUsesOf(source, TABLES).uses.flatMap((use) => use.changes),
    ).toEqual([...changes]);
  });

  test.each([
    "UPDATE entries SET state = 'done' WHERE id = given",
    "UPDATE entries SET state = 'done' WHERE kind = 'open'",
    "UPDATE entries SET state = given WHERE state = 'open'",
    "UPDATE entries SET state = 'a' || given WHERE state = 'open'",
    "UPDATE entries SET state = 'done' WHERE state = 'open'::text OR flag",
    "UPDATE entries SET state = 'done' WHERE (state = 'open' AND flag) OR other",
    "UPDATE entries SET state = 'done' WHERE other OR (flag AND state = 'open')",
    "UPDATE entries SET state = 'done' WHERE NOT (flag AND state = 'open')",
    "UPDATE entries SET state = 'done' WHERE CASE WHEN flag AND state = 'open' AND x THEN true ELSE true END",
    "UPDATE entries SET state = 'done' WHERE EXISTS (SELECT 1 FROM ledgers WHERE state = 'open')",
    "UPDATE entries SET state = 'done', x = (SELECT y FROM ledgers WHERE state = 'open')",
    "UPDATE entries SET state = 'done' FROM (SELECT id FROM ledgers WHERE state = 'open' AND active) o WHERE entries.id = o.id",
    "WITH gone AS (UPDATE entries SET state = 'done', x = 1 RETURNING id) SELECT id FROM ledgers WHERE state = 'open'",
    "WITH gone AS (DELETE FROM ledgers) UPDATE entries SET state = 'done' WHERE state = 'open'",
    "UPDATE entries AS e SET state = 'done' FROM entries WHERE entries.id = e.parent_id AND entries.state = 'open'",
    "UPDATE entries SET flag = coalesce(flag, state = 'done') WHERE state = 'open'",
    "UPDATE entries SET state = 'done' WHERE state = 'open' AND id IN (SELECT id FROM ledgers WHERE state = 'held')",
    "UPDATE entries SET state = 'done' WHERE state = 'open' AND state = 'held'",
    "UPDATE entries SET state = 'done' WHERE state = 'open' AND state = given",
    "UPDATE entries SET state = 'done', state = 'held' WHERE state = 'open'",
    "UPDATE entries SET state = 'done', kind = 'b' WHERE state = 'open'",
    "UPDATE entries SET state = 'done', kind = 'b' WHERE state = 'open' AND kind = 'a' AND kind = 'c'",
    "UPDATE entries SET state = 'done' WHERE state = 'open' RETURNING id",
    "UPDATE entries AS e SET state = 'done' WHERE entries.state = 'open'",
    "UPDATE entries SET note = 'x, state = ''done''' WHERE state = 'open'",
  ])("%s moves no column between words", (source) => {
    expect(
      tableUsesOf(source, TABLES).uses.flatMap((use) => use.changes),
    ).toEqual([]);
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
