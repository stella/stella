import { afterAll, beforeAll, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import { ADAPTER_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";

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
import type { SkCourtIndexEntry } from "@/api/lib/legal-search/sk-collection-enrichment";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

const COURT = "Najvyšší správny súd SR";
/** Past the bind limit of one statement (65,535). */
const LISTED = 65_600;

const ecliOf = (index: number) =>
  `ECLI:SK:NSSSR:2024:${9_600_000_000 + index}.1`;

/** Identified entries; only the first is read in full. */
const entries: SkCourtIndexEntry[] = Array.from(
  { length: LISTED },
  (_, index) =>
    index === 0
      ? {
          status: "read",
          record: {
            ecli: ecliOf(1),
            docket: "7Ssk/1/2024",
            fileNumber: "9600000001",
            decisionDate: "2024-02-29",
            panel: "7Ssk",
            form: "A",
            outcome: "A",
            originCourt: null,
            originDocket: null,
            keywords: { source: "court-index", values: [] },
            issuedUnder: null,
            substantiveProvisions: null,
            proceduralProvisions: null,
            citedCases: [],
            collection: { status: "not-published" },
            constitutionalReview: { status: "not-stated" },
            legalSentences: [],
            separateOpinion: "not-stated",
            chamber: "ordinary",
          },
        }
      : { status: "unreadable", ecli: ecliOf(index + 1), fields: ["A"] },
);

let client: Awaited<ReturnType<typeof createTestPglite>>;
beforeAll(async () => {
  client = await createTestPglite();
});
afterAll(async () => {
  await client.close();
});

test("keeps listed decisions with their source, whatever the index's size", async () => {
  const db = drizzle({
    client,
    relations: { ...relations, ...authRelationsPart },
  });
  const portal = createSafeId<"caseLawSource">();
  const other = createSafeId<"caseLawSource">();
  const otherKey = `held-${other}`;
  await db.insert(caseLawSources).values([
    { id: portal, adapterKey: ADAPTER_KEYS.SK_COURTS, name: "Portal fixture" },
    { id: other, adapterKey: otherKey, name: "Other fixture" },
  ]);
  const row = (values: {
    caseNumber: string;
    court: string;
    sourceId?: typeof portal;
    ecli?: string;
    metadata?: Record<string, unknown>;
  }) => ({
    id: createSafeId<"caseLawDecision">(),
    sourceId: portal,
    country: "SVK",
    language: "sk",
    decisionDate: "2024-02-29",
    metadata: {},
    ...values,
  });
  const listedFile = { identifikacneCislo: "9600000001" };
  const sibling = row({
    caseNumber: "7Ssk/1/2024",
    court: COURT,
    metadata: listedFile,
  });
  const otherCourt = row({
    caseNumber: "7Ssk/2/2024",
    court: "Krajský súd A",
    ecli: ecliOf(LISTED),
  });
  const elsewhere = row({
    caseNumber: "7Ssk/3/2024",
    court: COURT,
    sourceId: other,
    ecli: ecliOf(1),
  });
  const retired = row({
    caseNumber: "7Ssk/4/2024",
    court: COURT,
    ecli: ecliOf(4),
  });
  await db.insert(caseLawDecisions).values([
    sibling,
    otherCourt,
    elsewhere,
    retired,
    // The court's own, but neither its ECLI nor its file is listed.
    row({ caseNumber: "7Ssk/5/2024", court: COURT }),
    // A listed file number that only another source states.
    row({
      caseNumber: "7Ssk/6/2024",
      court: COURT,
      sourceId: other,
      metadata: listedFile,
    }),
  ]);
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: retired.id,
    canonicalDecisionId: sibling.id,
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
  });

  const held = await db.transaction(
    async (tx) =>
      await readSkCourtIndexHeldDecisions(testTransaction(tx), entries),
  );
  expect(held.toSorted((a, b) => (a.docket < b.docket ? -1 : 1))).toEqual([
    {
      id: sibling.id,
      adapterKey: ADAPTER_KEYS.SK_COURTS,
      ecli: null,
      docket: "7Ssk/1/2024",
      fileNumber: "9600000001",
      decisionDate: "2024-02-29",
    },
    {
      id: otherCourt.id,
      adapterKey: ADAPTER_KEYS.SK_COURTS,
      ecli: ecliOf(LISTED),
      docket: "7Ssk/2/2024",
      fileNumber: null,
      decisionDate: "2024-02-29",
    },
    {
      id: elsewhere.id,
      adapterKey: otherKey,
      ecli: ecliOf(1),
      docket: "7Ssk/3/2024",
      fileNumber: null,
      decisionDate: "2024-02-29",
    },
  ]);
});
