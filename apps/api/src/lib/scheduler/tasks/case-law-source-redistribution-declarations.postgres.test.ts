import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  caseLawHeldDecisionAttachments,
  caseLawSources,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { HELD_DECISION_MATCH_BASIS } from "@/api/lib/legal-search/held-decision-attachment-values";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { withQueryPerfRollback } from "@/api/tests/query-perf/rollback";

import {
  nextSourceOwingDeclarationWithdrawalTx,
  withdrawWithheldSourceDeclarationsStep,
} from "./case-law-source-redistribution-declarations";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

/**
 * The mirror runs on the scheduler's connection, the table owner. The held
 * attachments' row security names the ingestion role, so the mirror reads
 * and withdraws them as that role; this proves it does so from the owner's
 * connection and hands the transaction back.
 */
describe.skipIf(!enabled)(
  "redistribution mirror declarations (postgres)",
  () => {
    test("the owner's mirror withdraws what a withheld source declared on a host", async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db } = openClient({ max: 1 });
          await withQueryPerfRollback(db, async (rollbackTx) => {
            const tx = asTestRaw<Transaction>(rollbackTx);
            const owner = v.parse(
              v.object({
                actor: v.string(),
                rolsuper: v.boolean(),
                rolbypassrls: v.boolean(),
                forced: v.boolean(),
              }),
              executedRows(
                await tx.execute(sql`
                SELECT current_user AS actor, r.rolsuper, r.rolbypassrls,
                       c.relforcerowsecurity AS forced
                  FROM pg_catalog.pg_class c
                  JOIN pg_catalog.pg_roles r ON r.rolname = current_user
                 WHERE c.oid = 'public.case_law_held_decision_attachments'::regclass
              `),
              ).at(0),
            );
            expect(owner).toMatchObject({
              rolsuper: false,
              rolbypassrls: false,
              forced: true,
            });

            const hostSource = createSafeId<"caseLawSource">();
            const withheld = createSafeId<"caseLawSource">();
            const host = createSafeId<"caseLawDecision">();
            await tx.insert(caseLawSources).values([
              caseLawSourceRow({
                id: hostSource,
                adapterKey: "declarations-host",
                name: `Declarations host ${hostSource}`,
              }),
              caseLawSourceRow({
                id: withheld,
                adapterKey: "declarations-withheld",
                name: `Declarations withheld ${withheld}`,
                descriptor: {
                  license: "restricted",
                  attribution: null,
                  allowsRedistribution: false,
                  allowsDerivedAi: false,
                },
              }),
            ]);
            await tx.execute(sql`
            INSERT INTO case_law_decisions
              (id, source_id, case_number, country, court, language, decision_date)
            VALUES (${host}::uuid, ${hostSource}::uuid, '34 Cdo 1/2021', 'CZE',
              'Nejvyšší soud', 'cs', DATE '2021-03-01')
          `);
            // Its policy change is mirrored (a new row starts unmirrored);
            // what it declared is still owed.
            await tx
              .update(caseLawSources)
              .set({ redistributionMirroredEpoch: 1 })
              .where(eq(caseLawSources.id, withheld));
            // Written as ingestion writes it.
            await tx.execute(
              sql`SELECT set_config('role', 'stella_ingestion', true)`,
            );
            await tx.insert(caseLawHeldDecisionAttachments).values({
              sourceId: withheld,
              sourceDocumentId: "declaring-1",
              hostDecisionId: host,
              matchBasis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
              sourceUrl: "https://example.test/declaring-1",
              sourceHash: "0".repeat(64),
              observedAt: new Date("2026-12-01T00:00:00Z"),
              observationOrder: 1n,
              declaredIdentifiers: [
                {
                  type: "case-number",
                  value: "34 Cdo 1/2021",
                  normalizedValue: "34cdo/1/2021",
                },
              ],
            });
            await tx.execute(
              sql`SELECT set_config('role', ${owner.actor}, true)`,
            );

            expect(await nextSourceOwingDeclarationWithdrawalTx(tx)).toEqual({
              sourceId: withheld,
              epoch: 1,
            });
            const step = await withdrawWithheldSourceDeclarationsStep(tx, {
              walkedSourceId: withheld,
              size: 10,
            });
            expect(step).toMatchObject({ type: "withdrawn", attachments: 1 });
            // The step hands the transaction back to its owner.
            expect(
              executedRows(await tx.execute(sql`SELECT current_user AS actor`)),
            ).toEqual([{ actor: owner.actor }]);

            await tx.execute(
              sql`SELECT set_config('role', 'stella_ingestion', true)`,
            );
            expect(
              await tx
                .select({
                  declared: caseLawHeldDecisionAttachments.declaredIdentifiers,
                })
                .from(caseLawHeldDecisionAttachments)
                .where(eq(caseLawHeldDecisionAttachments.sourceId, withheld)),
            ).toEqual([{ declared: [] }]);
          });
        },
      );
    }, 120_000); // timeout: switches roles and runs the mirror's withdrawal in one transaction on the shared test database.
  },
);
