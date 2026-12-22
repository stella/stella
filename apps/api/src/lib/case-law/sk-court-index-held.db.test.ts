import { afterAll, beforeAll, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import { authRelationsPart } from "@/api/db/auth-schema";
import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawDecisionAliases,
  caseLawDecisions,
  caseLawSources,
  relations,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import { readSkCourtIndexHeldDecisions } from "@/api/lib/case-law/sk-court-index-held";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const COURT = "Najvyšší správny súd SR";
const ECLI = "ECLI:SK:NSSSR:2024:9600000001.1";

let client: Awaited<ReturnType<typeof createTestPglite>>;
beforeAll(async () => {
  client = await createTestPglite();
});
afterAll(async () => {
  await client.close();
});

test("reads the court's decisions and any holder of a stated ECLI", async () => {
  const db = drizzle({
    client,
    relations: { ...relations, ...authRelationsPart },
  });
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `held-${sourceId}`,
    name: "Held fixture",
  });
  const row = (values: {
    caseNumber: string;
    court: string;
    ecli?: string;
    metadata?: Record<string, unknown>;
  }) => ({
    id: createSafeId<"caseLawDecision">(),
    sourceId,
    country: "SVK",
    language: "sk",
    decisionDate: "2024-02-29",
    metadata: {},
    ...values,
  });
  const own = row({
    caseNumber: "7Ssk/1/2024",
    court: COURT,
    metadata: { identifikacneCislo: "9600000001" },
  });
  const otherCourt = row({
    caseNumber: "7Ssk/2/2024",
    court: "Krajský súd A",
    ecli: ECLI,
  });
  const retired = row({ caseNumber: "7Ssk/4/2024", court: COURT });
  await db
    .insert(caseLawDecisions)
    .values([
      own,
      otherCourt,
      row({ caseNumber: "1S/3/2024", court: "Krajský súd A" }),
      retired,
    ]);
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: retired.id,
    canonicalDecisionId: own.id,
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
  });

  const held = await db.transaction(
    async (tx) =>
      await readSkCourtIndexHeldDecisions(testTransaction(tx), [ECLI]),
  );
  expect(held.toSorted((a, b) => (a.docket < b.docket ? -1 : 1))).toEqual([
    {
      id: own.id,
      ecli: null,
      docket: "7Ssk/1/2024",
      fileNumber: "9600000001",
      decisionDate: "2024-02-29",
    },
    {
      id: otherCourt.id,
      ecli: ECLI,
      docket: "7Ssk/2/2024",
      fileNumber: null,
      decisionDate: "2024-02-29",
    },
  ]);
});
