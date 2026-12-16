import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { and, eq, sql, type SQLWrapper } from "drizzle-orm";
import * as v from "valibot";

import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import {
  CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE,
  caseLawDecisionIdentifierBackfills,
  caseLawDecisionIdentifiers,
  caseLawHeldDecisionAttachments,
  caseLawSources,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { normalizeDecisionIdentifierValue } from "@/api/handlers/case-law/ingestion/citation-extractor";
import {
  DECISION_IDENTIFIER_RECONCILIATION_VERSION,
  reconcileDecisionIdentifiersStep,
} from "@/api/handlers/case-law/ingestion/decision-identifier-backfill";
import { createSafeId } from "@/api/lib/branded-types";
import { DECISION_IDENTIFIER_CLAIM } from "@/api/lib/case-law/decision-identifier-claims";
import type { CaseLawRootHandle } from "@/api/lib/case-law/maintenance-lane";
import { executedRows } from "@/api/lib/db/executed-rows";
import { HELD_DECISION_MATCH_BASIS } from "@/api/lib/legal-search/held-decision-attachment-values";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { withQueryPerfRollback } from "@/api/tests/query-perf/rollback";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

/**
 * The reconciliation runs on the scheduler's connection, the table owner, and
 * the held attachments force row security for the ingestion role only. One
 * decision page over the fixture host, as that owner, keeps the identifier
 * only an active attachment declares, whether or not the owner's ingestion
 * membership inherits.
 */
describe.skipIf(!enabled)(
  "decision identifier reconciliation (postgres)",
  () => {
    test("the owner's page keeps an identifier only an active attachment declares", async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db } = openClient({ max: 1 });
          await withQueryPerfRollback(db, async (rollbackTx) => {
            const tx = testTransaction(rollbackTx);
            const owner = v.parse(
              v.object({
                actor: v.string(),
                rolsuper: v.boolean(),
                rolbypassrls: v.boolean(),
                forced: v.boolean(),
                inherits: v.boolean(),
              }),
              executedRows(
                await tx.execute(sql`
                SELECT current_user AS actor, r.rolsuper, r.rolbypassrls,
                       c.relforcerowsecurity AS forced,
                       pg_has_role(current_user, 'stella_ingestion', 'USAGE')
                         AS inherits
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

            const sourceId = createSafeId<"caseLawSource">();
            const host = createSafeId<"caseLawDecision">();
            const declaredEcli = "ECLI:CZ:NS:2021:34.CDO.7.2021.1";
            const declared = {
              type: DECISION_IDENTIFIER_TYPES.ECLI,
              value: declaredEcli,
              normalizedValue: normalizeDecisionIdentifierValue(
                DECISION_IDENTIFIER_TYPES.ECLI,
                declaredEcli,
              ),
            };
            await tx.insert(caseLawSources).values(
              caseLawSourceRow({
                id: sourceId,
                adapterKey: "identifier-reconciliation-owner",
                name: `Identifier reconciliation owner ${sourceId}`,
              }),
            );
            await tx.execute(sql`
            INSERT INTO case_law_decisions
              (id, source_id, case_number, country, court, language, decision_date)
            VALUES (${host}::uuid, ${sourceId}::uuid, '34 Cdo 7/2021', 'CZE',
              'Nejvyšší soud', 'cs', DATE '2021-03-01')
          `);
            // As ingestion writes them: the attachment and the identifier its
            // declaration alone supports.
            await tx.execute(
              sql`SELECT set_config('role', 'stella_ingestion', true)`,
            );
            await tx.insert(caseLawHeldDecisionAttachments).values({
              sourceId,
              sourceDocumentId: "declaring",
              hostDecisionId: host,
              matchBasis: HELD_DECISION_MATCH_BASIS.COURT_DOCKET_DATE,
              sourceHash: "0".repeat(64),
              observedAt: new Date("2026-12-01T00:00:00.000Z"),
              observationOrder: 1n,
              declaredIdentifiers: [declared],
            });
            await tx.insert(caseLawDecisionIdentifiers).values({
              decisionId: host,
              type: declared.type,
              value: declared.value,
              normalizedValue: declared.normalizedValue,
              independentClaims: [],
            });
            await tx.execute(
              sql`SELECT set_config('role', ${owner.actor}, true)`,
            );
            // Whether the owner reads the claim itself depends on whether its
            // ingestion membership inherits, which databases set differently;
            // the page takes the role either way, so it keeps the identifier
            // in both. Only a non-inheriting owner shows the role switch is
            // what makes the claim visible; an inheriting one shows the page
            // still works and hands its role back.
            expect(
              await tx
                .select({ id: caseLawHeldDecisionAttachments.sourceDocumentId })
                .from(caseLawHeldDecisionAttachments)
                .where(eq(caseLawHeldDecisionAttachments.hostDecisionId, host)),
            ).toEqual(owner.inherits ? [{ id: "declaring" }] : []);

            // One decision page whose only row is the host: the checkpoint
            // starts just below it, whatever else the database holds. (A
            // decision committed between this read and the page would be
            // read instead, and the visit assertion below fails, never
            // passes falsely.)
            const below =
              v
                .parse(
                  v.array(v.object({ id: v.string() })),
                  executedRows(
                    await tx.execute(
                      sql`SELECT id::text AS id FROM case_law_decisions WHERE id < ${host}::uuid ORDER BY id DESC LIMIT 1`,
                    ),
                  ),
                )
                .at(0)?.id ?? null;
            const checkpoint = {
              phase: CASE_LAW_DECISION_IDENTIFIER_BACKFILL_PHASE.DECISIONS,
              cursorId: below,
              citationCursorDecisionId: null,
              completedAt: null,
              verificationRetryCount: 0,
              verificationRetryAfter: null,
            };
            await tx
              .insert(caseLawDecisionIdentifierBackfills)
              .values({
                version: DECISION_IDENTIFIER_RECONCILIATION_VERSION,
                ...checkpoint,
              })
              .onConflictDoUpdate({
                target: caseLawDecisionIdentifierBackfills.version,
                set: checkpoint,
              });
            const rootDb = asTestRaw<CaseLawRootHandle>({
              transaction: async <T>(fn: (inner: Transaction) => Promise<T>) =>
                await tx.transaction(fn),
              execute: async (query: SQLWrapper | string) =>
                await tx.execute(
                  typeof query === "string" ? sql.raw(query) : query,
                ),
            });
            const step = await reconcileDecisionIdentifiersStep(rootDb, {
              now: new Date("2026-12-08T12:00:00.000Z"),
              batchSize: 1,
            });
            expect(step.status).toBe("advanced");
            expect(
              executedRows(await tx.execute(sql`SELECT current_user AS actor`)),
            ).toEqual([{ actor: owner.actor }]);

            const stored = await tx
              .select({
                type: caseLawDecisionIdentifiers.type,
                claims: caseLawDecisionIdentifiers.independentClaims,
              })
              .from(caseLawDecisionIdentifiers)
              .where(eq(caseLawDecisionIdentifiers.decisionId, host));
            // The page reached the host: its own case number now carries the
            // host's claim.
            expect(
              stored
                .filter(
                  ({ type }) => type === DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
                )
                .map(({ claims }) => claims),
            ).toEqual([[DECISION_IDENTIFIER_CLAIM.HOST]]);
            expect(
              await tx
                .select({
                  claims: caseLawDecisionIdentifiers.independentClaims,
                })
                .from(caseLawDecisionIdentifiers)
                .where(
                  and(
                    eq(caseLawDecisionIdentifiers.decisionId, host),
                    eq(caseLawDecisionIdentifiers.type, declared.type),
                  ),
                ),
            ).toEqual([{ claims: [] }]);
          });
        },
      );
    }, 120_000); // timeout: one rolled-back transaction on the shared test database, with role switches and one identifier page.
  },
);
