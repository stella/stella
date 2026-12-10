import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import {
  caseLawCitations,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import { drainCitationArrivals } from "@/api/handlers/case-law/citation-arrivals";
import { citationKeyOf } from "@/api/handlers/case-law/ingestion/citation-extractor";
import { runDecisionIdentifierBackfill } from "@/api/handlers/case-law/ingestion/decision-identifier-backfill";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  CITATION_RESOLUTION_RULE,
  CITATION_RESOLUTION_STATUS,
} from "@/api/lib/case-law/citation-resolution-status";
import type { CaseLawRootHandle } from "@/api/lib/case-law/maintenance-lane";
import { citationFixtureKeyOf } from "@/api/tests/helpers/citation-fixtures";
import { createTestPglite } from "@/api/tests/pglite-test-db";

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const sourceId = createSafeId<"caseLawSource">();
const citingId = createSafeId<"caseLawDecision">();

// A structural adapter across Drizzle drivers, as the backfill's own test uses.
// oxlint-disable-next-line typescript/no-unsafe-type-assertion
const rootDb = () => db as unknown as CaseLawRootHandle;

const decision = (id: SafeId<"caseLawDecision">, caseNumber: string) => ({
  id,
  sourceId,
  caseNumber,
  citationKey: citationKeyOf(caseNumber),
  court: "Ústavní soud",
  country: "CZE",
  language: "cs",
  decisionDate: "2011-06-16",
  slug: `reopen-${id}`,
  languageGroupKey: `reopen-${id}`,
  metadata: {},
});

const respelledHolder = createSafeId<"caseLawDecision">();
const unidentifiedHolder = createSafeId<"caseLawDecision">();
const aliasHolder = createSafeId<"caseLawDecision">();
const respelledCitation = createSafeId<"caseLawCitation">();
const unidentifiedCitation = createSafeId<"caseLawCitation">();
const aliasCitation = createSafeId<"caseLawCitation">();
const aliasLinkedCitation = createSafeId<"caseLawCitation">();

const attemptedAt = new Date("2026-11-01T10:00:00.000Z");

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: `identifier-reopen-${Bun.randomUUIDv7().slice(0, 16)}`,
    name: "Identifier reopen test",
  });
  await db.insert(caseLawDecisions).values([
    {
      ...decision(citingId, "III.ÚS 2780/25"),
      decisionDate: "2026-10-22",
    },
    decision(respelledHolder, "I.ÚS 3622/10"),
    decision(unidentifiedHolder, "IV.ÚS 137/05"),
    {
      ...decision(aliasHolder, "II.ÚS 2929/18"),
      metadata: { additionalCaseNumbers: ["II.ÚS 7/18"] },
    },
  ]);
  // The docket stored in another spelling of one identity.
  await db.insert(caseLawDecisionIdentifiers).values({
    decisionId: respelledHolder,
    type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    value: "I. ÚS 3622/10",
    normalizedValue: citationKeyOf("I.ÚS 3622/10") ?? "",
  });
  await db.insert(caseLawCitations).values([
    {
      id: respelledCitation,
      citingDecisionId: citingId,
      citationText: "I. ÚS 3622/10",
      citationKey: citationFixtureKeyOf("I. ÚS 3622/10"),
      citedDecisionId: respelledHolder,
      resolutionStatus: CITATION_RESOLUTION_STATUS.RESOLVED,
      resolutionAttemptedAt: attemptedAt,
    },
    {
      id: unidentifiedCitation,
      citingDecisionId: citingId,
      citationText: "IV. ÚS 137/05",
      citationKey: citationFixtureKeyOf("IV. ÚS 137/05"),
      citedDecisionId: unidentifiedHolder,
      resolutionStatus: CITATION_RESOLUTION_STATUS.RESOLVED,
      resolutionAttemptedAt: attemptedAt,
    },
    {
      id: aliasCitation,
      citingDecisionId: citingId,
      citationText: "II. ÚS 7/18",
      citationKey: citationFixtureKeyOf("II. ÚS 7/18"),
      resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED,
      resolutionAttemptedAt: attemptedAt,
    },
    // The same docket, linked earlier and naming the rule that linked it.
    {
      id: aliasLinkedCitation,
      citingDecisionId: citingId,
      citationText: "sp. zn. II. ÚS 7/18",
      citationKey: citationFixtureKeyOf("II. ÚS 7/18"),
      citedDecisionId: aliasHolder,
      resolutionStatus: CITATION_RESOLUTION_STATUS.RESOLVED,
      resolutionRuleId: CITATION_RESOLUTION_RULE.UNIQUE_KEY,
      resolutionAttemptedAt: attemptedAt,
    },
  ]);
  await runDecisionIdentifierBackfill(rootDb(), { batchSize: 10 });
});

afterAll(async () => {
  await client.close();
});

const rowOf = async (id: SafeId<"caseLawCitation">) =>
  (
    await db
      .select({
        cited: caseLawCitations.citedDecisionId,
        status: caseLawCitations.resolutionStatus,
      })
      .from(caseLawCitations)
      .where(eq(caseLawCitations.id, id))
      .limit(1)
  ).at(0);

test("respelling a stored identifier keeps the links to its decision", async () => {
  expect(await rowOf(respelledCitation)).toEqual({
    cited: respelledHolder,
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
  });
  expect(
    await db
      .select({ value: caseLawDecisionIdentifiers.value })
      .from(caseLawDecisionIdentifiers)
      .where(eq(caseLawDecisionIdentifiers.decisionId, respelledHolder)),
  ).toEqual([{ value: "I.ÚS 3622/10" }]);
});

test("recording the docket a decision already answers under keeps its links", async () => {
  expect(await rowOf(unidentifiedCitation)).toEqual({
    cited: unidentifiedHolder,
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
  });
});

test("a linked citation the identifier reopens keeps its link and drops its rule", async () => {
  expect(
    (
      await db
        .select({
          cited: caseLawCitations.citedDecisionId,
          status: caseLawCitations.resolutionStatus,
          rule: caseLawCitations.resolutionRuleId,
        })
        .from(caseLawCitations)
        .where(eq(caseLawCitations.id, aliasLinkedCitation))
    ).at(0),
  ).toEqual({
    cited: aliasHolder,
    status: CITATION_RESOLUTION_STATUS.PENDING,
    rule: null,
  });
});

// Last: the drain answers the queued identifiers, which the tests above read
// as the pass left them.
test("an identifier a decision did not answer under still reopens its citations", async () => {
  // The pass queues the identifier as an arrival; the citation it left
  // unmatched waits for the drain, which answers it with the new holder.
  expect(await rowOf(aliasCitation)).toEqual({
    cited: null,
    status: CITATION_RESOLUTION_STATUS.UNMATCHED,
  });
  await drainCitationArrivals(db.transaction.bind(db));
  expect(await rowOf(aliasCitation)).toEqual({
    cited: aliasHolder,
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
  });
});
