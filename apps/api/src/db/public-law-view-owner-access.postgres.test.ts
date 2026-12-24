import { panic } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  ADAPTER_KEYS,
  IMPORT_SOURCE_KEYS,
} from "@stll/case-law-ingestion-core/ingestion-constants";

import type { TransactionOf } from "@/api/db/scoped";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { HELD_DECISION_MATCH_BASIS } from "@/api/lib/legal-search/held-decision-attachment-values";
import {
  type GatedTestDb,
  withGatedTestClients,
} from "@/api/tests/gated-test-database";
import { withQueryPerfRollback } from "@/api/tests/query-perf/rollback";

import { stellaIngestion, stellaPublicLawReader } from "./rls";
import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawDecisionAliases,
  caseLawDecisions,
  caseLawHeldDecisionAttachments,
  caseLawSources,
} from "./schema";

const enabled = process.env["STELLA_RUN_POSTGRES_TESTS"] === "true";

type Tx = TransactionOf<GatedTestDb>;

const as = async <T>(tx: Tx, role: string, work: () => Promise<T>) => {
  await tx.execute(sql`SELECT set_config('role', ${role}, true)`);
  const value = await work();
  await tx.execute(sql`RESET ROLE`);
  return value;
};

/** The owner reaches the ingestion role's rows by inheriting its rights. */
const inheritIngestionRights = async (tx: Tx) => {
  await tx.execute(
    sql`GRANT ${sql.identifier(stellaIngestion.name)} TO CURRENT_USER
      WITH INHERIT TRUE, SET TRUE`,
  );
  expect(
    executedRows(
      await tx.execute(sql`SELECT rolsuper, rolbypassrls,
        pg_has_role(oid, ${stellaIngestion.name}, 'USAGE') AS inherits,
        pg_has_role(oid, ${stellaIngestion.name}, 'SET') AS assumes
        FROM pg_catalog.pg_roles WHERE rolname = current_user`),
    ),
  ).toEqual([
    { rolsuper: false, rolbypassrls: false, inherits: true, assumes: true },
  ]);
};

const sourceOf = async (tx: Tx, adapterKey: string) =>
  (
    await tx
      .insert(caseLawSources)
      .values({ adapterKey, name: adapterKey })
      .onConflictDoUpdate({
        target: caseLawSources.adapterKey,
        set: { descriptor: null },
      })
      .returning({ id: caseLawSources.id })
  ).at(0)?.id ?? panic("The source must be stored");

/** At least one row, and each branch, of every view the public reader has. */
const seed = async (tx: Tx) => {
  const portal = await sourceOf(tx, ADAPTER_KEYS.CZ_NS);
  const collection = await sourceOf(tx, ADAPTER_KEYS.CZ_NS_SBIRKA);
  const sentences = await sourceOf(tx, IMPORT_SOURCE_KEYS.SK_NSS_SENTENCES);
  const [direct, canonical, removed, retired] = [
    createSafeId<"caseLawDecision">(),
    createSafeId<"caseLawDecision">(),
    createSafeId<"caseLawDecision">(),
    createSafeId<"caseLawDecision">(),
  ];
  const decision = (id: SafeId<"caseLawDecision">) => ({
    id,
    sourceId: portal,
    sourceDocumentId: id,
    caseNumber: `View owner ${id}`,
    court: "Fixture court",
    country: "CZE",
    language: "cs",
    decisionDate: "2026-01-01",
    contentHash: "a".repeat(64),
  });
  await tx
    .insert(caseLawDecisions)
    .values([decision(direct), decision(canonical), decision(retired)]);
  await tx.execute(
    sql`INSERT INTO case_law_removed_decisions (decision_id) VALUES (${removed})`,
  );
  await as(tx, stellaIngestion.name, async () => {
    await tx.insert(caseLawDecisionAliases).values({
      retiredDecisionId: retired,
      canonicalDecisionId: canonical,
      pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
    });
    await tx.insert(caseLawHeldDecisionAttachments).values(
      [collection, sentences].flatMap((sourceId) =>
        [direct, retired].map((hostDecisionId, index) => ({
          sourceId,
          sourceDocumentId: hostDecisionId,
          hostDecisionId,
          matchBasis: HELD_DECISION_MATCH_BASIS.ECLI,
          matchEvidence: {
            status: "matched" as const,
            basis: HELD_DECISION_MATCH_BASIS.ECLI,
            ecliDiscrepancy: null,
          },
          sourceHash: "b".repeat(64),
          observedAt: new Date("2026-01-01T00:00:00Z"),
          observationOrder: BigInt(index + 1),
        })),
      ),
    );
  });
  // A retired decision leaves its alias and loses its own row.
  await tx.delete(caseLawDecisions).where(eq(caseLawDecisions.id, retired));
  return { direct, canonical };
};

const withFixture = async (
  run: (tx: Tx, hosts: Awaited<ReturnType<typeof seed>>) => Promise<void>,
) =>
  await withGatedTestClients(
    process.env["DATABASE_URL"] ?? panic("DATABASE_URL required"),
    async ({ openClient }) => {
      const { db } = openClient({ max: 1 });
      // Roles, memberships and rows are all rolled back.
      await withQueryPerfRollback(db, async (tx) => {
        await run(tx, await seed(tx));
      });
    },
  );

/** The views the public reader may read, and which of them name a host. */
const readerViews = async (tx: Tx) =>
  v.parse(
    v.array(v.object({ name: v.string(), namesHost: v.boolean() })),
    executedRows(
      await tx.execute(sql`SELECT relname AS name, EXISTS (
          SELECT 1 FROM pg_catalog.pg_attribute
          WHERE attrelid = view.oid AND attname = 'host_decision_id'
        ) AS "namesHost"
        FROM pg_catalog.pg_class view
        WHERE relnamespace = 'public'::regnamespace AND relkind IN ('v', 'm')
          AND has_any_column_privilege(${stellaPublicLawReader.name}, oid, 'SELECT')
        ORDER BY relname`),
    ),
  );

describe.skipIf(!enabled)("public views read as the public reader", () => {
  test("every view returns rows, and one that names a host returns the direct host and the one behind an alias", async () => {
    await withFixture(async (tx, { direct, canonical }) => {
      await inheritIngestionRights(tx);
      const views = await readerViews(tx);
      expect(
        views.filter(({ namesHost }) => namesHost).map(({ name }) => name),
      ).toEqual(["case_law_collection_bodies", "case_law_court_sentences"]);
      const { empty, hosts } = await as(
        tx,
        stellaPublicLawReader.name,
        async () => {
          const withoutRows: string[] = [];
          const hostsOf: Record<string, string[]> = {};
          for (const { name, namesHost } of views) {
            const view = sql`public.${sql.identifier(name)}`;
            const [{ total }] = v.parse(
              v.tuple([v.object({ total: v.number() })]),
              executedRows(
                await tx.execute(
                  sql`SELECT count(*)::integer AS total FROM ${view}`,
                ),
              ),
            );
            if (total === 0) {
              withoutRows.push(name);
            }
            if (namesHost) {
              hostsOf[name] = v
                .parse(
                  v.array(v.object({ id: v.string() })),
                  executedRows(
                    await tx.execute(sql`SELECT host_decision_id::text AS id
                      FROM ${view} WHERE host_decision_id IN (${direct}, ${canonical})`),
                  ),
                )
                .map(({ id }) => id)
                .toSorted();
            }
          }
          return { empty: withoutRows, hosts: hostsOf };
        },
      );
      // A view the fixture leaves empty would prove nothing.
      expect(empty).toEqual([]);
      const both = [direct, canonical].toSorted();
      expect(hosts).toEqual({
        case_law_collection_bodies: both,
        case_law_court_sentences: both,
      });
    });
  });
});
