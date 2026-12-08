import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import * as v from "valibot";

import { caseLawSources } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { withQueryPerfRollback } from "@/api/tests/query-perf/rollback";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";
const POSTGRES_TEST_TIMEOUT_MS = 120_000;

/** Every role whose citation reads leave the database. */
const CITATION_READERS = [
  "stella_caselaw_reader",
  "stella_public_law_reader",
  "stella_case_law_analysis_reader",
  "stella_corpus_sample_reader",
] as const;

type RollbackTx = Parameters<Parameters<typeof withQueryPerfRollback>[1]>[0];

const as = async (tx: RollbackTx, role: string) => {
  await tx.execute(sql`SELECT set_config('role', ${role}, true)`);
};

/** The fixture citation's id as `role` reads it, or nothing. */
const visibleTo = async (
  tx: RollbackTx,
  role: string,
  citation: string,
  owner: string,
): Promise<string[]> => {
  await as(tx, role);
  const rows = v.parse(
    v.array(v.object({ id: v.string() })),
    executedRows(
      await tx.execute(
        sql`SELECT id::text AS id FROM case_law_citations WHERE id = ${citation}::uuid`,
      ),
    ),
  );
  await as(tx, owner);
  return rows.map(({ id }) => id);
};

describe.skipIf(!enabled)("citations of a queued host (postgres)", () => {
  // timeout: switches roles and rewrites a policy in one transaction on the shared test database.
  test(
    "every citation reader loses them while the host is queued, and only the owner policy keeps it so",
    async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db }: { db: GatedTestDb } = openClient({ max: 1 });
          await withQueryPerfRollback(db, async (tx) => {
            // The definer runs as the queue's owner; the proof means something
            // only if that owner is held to row security like production's.
            const identity = v.parse(
              v.object({
                actor: v.string(),
                owner: v.string(),
                forced: v.boolean(),
                rolsuper: v.boolean(),
                rolbypassrls: v.boolean(),
              }),
              executedRows(
                await tx.execute(sql`
                SELECT current_user AS actor,
                       pg_catalog.pg_get_userbyid(c.relowner) AS owner,
                       c.relforcerowsecurity AS forced,
                       r.rolsuper, r.rolbypassrls
                  FROM pg_catalog.pg_class c
                  JOIN pg_catalog.pg_roles r ON r.oid = c.relowner
                 WHERE c.oid = 'public.case_law_citation_host_reopens'::regclass
              `),
              ).at(0),
            );
            expect(identity).toMatchObject({
              owner: identity.actor,
              forced: true,
              rolsuper: false,
              rolbypassrls: false,
            });
            const owner = identity.actor;

            const sourceId = createSafeId<"caseLawSource">();
            const host = createSafeId<"caseLawDecision">();
            const citing = createSafeId<"caseLawDecision">();
            const citation = createSafeId<"caseLawCitation">();
            await as(tx, "stella_ingestion");
            await tx.insert(caseLawSources).values(
              caseLawSourceRow({
                id: sourceId,
                adapterKey: "host-reopen-visibility",
                name: `Host reopen visibility ${sourceId}`,
              }),
            );
            await tx.execute(sql`
            INSERT INTO case_law_decisions
              (id, source_id, case_number, country, court, language, decision_date)
            VALUES
              (${host}::uuid, ${sourceId}::uuid, '33 Cdo 1/2020', 'CZE',
                'Nejvyšší soud', 'cs', DATE '2020-03-01'),
              (${citing}::uuid, ${sourceId}::uuid, '33 Cdo 2/2024', 'CZE',
                'Nejvyšší soud', 'cs', DATE '2024-03-01')
          `);
            await tx.execute(sql`
            INSERT INTO case_law_citations
              (id, citing_decision_id, cited_decision_id, citation_text,
               citation_key, resolution_status)
            VALUES (${citation}::uuid, ${citing}::uuid, ${host}::uuid,
              'sp. zn. 33 Cdo 1/2020', '33cdo/1/2020', 'resolved')
          `);
            await as(tx, owner);
            for (const reader of CITATION_READERS) {
              expect({
                reader,
                rows: await visibleTo(tx, reader, citation, owner),
              }).toEqual({ reader, rows: [citation] });
            }

            await as(tx, "stella_ingestion");
            await tx.execute(sql`
            INSERT INTO case_law_citation_host_reopens
              (host_decision_id, reason, cursor_citation_id)
            VALUES (${host}::uuid, 'identity-moved', ${citation}::uuid)
          `);
            await as(tx, owner);
            for (const reader of CITATION_READERS) {
              expect({
                reader,
                rows: await visibleTo(tx, reader, citation, owner),
              }).toEqual({ reader, rows: [] });
            }

            // Without the owner's policy the definer reads an empty queue
            // under FORCE row security and the link shows again: that policy
            // is what makes the filter fail closed.
            await tx.execute(
              sql`DROP POLICY case_law_citation_host_reopens_owner_select ON case_law_citation_host_reopens`,
            );
            for (const reader of CITATION_READERS) {
              expect({
                reader,
                rows: await visibleTo(tx, reader, citation, owner),
              }).toEqual({ reader, rows: [citation] });
            }
          });
        },
      );
    },
    POSTGRES_TEST_TIMEOUT_MS,
  );

  // timeout: seeds 10,000 decisions and queued hosts and runs six analysed plans on the shared test database.
  test(
    "the public reader's citation reads at an empty and a 10,000-host queue",
    async () => {
      await withGatedTestClients(
        process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
        async ({ openClient }) => {
          const { db }: { db: GatedTestDb } = openClient({ max: 1 });
          await withQueryPerfRollback(db, async (tx) => {
            const owner = v.parse(
              v.object({ actor: v.string() }),
              executedRows(
                await tx.execute(sql`SELECT current_user AS actor`),
              ).at(0),
            ).actor;
            const sourceId = createSafeId<"caseLawSource">();
            const host = createSafeId<"caseLawDecision">();
            const citing = createSafeId<"caseLawDecision">();
            await as(tx, "stella_ingestion");
            await tx.insert(caseLawSources).values(
              caseLawSourceRow({
                id: sourceId,
                adapterKey: "host-reopen-explain",
                name: `Host reopen explain ${sourceId}`,
              }),
            );
            await tx.execute(sql`
            INSERT INTO case_law_decisions
              (id, source_id, case_number, country, court, language, decision_date)
            VALUES
              (${host}::uuid, ${sourceId}::uuid, '35 Cdo 1/2019', 'CZE',
                'Nejvyšší soud', 'cs', DATE '2019-03-01'),
              (${citing}::uuid, ${sourceId}::uuid, '35 Cdo 2/2024', 'CZE',
                'Nejvyšší soud', 'cs', DATE '2024-03-01')
          `);
            // Every citation of the page resolves to the measured host, so each
            // row the reader returns asks the queue once.
            await tx.execute(sql`
            INSERT INTO case_law_citations
              (id, citing_decision_id, cited_decision_id, citation_text,
               citation_key, resolution_status, section_index)
            SELECT gen_random_uuid(), ${citing}::uuid, ${host}::uuid,
                   'sp. zn. 35 Cdo 1/2019', '35cdo/1/2019', 'resolved', i
              FROM generate_series(1, 500) AS i
          `);
            await tx.execute(sql`
            INSERT INTO case_law_decisions
              (id, source_id, case_number, country, court, language, decision_date)
            SELECT gen_random_uuid(), ${sourceId}::uuid,
                   '36 Cdo ' || i::text || '/2020', 'CZE', 'Nejvyšší soud', 'cs',
                   DATE '2020-01-01'
              FROM generate_series(1, 10000) AS i
          `);
            await tx.execute(sql`ANALYZE case_law_citations`);
            const statements = {
              citedPage: sql`SELECT id FROM case_law_citations WHERE cited_decision_id = ${host}::uuid ORDER BY id LIMIT 50`,
              citingPage: sql`SELECT id FROM case_law_citations WHERE citing_decision_id = ${citing}::uuid ORDER BY id LIMIT 50`,
              citedCount: sql`SELECT count(*) FROM case_law_citations WHERE cited_decision_id = ${host}::uuid`,
            };
            const measure = async (queued: number) => {
              const readings = [];
              for (const [label, statement] of Object.entries(statements)) {
                await as(tx, "stella_public_law_reader");
                const plan = v.parse(
                  v.array(v.object({ "QUERY PLAN": v.array(v.unknown()) })),
                  executedRows(
                    await tx.execute(
                      sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`,
                    ),
                  ),
                );
                await as(tx, owner);
                const root = v.parse(
                  v.object({
                    "Execution Time": v.number(),
                    Plan: v.looseObject({
                      "Shared Hit Blocks": v.number(),
                      "Shared Read Blocks": v.number(),
                    }),
                  }),
                  plan.at(0)?.["QUERY PLAN"].at(0),
                );
                const text = JSON.stringify(plan);
                readings.push({
                  label,
                  queued,
                  executionMs: root["Execution Time"],
                  pages:
                    root.Plan["Shared Hit Blocks"] +
                    root.Plan["Shared Read Blocks"],
                  seqScanOnCitations:
                    /"Node Type":"Seq Scan"[^}]*"Relation Name":"case_law_citations"/u.test(
                      text,
                    ),
                });
              }
              return readings;
            };
            const empty = await measure(0);
            await as(tx, "stella_ingestion");
            await tx.execute(sql`
            INSERT INTO case_law_citation_host_reopens
              (host_decision_id, reason, cursor_citation_id)
            SELECT id, 'identity-moved', '00000000-0000-0000-0000-000000000000'::uuid
              FROM case_law_decisions
             WHERE source_id = ${sourceId}::uuid AND id NOT IN (${host}::uuid, ${citing}::uuid)
          `);
            await as(tx, owner);
            await tx.execute(sql`ANALYZE case_law_citation_host_reopens`);
            const full = await measure(10_000);
            // The numbers the queue filter is judged on, in the test log.
            process.stdout.write(
              `${JSON.stringify({ hostReopenExplain: [...empty, ...full] })}\n`,
            );
            for (const reading of [...empty, ...full]) {
              expect({
                label: reading.label,
                queued: reading.queued,
                seqScan: reading.seqScanOnCitations,
              }).toEqual({
                label: reading.label,
                queued: reading.queued,
                seqScan: false,
              });
            }
          });
        },
      );
    },
    POSTGRES_TEST_TIMEOUT_MS,
  );
});
