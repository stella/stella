import { expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  caseLawCitations,
  caseLawDecisions,
  caseLawSources,
  systemAuditRuns,
} from "@/api/db/schema";
import {
  CITATION_RESOLUTION_RULE,
  CITATION_RESOLUTION_STATUS,
  CITATION_RULE_REQUIRES_RESOLVED,
} from "@/api/handlers/case-law/citation-resolution-status";
import { createSafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { isRecord } from "@/api/lib/type-guards";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import { createCitationRuleStateRepair } from "./citation-rule-state-repair";
import { createUngatedTableGateForTests } from "./online-ddl";
import type { OnlineMigrationConnection } from "./online-migration-connection";

const REPAIR = createCitationRuleStateRepair({
  sleep: async () => {},
  readVerdict: async () => ({
    kind: "normal",
    signals: [
      {
        indicator: "ebs_balance",
        kind: "normal",
        value: 90,
        threshold: 70,
        observedAt: "2026-12-01T12:00:00.000Z",
        reason: "Injected health for repair semantics",
      },
    ],
  }),
});

type PgliteClient = Awaited<ReturnType<typeof createTestPglite>>;

/** The migrate entrypoint's reserved connection, over the test database. */
const connectionOver = (client: PgliteClient): OnlineMigrationConnection => ({
  execute: async (query, params = []) => {
    await client.query(query, [...params]);
  },
  query: async (query, params = []) =>
    (await client.query(query, [...params])).rows,
  release: () => {},
});

const constraintState = async (db: ReturnType<typeof drizzle>) => {
  const row = executedRows(
    await db.execute(sql`
      SELECT convalidated AS "isValidated" FROM pg_constraint
       WHERE conname = ${CITATION_RULE_REQUIRES_RESOLVED.constraintName}
         AND conrelid = 'case_law_citations'::regclass`),
  ).at(0);
  return isRecord(row) ? { isValidated: row["isValidated"] } : null;
};

/**
 * An upgraded database: the rows were written before the rule was bound to
 * the state, so an unresolved row may still carry one. The repair clears
 * them first, installs the CHECK only then, and validates it.
 */
test("stray rules are cleared and recorded before the CHECK is installed and validated", async () => {
  const client = await createTestPglite();
  const db = drizzle({ client });
  const connection = connectionOver(client);
  // The schema the test database is built from already holds the CHECK.
  await db.execute(
    sql.raw(
      `ALTER TABLE case_law_citations DROP CONSTRAINT "${CITATION_RULE_REQUIRES_RESOLVED.constraintName}"`,
    ),
  );
  expect(await constraintState(db)).toBeNull();

  const sourceId = createSafeId<"caseLawSource">();
  await db
    .insert(caseLawSources)
    .values({ id: sourceId, adapterKey: "cz-rule-state", name: "cz" });
  const citing = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id: citing,
    sourceId,
    caseNumber: "1 As 1/2026",
    country: "CZE",
    language: "cs",
    court: "Test court",
  });
  const rows = (
    [
      [
        CITATION_RESOLUTION_STATUS.RESOLVED,
        CITATION_RESOLUTION_RULE.UNIQUE_KEY,
      ],
      [CITATION_RESOLUTION_STATUS.PENDING, CITATION_RESOLUTION_RULE.UNIQUE_KEY],
      [
        CITATION_RESOLUTION_STATUS.UNMATCHED,
        CITATION_RESOLUTION_RULE.DECISION_DATE,
      ],
      [CITATION_RESOLUTION_STATUS.AMBIGUOUS, null],
    ] as const
  ).map(([resolutionStatus, resolutionRuleId], index) => ({
    id: createSafeId<"caseLawCitation">(),
    citingDecisionId: citing,
    citationText: `sp. zn. ${index + 1} As 2/2026`,
    resolutionStatus,
    resolutionRuleId,
  }));
  await db.insert(caseLawCitations).values(rows);

  expect(await REPAIR.readCompletion(connection)).toMatchObject({
    type: "incomplete",
  });
  expect(
    await REPAIR.repair(connection, createUngatedTableGateForTests(connection)),
  ).toEqual({ type: "complete" });

  const stored = await db
    .select({
      id: caseLawCitations.id,
      status: caseLawCitations.resolutionStatus,
      rule: caseLawCitations.resolutionRuleId,
    })
    .from(caseLawCitations)
    .where(eq(caseLawCitations.citingDecisionId, citing));
  // A resolved row keeps its rule; every other loses the one it carried.
  expect(
    new Map(stored.map(({ id, status, rule }) => [id, { status, rule }])),
  ).toEqual(
    new Map(
      rows.map(({ id, resolutionStatus, resolutionRuleId }) => [
        id,
        {
          status: resolutionStatus,
          rule:
            resolutionStatus === CITATION_RESOLUTION_STATUS.RESOLVED
              ? resolutionRuleId
              : null,
        },
      ]),
    ),
  );
  expect(
    (
      await db
        .select({ counts: systemAuditRuns.counts })
        .from(systemAuditRuns)
        .where(eq(systemAuditRuns.actor, "system:case-law-citation-rule-clear"))
    ).map(({ counts }) => counts),
  ).toEqual([{ clearedRules: 2 }]);
  expect(await constraintState(db)).toEqual({ isValidated: true });
  expect(await REPAIR.readCompletion(connection)).toEqual({ type: "complete" });

  // Fixed point: a second run changes nothing and records nothing.
  expect(
    await REPAIR.repair(connection, createUngatedTableGateForTests(connection)),
  ).toEqual({ type: "complete" });
  expect(
    await db
      .select({ id: systemAuditRuns.id })
      .from(systemAuditRuns)
      .where(eq(systemAuditRuns.actor, "system:case-law-citation-rule-clear")),
  ).toHaveLength(1);
  await client.close();
});
