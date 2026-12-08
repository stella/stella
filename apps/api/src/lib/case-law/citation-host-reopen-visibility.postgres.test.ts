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

/** The gate's answer for each host as `role` asks it. */
const answersFor = async (
  tx: RollbackTx,
  role: string,
  hosts: { queued: string; settled: string },
  owner: string,
) => {
  await as(tx, role);
  const answers = v.parse(
    v.object({ queued: v.boolean(), settled: v.boolean() }),
    executedRows(
      await tx.execute(sql`
        SELECT public.case_law_citation_host_queued(${hosts.queued}::uuid) AS queued,
               public.case_law_citation_host_queued(${hosts.settled}::uuid) AS settled
      `),
    ).at(0),
  );
  await as(tx, owner);
  return { role, ...answers };
};

describe.skipIf(!enabled)("the citation host gate (postgres)", () => {
  // timeout: switches roles and drops a policy in one transaction on the shared test database.
  test(
    "every citation reader gets the gate's answer per host, and only the owner policy keeps it so",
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
            // Production's owner may take only the public-law reader; the
            // proof takes each reader in turn, within this rolled-back test.
            await tx.execute(
              sql.raw(
                `GRANT ${CITATION_READERS.map((reader) => `"${reader}"`).join(", ")} TO CURRENT_USER WITH SET TRUE, INHERIT FALSE`,
              ),
            );

            const sourceId = createSafeId<"caseLawSource">();
            const hosts = {
              queued: createSafeId<"caseLawDecision">(),
              settled: createSafeId<"caseLawDecision">(),
            };
            await tx.insert(caseLawSources).values(
              caseLawSourceRow({
                id: sourceId,
                adapterKey: "host-reopen-gate",
                name: `Host reopen gate ${sourceId}`,
              }),
            );
            await tx.execute(sql`
            INSERT INTO case_law_decisions
              (id, source_id, case_number, country, court, language, decision_date)
            VALUES
              (${hosts.queued}::uuid, ${sourceId}::uuid, '33 Cdo 1/2020', 'CZE',
                'Nejvyšší soud', 'cs', DATE '2020-03-01'),
              (${hosts.settled}::uuid, ${sourceId}::uuid, '33 Cdo 2/2024', 'CZE',
                'Nejvyšší soud', 'cs', DATE '2024-03-01')
          `);
            // The queue is written as its writers write it.
            await as(tx, "stella_ingestion");
            await tx.execute(sql`
            INSERT INTO case_law_citation_host_reopens
              (host_decision_id, reason, cursor_citation_id)
            VALUES (${hosts.queued}::uuid, 'identity-moved',
              '00000000-0000-0000-0000-000000000000'::uuid)
          `);
            await as(tx, owner);
            // An owner that inherits the ingestion role (as some databases
            // grant it) would also read through the writers' policy, so it
            // goes: the owner's policy alone has to carry the answers below.
            await tx.execute(
              sql`DROP POLICY case_law_ingestion_access ON case_law_citation_host_reopens`,
            );
            for (const reader of CITATION_READERS) {
              expect(await answersFor(tx, reader, hosts, owner)).toEqual({
                role: reader,
                queued: true,
                settled: false,
              });
            }

            // Without the owner's policy the definer reads an empty queue
            // under FORCE row security and every host reads as settled: that
            // policy is what makes the gate fail closed.
            await tx.execute(
              sql`DROP POLICY case_law_citation_host_reopens_owner_select ON case_law_citation_host_reopens`,
            );
            for (const reader of CITATION_READERS) {
              expect(await answersFor(tx, reader, hosts, owner)).toEqual({
                role: reader,
                queued: false,
                settled: false,
              });
            }
          });
        },
      );
    },
    POSTGRES_TEST_TIMEOUT_MS,
  );
});
