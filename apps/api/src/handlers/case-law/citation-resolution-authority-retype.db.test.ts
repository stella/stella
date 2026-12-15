import { afterAll, beforeAll, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import { plUokikDecisionIdentifiers } from "@stll/case-law-adapters/pl-uokik";
import {
  ADAPTER_MANIFESTS,
  REFERENCE_NUMBER_SCOPE,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import {
  ADAPTER_KEYS,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";

import {
  caseLawCitations,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import { citationReferenceIdentity } from "@/api/handlers/case-law/citations/decision-references";
import {
  extractCitations,
  normalizeDecisionIdentifierIn,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { citationArrivalsOf } from "@/api/lib/case-law/citation-arrival-queue";
import { runCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import { citingJurisdictionsReaching } from "@/api/lib/case-law/citation-jurisdiction-policy";
import {
  classifyCitationsBeforeWrite,
  reopenCitationsForArrivals,
} from "@/api/lib/case-law/citation-resolution";
import type { UnwrittenCitation } from "@/api/lib/case-law/citation-resolution";
import {
  CITATION_RESOLUTION_RULE,
  CITATION_RESOLUTION_STATUS,
} from "@/api/lib/case-law/citation-resolution-status";
import {
  IDENTIFIER_RETYPES,
  identifierRetypeOutstandingSql,
} from "@/api/lib/case-law/identifier-retypes";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * A competition authority's decision number numbers one decision, so it is a
 * reference number, where an earlier parser stored it as a docket. While the
 * source's rows are re-parsed, a citation of either type still meets a holder
 * of either: no link is lost between the release and the re-parse. The
 * authority numbers decisions and orders in separate series of one shape, so
 * its numbers never name a decision past the time rule.
 *
 * Every number below is synthetic.
 */

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const RETYPE = IDENTIFIER_RETYPES.find(
  ({ adapterKey }) => adapterKey === ADAPTER_KEYS.PL_UOKIK,
)!;
const sourceId = createSafeId<"caseLawSource">();
const citing = createSafeId<"caseLawDecision">();

const base = {
  sourceId,
  court: "Prezes Urzędu Ochrony Konkurencji i Konsumentów",
  country: "POL",
  language: "pl",
  fulltext: "text",
  decisionType: "decyzja",
};

type Written = "before-retype" | "since-retype";

/** A decision with its number as the parser of `written` stores it. */
const storeDecision = async (
  id: SafeId<"caseLawDecision">,
  number: string,
  decisionDate: string,
  written: Written,
) => {
  const identifiers = plUokikDecisionIdentifiers(number).map(({ value }) => ({
    type: written === "since-retype" ? RETYPE.to : RETYPE.from,
    value,
  }));
  await db.insert(caseLawDecisions).values({
    ...base,
    id,
    caseNumber: number,
    caseNumberType:
      written === "since-retype"
        ? DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER
        : DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    decisionDate,
    parserVersion:
      written === "since-retype"
        ? PARSER_VERSIONS[ADAPTER_KEYS.PL_UOKIK]
        : RETYPE.sinceParserVersion - 1,
    sourceDocumentId: id,
    slug: id,
    languageGroupKey: id,
  });
  const rows = identifiers.map((identifier) => ({
    decisionId: id,
    ...identifier,
    normalizedValue: normalizeDecisionIdentifierIn("POL", identifier),
  }));
  await db.insert(caseLawDecisionIdentifiers).values(rows);
  return rows;
};

/** The citing text's one citation, typed as `stored` says it was stored. */
const citationOf = (text: string, stored: "current" | "before-retype") => {
  const [citation] = extractCitations([{ index: 0, text }]);
  if (citation === undefined) {
    throw new Error(`No citation in ${text}`);
  }
  const { citationKey, normalizedValue } = citationReferenceIdentity({
    ...citation,
    citingJurisdiction: "POL",
  });
  return {
    id: createSafeId<"caseLawCitation">(),
    citationText: citation.citationText,
    citationKey,
    identifierType:
      stored === "current" ? citation.identifierType : RETYPE.from,
    normalizedIdentifierValue: normalizedValue,
    citedDecisionTypeHint: citation.citedDecisionTypeHint,
    citedCourtHint: citation.citedCourtHint,
    citedCourtCountry: citation.citedCourtCountry,
    citedSheetNumber: citation.citedSheetNumber,
    citedDecisionDate: citation.citedDecisionDate,
  };
};

const classify = async (citation: UnwrittenCitation) =>
  (
    await runCitationGraphTransaction(
      db.transaction.bind(db),
      async (tx) =>
        await classifyCitationsBeforeWrite(tx, {
          citingDecisionId: citing,
          citations: [citation],
        }),
    )
  ).get(citation.id);

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  await db
    .insert(caseLawSources)
    .values([
      { id: sourceId, adapterKey: ADAPTER_KEYS.PL_UOKIK, name: "authority" },
    ]);
  await storeDecision(citing, "QQK-900/2019", "2019-09-20", "since-retype");
});

afterAll(async () => {
  await client.close();
});

test("a decision number is cited as a reference number", () => {
  expect(
    citationOf("decyzja Prezesa UOKiK nr QQK-901/2019", "current")
      .identifierType,
  ).toBe(DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER);
});

test("a retyped citation meets a holder not yet re-parsed", async () => {
  const holder = createSafeId<"caseLawDecision">();
  await storeDecision(holder, "QQK-902/2019", "2019-05-02", "before-retype");
  expect(
    await classify(
      citationOf("decyzja Prezesa UOKiK nr QQK 902/2019", "current"),
    ),
  ).toEqual({
    citedDecisionId: holder,
    resolutionStatus: CITATION_RESOLUTION_STATUS.RESOLVED,
    resolutionRuleId: CITATION_RESOLUTION_RULE.UNIQUE_KEY,
  });
});

test("a citation stored before the retype meets a re-parsed holder, typed or not", async () => {
  for (const [number, typed] of [
    ["QQK-903/2019", "typed"],
    ["QQK-906/2019", "untyped"],
  ] as const) {
    const holder = createSafeId<"caseLawDecision">();
    await storeDecision(holder, number, "2019-05-03", "since-retype");
    const citation = citationOf(
      `decyzja Prezesa UOKiK nr ${number}`,
      "before-retype",
    );
    expect(
      await classify(
        // A row stored before citations carried a type reads as a docket.
        typed === "untyped"
          ? {
              ...citation,
              identifierType: null,
              normalizedIdentifierValue: null,
            }
          : citation,
      ),
    ).toEqual({
      citedDecisionId: holder,
      resolutionStatus: CITATION_RESOLUTION_STATUS.RESOLVED,
      resolutionRuleId: CITATION_RESOLUTION_RULE.UNIQUE_KEY,
    });
  }
});

test("the retype counts the citations still read as dockets, typed or not, where they reach the authority", async () => {
  const outstanding = async () =>
    (
      await db.execute<{
        holderRowsBelowSince: number;
        citationsAwaitingRetype: number;
      }>(identifierRetypeOutstandingSql(RETYPE))
    ).rows[0]!;
  const before = await outstanding();
  expect(citingJurisdictionsReaching("POL", null)).not.toContain("CZE");
  const czechCiting = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    ...base,
    id: czechCiting,
    country: "CZE",
    language: "cs",
    caseNumber: "1 Qqk 1/2020",
    caseNumberType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    decisionDate: "2020-01-01",
    parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.PL_UOKIK],
    sourceDocumentId: czechCiting,
    slug: czechCiting,
    languageGroupKey: czechCiting,
  });
  const stored = (
    citingDecisionId: SafeId<"caseLawDecision">,
    number: string,
    typed: "typed" | "untyped",
  ) => ({
    ...citationOf(`decyzja Prezesa UOKiK nr ${number}`, "before-retype"),
    // A row stored before citations carried a type reads as a docket.
    ...(typed === "untyped"
      ? { identifierType: null, normalizedIdentifierValue: null }
      : {}),
    citingDecisionId,
    resolutionStatus: CITATION_RESOLUTION_STATUS.PENDING,
  });
  await db
    .insert(caseLawCitations)
    .values([
      stored(citing, "QQK-950/2019", "typed"),
      stored(citing, "QQK 951/2019", "untyped"),
      stored(czechCiting, "QQK-952/2019", "typed"),
    ]);
  expect(await outstanding()).toEqual({
    ...before,
    citationsAwaitingRetype: before.citationsAwaitingRetype + 2,
  });
});

test("the authority numbers each kind apart, so a later decision keeps the time rule", async () => {
  expect(ADAPTER_MANIFESTS[ADAPTER_KEYS.PL_UOKIK].referenceNumberScope).toBe(
    REFERENCE_NUMBER_SCOPE.WITHIN_KIND,
  );
  const later = createSafeId<"caseLawDecision">();
  const laterUnparsed = createSafeId<"caseLawDecision">();
  await storeDecision(later, "QQK-904/2020", "2020-02-04", "since-retype");
  await storeDecision(
    laterUnparsed,
    "QQK-905/2020",
    "2020-02-05",
    "before-retype",
  );
  // "QQK-904/2020" may number an order issued before the citing text as
  // well as the later decision: the number alone does not say which.
  const unmatched = {
    citedDecisionId: null,
    resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED,
    resolutionRuleId: null,
  };
  for (const printed of ["QQK-904/2020", "QQK-905/2020"]) {
    expect(
      await classify(
        citationOf(`decyzja Prezesa UOKiK nr ${printed}`, "current"),
      ),
    ).toEqual(unmatched);
  }
});

test("a later decision's arrival reopens only the citations written after it, of either type", async () => {
  const laterCiting = createSafeId<"caseLawDecision">();
  await storeDecision(
    laterCiting,
    "QQK-910/2021",
    "2021-03-01",
    "since-retype",
  );
  const arriving = createSafeId<"caseLawDecision">();
  const identifiers = await storeDecision(
    arriving,
    "QQK-907/2020",
    "2020-02-04",
    "since-retype",
  );
  const unmatched = (
    citingDecisionId: SafeId<"caseLawDecision">,
    stored: "current" | "before-retype",
  ) => ({
    ...citationOf("decyzja Prezesa UOKiK nr QQK-907/2020", stored),
    citingDecisionId,
    resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED,
  });
  // Written before the decision, the number may name an order of its series.
  const earlier = unmatched(citing, "current");
  const laterTyped = unmatched(laterCiting, "current");
  const laterStoredAsDocket = unmatched(laterCiting, "before-retype");
  await db
    .insert(caseLawCitations)
    .values([earlier, laterTyped, laterStoredAsDocket]);
  const reopened = await runCitationGraphTransaction(
    db.transaction.bind(db),
    async (tx) =>
      await reopenCitationsForArrivals(
        tx,
        citationArrivalsOf({
          decisionId: arriving,
          jurisdiction: "POL",
          decisionDate: "2020-02-04",
          identifiers,
        }),
      ),
  );
  expect([...reopened.citationIds].toSorted()).toEqual(
    [laterTyped.id, laterStoredAsDocket.id].toSorted(),
  );
});
