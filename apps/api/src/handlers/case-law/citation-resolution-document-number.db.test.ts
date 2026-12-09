import { panic } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import {
  ADAPTER_KEYS,
  PARSER_VERSIONS,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import {
  DECISION_IDENTIFIER_TYPES,
  isDecisionDocumentNumberType,
} from "@stll/legal-ast/decision-identifier";

import {
  caseLawCitations,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import { reopenCitationsForDecisionIdentifiers } from "@/api/handlers/case-law/citation-arrivals";
import { citationReferenceIdentity } from "@/api/handlers/case-law/citations/decision-references";
import { czUohsDecisionIdentifiers } from "@/api/handlers/case-law/ingestion/adapters/cz-uohs";
import {
  extractCitations,
  normalizeDecisionIdentifierIn,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { runCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  classifyCitationsBeforeWrite,
  resolveCitationsForDecision,
  settleReopenedCitations,
} from "@/api/lib/case-law/citation-resolution";
import {
  CITATION_RESOLUTION_RULE,
  CITATION_RESOLUTION_STATUS,
} from "@/api/lib/case-law/citation-resolution-status";
import { reopenCitationsResolvedTo } from "@/api/lib/case-law/citation-resolution-transitions";
import {
  IDENTIFIER_RETYPES,
  identifierRetypeOutstandingSql,
  retypeLinkedTypes,
  retypeLinkedTypesSql,
} from "@/api/lib/case-law/identifier-retypes";
import { createTestPglite } from "@/api/tests/pglite-test-db";

/**
 * A reference number names one issued document, so a citation naming it whole
 * names that document even when the document is dated after the citing text:
 * a first-instance decision's legal-force stamp, added once its appeal is
 * decided, names the appeal decision. The file number names the proceeding
 * and every decision in it, so a file number held only by a later decision of
 * the file stays unlinked.
 *
 * Every number below is synthetic. The citing side is read by the extractor
 * and keyed as ingestion keys it; the holders store the identifiers the
 * authority's adapter emits.
 *
 * Mutation: with the later-holder arm removed from the resolver, the two
 * document-number cases fail and the file-number cases still pass.
 */

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;

const sourceId = createSafeId<"caseLawSource">();
const citing = createSafeId<"caseLawDecision">();

const RETYPE =
  IDENTIFIER_RETYPES.find(
    ({ adapterKey }) => adapterKey === ADAPTER_KEYS.CZ_UOHS,
  ) ?? panic("the ÚOHS retype is declared");

const base = {
  sourceId,
  court: "Úřad pro ochranu hospodářské soutěže",
  country: "CZE",
  language: "cs",
  fulltext: "text",
  decisionType: "rozhodnutí",
};

type AuthorityRecord = { spisová_značka: string; číslo_jednací: string };

/** A decision with the identifiers the authority's adapter emits for it. */
const storeDecision = async (
  id: SafeId<"caseLawDecision">,
  record: AuthorityRecord,
  decisionDate: string,
) => {
  const identifiers = czUohsDecisionIdentifiers(record);
  await db.insert(caseLawDecisions).values({
    ...base,
    id,
    caseNumber: identifiers[0].value,
    decisionDate,
    parserVersion: PARSER_VERSIONS[ADAPTER_KEYS.CZ_UOHS],
    sourceDocumentId: id,
    slug: id,
    languageGroupKey: id,
  });
  const rows = identifiers.map((identifier) => ({
    decisionId: id,
    type: identifier.type,
    value: identifier.value,
    normalizedValue: normalizeDecisionIdentifierIn("CZE", identifier),
  }));
  await db.insert(caseLawDecisionIdentifiers).values(rows);
  return rows;
};

/** The citing text's citations, in the columns the pipeline writes. */
const citationsOf = (text: string) =>
  extractCitations([{ index: 0, text }]).map((citation) => {
    const { citationKey, normalizedValue } = citationReferenceIdentity({
      ...citation,
      citingJurisdiction: "CZE",
    });
    return {
      id: createSafeId<"caseLawCitation">(),
      citationText: citation.citationText,
      citationKey,
      identifierType: citation.identifierType,
      normalizedIdentifierValue: normalizedValue,
      citedDecisionTypeHint: citation.citedDecisionTypeHint,
      citedCourtHint: citation.citedCourtHint,
      citedCourtCountry: citation.citedCourtCountry,
      citedSheetNumber: citation.citedSheetNumber,
      citedDecisionDate: citation.citedDecisionDate,
    };
  });

/**
 * A decision as the parser before the retype stored it: its reference number
 * under the file-number type, beside the file number.
 */
const storePreRetypeDecision = async (
  id: SafeId<"caseLawDecision">,
  record: AuthorityRecord,
  decisionDate: string,
) => {
  const identifiers = czUohsDecisionIdentifiers(record).map(({ value }) => ({
    type: RETYPE.from,
    value,
  }));
  await db.insert(caseLawDecisions).values({
    ...base,
    id,
    caseNumber: identifiers[0]?.value ?? "missing",
    decisionDate,
    parserVersion: RETYPE.sinceParserVersion - 1,
    sourceDocumentId: id,
    slug: id,
    languageGroupKey: id,
  });
  await db.insert(caseLawDecisionIdentifiers).values(
    identifiers.map((identifier) => ({
      decisionId: id,
      ...identifier,
      normalizedValue: normalizeDecisionIdentifierIn("CZE", identifier),
    })),
  );
};

/** Store a holder of `record` and settle what its arrival reopens. */
const arrive = async (
  id: SafeId<"caseLawDecision">,
  record: AuthorityRecord,
  decisionDate: string,
) => {
  const rows = await storeDecision(id, record, decisionDate);
  return await runCitationGraphTransaction(
    db.transaction.bind(db),
    async (tx) => {
      const reopened = await reopenCitationsForDecisionIdentifiers(tx, {
        identifiers: rows.map(({ type, normalizedValue }) => ({
          type,
          normalizedValue,
        })),
        decisionId: id,
        jurisdiction: "CZE",
        decisionDate,
      });
      await settleReopenedCitations(tx, [reopened]);
      return reopened.citationIds;
    },
  );
};

const outcomeOf = async (id: SafeId<"caseLawCitation">) =>
  (
    await db
      .select({
        cited: caseLawCitations.citedDecisionId,
        status: caseLawCitations.resolutionStatus,
        rule: caseLawCitations.resolutionRuleId,
      })
      .from(caseLawCitations)
      .where(eq(caseLawCitations.id, id))
  ).at(0);

const APPEAL = {
  spisová_značka: "R0901/2019/VZ",
  číslo_jednací: "R0901/2019/VZ-00301/2020/310/ABc",
};
const LATER_BARE = {
  spisová_značka: "S0902/2019/VZ",
  číslo_jednací: "00402/2020/541",
};
const LATER_OF_FILE = {
  spisová_značka: "S0903/2019/VZ",
  číslo_jednací: "S0903/2019/VZ-00503/2020/542/DEf",
};

const CITING_TEXT = [
  "Toto rozhodnutí nabylo právní moci ve spojení s rozhodnutím předsedy",
  "Úřadu č. j. ÚOHS-R0901/2019/VZ-00301/2020/310/ABc.",
  "Úřad pro ochranu hospodářské soutěže vydal rozhodnutí č. j.",
  "ÚOHS-00402/2020/541.",
  "Řízení vede pod sp. zn. ÚOHS-S0903/2019/VZ.",
].join(" ");

const appeal = createSafeId<"caseLawDecision">();
const laterBare = createSafeId<"caseLawDecision">();
const laterOfFile = createSafeId<"caseLawDecision">();

beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  await db
    .insert(caseLawSources)
    .values([{ id: sourceId, adapterKey: "cz-uohs", name: "authority" }]);
  await storeDecision(
    citing,
    { spisová_značka: "S0900/2019/VZ", číslo_jednací: "28000/2019/541" },
    "2019-09-20",
  );
  await storeDecision(appeal, APPEAL, "2020-01-11");
  await storeDecision(laterBare, LATER_BARE, "2020-02-03");
  await storeDecision(laterOfFile, LATER_OF_FILE, "2020-03-04");
});

afterAll(async () => {
  await client.close();
});

test("a whole reference number names its later document; a file number does not", async () => {
  const citations = citationsOf(CITING_TEXT);
  expect(
    Object.fromEntries(
      citations.map(({ citationText, identifierType }) => [
        citationText,
        identifierType,
      ]),
    ),
  ).toEqual({
    "ÚOHS-R0901/2019/VZ-00301/2020/310/ABc":
      DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER,
    "ÚOHS-00402/2020/541": DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER,
    "ÚOHS-S0903/2019/VZ": DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER,
  });

  const classified = await runCitationGraphTransaction(
    db.transaction.bind(db),
    async (tx) =>
      await classifyCitationsBeforeWrite(tx, {
        citingDecisionId: citing,
        citations,
      }),
  );
  const outcome = (printed: string) =>
    classified.get(
      citations.find(({ citationText }) => citationText === printed)?.id ??
        "missing",
    );

  expect(outcome("ÚOHS-R0901/2019/VZ-00301/2020/310/ABc")).toEqual({
    citedDecisionId: appeal,
    resolutionStatus: CITATION_RESOLUTION_STATUS.RESOLVED,
    resolutionRuleId: CITATION_RESOLUTION_RULE.ORDER_EXEMPT_DOCUMENT_NUMBER,
  });
  // A bare reference number, printed without its file number, is the same
  // kind of identifier.
  expect(outcome("ÚOHS-00402/2020/541")).toEqual({
    citedDecisionId: laterBare,
    resolutionStatus: CITATION_RESOLUTION_STATUS.RESOLVED,
    resolutionRuleId: CITATION_RESOLUTION_RULE.ORDER_EXEMPT_DOCUMENT_NUMBER,
  });
  // The file number names every decision of the proceeding, and the only one
  // held is dated after the citing text: no link.
  expect(outcome("ÚOHS-S0903/2019/VZ")).toEqual({
    citedDecisionId: null,
    resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED,
    resolutionRuleId: null,
  });
});

test("a later document arriving answers the reference number waiting for it", async () => {
  const waiting = createSafeId<"caseLawCitation">();
  const later = createSafeId<"caseLawDecision">();
  const record = {
    spisová_značka: "R0904/2019/VZ",
    číslo_jednací: "R0904/2019/VZ-00604/2020/310/GHi",
  };
  const [citation] = citationsOf(
    "rozhodnutím předsedy Úřadu č. j. ÚOHS-R0904/2019/VZ-00604/2020/310/GHi",
  );
  expect(citation?.identifierType).toBe(
    DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER,
  );
  await db.insert(caseLawCitations).values({
    ...citation!,
    id: waiting,
    citingDecisionId: citing,
    resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED,
  });

  expect(await arrive(later, record, "2020-05-06")).toEqual([waiting]);
  expect(await outcomeOf(waiting)).toEqual({
    cited: later,
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
    rule: CITATION_RESOLUTION_RULE.ORDER_EXEMPT_DOCUMENT_NUMBER,
  });
});

test("a second holder arriving contests a link the exemption made; an earlier one takes it", async () => {
  const waiting = createSafeId<"caseLawCitation">();
  const first = createSafeId<"caseLawDecision">();
  const second = createSafeId<"caseLawDecision">();
  const earlier = createSafeId<"caseLawDecision">();
  const record = {
    spisová_značka: "R0905/2019/VZ",
    číslo_jednací: "R0905/2019/VZ-00705/2020/310/JKl",
  };
  const [citation] = citationsOf(
    "rozhodnutím předsedy Úřadu č. j. ÚOHS-R0905/2019/VZ-00705/2020/310/JKl",
  );
  await db.insert(caseLawCitations).values({
    ...citation!,
    id: waiting,
    citingDecisionId: citing,
    resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED,
  });

  await arrive(first, record, "2020-06-01");
  expect(await outcomeOf(waiting)).toEqual({
    cited: first,
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
    rule: CITATION_RESOLUTION_RULE.ORDER_EXEMPT_DOCUMENT_NUMBER,
  });

  // A second later holder of the whole number: the exemption needs exactly one.
  expect(await arrive(second, record, "2020-07-01")).toEqual([waiting]);
  expect(await outcomeOf(waiting)).toEqual({
    cited: null,
    status: CITATION_RESOLUTION_STATUS.AMBIGUOUS,
    rule: null,
  });

  // A holder the time rule admits answers it without the exemption.
  expect(await arrive(earlier, record, "2019-08-01")).toEqual([waiting]);
  expect(await outcomeOf(waiting)).toEqual({
    cited: earlier,
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
    rule: CITATION_RESOLUTION_RULE.UNIQUE_KEY,
  });
});

test("a retyped citation keeps its link to a holder its source has not re-parsed", async () => {
  const citingOwn = createSafeId<"caseLawDecision">();
  const stored = createSafeId<"caseLawDecision">();
  const linked = createSafeId<"caseLawCitation">();
  const record = {
    spisová_značka: "S0906/2019/VZ",
    číslo_jednací: "S0906/2019/VZ-00806/2019/520/MNo",
  };
  await storeDecision(
    citingOwn,
    { spisová_značka: "R0907/2019/VZ", číslo_jednací: "29000/2019/321" },
    "2019-10-01",
  );
  await storePreRetypeDecision(stored, record, "2019-06-01");
  const [citation] = citationsOf(
    "Úřad pro ochranu hospodářské soutěže rozhodl rozhodnutím č. j. ÚOHS-S0906/2019/VZ-00806/2019/520/MNo",
  );
  expect(citation?.identifierType).toBe(
    DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER,
  );
  // The row as the reconciliation leaves it: retyped from its text, its
  // outcome cleared for the walk to settle again.
  await db.insert(caseLawCitations).values({
    ...citation!,
    id: linked,
    citingDecisionId: citingOwn,
    resolutionStatus: CITATION_RESOLUTION_STATUS.PENDING,
  });
  await runCitationGraphTransaction(
    db.transaction.bind(db),
    async (tx) => await resolveCitationsForDecision(tx, citingOwn),
  );
  expect(await outcomeOf(linked)).toEqual({
    cited: stored,
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
    rule: CITATION_RESOLUTION_RULE.UNIQUE_KEY,
  });

  // A later decision not re-parsed yet: its whole reference number, stored
  // under the old type, still names it past the time rule; its file number,
  // which names the proceeding, does not.
  const later = createSafeId<"caseLawDecision">();
  await storePreRetypeDecision(
    later,
    {
      spisová_značka: "R0908/2019/VZ",
      číslo_jednací: "R0908/2019/VZ-01008/2020/310/OPq",
    },
    "2020-02-02",
  );
  const citations = citationsOf(
    "rozhodnutím předsedy Úřadu č. j. ÚOHS-R0908/2019/VZ-01008/2020/310/OPq, sp. zn. ÚOHS-R0908/2019/VZ",
  );
  const classified = await runCitationGraphTransaction(
    db.transaction.bind(db),
    async (tx) =>
      await classifyCitationsBeforeWrite(tx, {
        citingDecisionId: citingOwn,
        citations,
      }),
  );
  expect(
    Object.fromEntries(
      citations.map(({ id, citationText, identifierType }) => [
        citationText,
        { identifierType, ...classified.get(id) },
      ]),
    ),
  ).toEqual({
    "ÚOHS-R0908/2019/VZ-01008/2020/310/OPq": {
      identifierType: DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER,
      citedDecisionId: later,
      resolutionStatus: CITATION_RESOLUTION_STATUS.RESOLVED,
      resolutionRuleId: CITATION_RESOLUTION_RULE.ORDER_EXEMPT_DOCUMENT_NUMBER,
    },
    "ÚOHS-R0908/2019/VZ": {
      identifierType: DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER,
      citedDecisionId: null,
      resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED,
      resolutionRuleId: null,
    },
  });
});

test("re-parsing a holder keeps both a retyped and a not yet retyped citation of it", async () => {
  const citingOwn = createSafeId<"caseLawDecision">();
  const holder = createSafeId<"caseLawDecision">();
  const retyped = createSafeId<"caseLawCitation">();
  const notYetRetyped = createSafeId<"caseLawCitation">();
  const record = {
    spisová_značka: "S0909/2019/VZ",
    číslo_jednací: "S0909/2019/VZ-00909/2019/520/RSt",
  };
  await storeDecision(
    citingOwn,
    { spisová_značka: "R0910/2019/VZ", číslo_jednací: "29100/2019/321" },
    "2019-10-02",
  );
  await storePreRetypeDecision(holder, record, "2019-06-02");
  const [citation] = citationsOf(
    "Úřad pro ochranu hospodářské soutěže rozhodl rozhodnutím č. j. ÚOHS-S0909/2019/VZ-00909/2019/520/RSt",
  );
  // One row as extracted now; one as stored before the retype, with the
  // same reference number under the old type.
  await db.insert(caseLawCitations).values([
    {
      ...citation!,
      id: retyped,
      citingDecisionId: citingOwn,
      resolutionStatus: CITATION_RESOLUTION_STATUS.PENDING,
    },
    {
      ...citation!,
      id: notYetRetyped,
      identifierType: RETYPE.from,
      citingDecisionId: citingOwn,
      resolutionStatus: CITATION_RESOLUTION_STATUS.PENDING,
    },
  ]);
  await runCitationGraphTransaction(
    db.transaction.bind(db),
    async (tx) => await resolveCitationsForDecision(tx, citingOwn),
  );
  const linked = {
    cited: holder,
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
    rule: CITATION_RESOLUTION_RULE.UNIQUE_KEY,
  };
  expect(await outcomeOf(retyped)).toEqual(linked);
  expect(await outcomeOf(notYetRetyped)).toEqual(linked);

  // The source re-parses the holder: its reference number moves to the new
  // type and its stamp to the parser that writes it. The rewrite reopens
  // what was resolved to it, as the pipeline does.
  await db
    .delete(caseLawDecisionIdentifiers)
    .where(eq(caseLawDecisionIdentifiers.decisionId, holder));
  await db.insert(caseLawDecisionIdentifiers).values(
    czUohsDecisionIdentifiers(record).map((identifier) => ({
      decisionId: holder,
      ...identifier,
      normalizedValue: normalizeDecisionIdentifierIn("CZE", identifier),
    })),
  );
  await db
    .update(caseLawDecisions)
    .set({ parserVersion: RETYPE.sinceParserVersion })
    .where(eq(caseLawDecisions.id, holder));
  await runCitationGraphTransaction(db.transaction.bind(db), async (tx) => {
    const reopened = await reopenCitationsResolvedTo(tx, [holder], {
      reason: "identity-moved",
      recordReopened: () => undefined,
    });
    expect(reopened.citationIds.toSorted()).toEqual(
      [retyped, notYetRetyped].toSorted(),
    );
    await settleReopenedCitations(tx, [reopened]);
  });
  expect(await outcomeOf(retyped)).toEqual(linked);
  expect(await outcomeOf(notYetRetyped)).toEqual(linked);
});

test("a holder of the new type arriving contests a link to a holder not yet re-parsed", async () => {
  const citingOwn = createSafeId<"caseLawDecision">();
  const stored = createSafeId<"caseLawDecision">();
  const arriving = createSafeId<"caseLawDecision">();
  const linked = createSafeId<"caseLawCitation">();
  const record = {
    spisová_značka: "S0911/2019/VZ",
    číslo_jednací: "S0911/2019/VZ-01111/2019/520/TUv",
  };
  await storeDecision(
    citingOwn,
    { spisová_značka: "R0912/2019/VZ", číslo_jednací: "29200/2019/321" },
    "2019-10-03",
  );
  await storePreRetypeDecision(stored, record, "2019-06-03");
  const [citation] = citationsOf(
    "Úřad pro ochranu hospodářské soutěže rozhodl rozhodnutím č. j. ÚOHS-S0911/2019/VZ-01111/2019/520/TUv",
  );
  await db.insert(caseLawCitations).values({
    ...citation!,
    id: linked,
    citingDecisionId: citingOwn,
    resolutionStatus: CITATION_RESOLUTION_STATUS.PENDING,
  });
  await runCitationGraphTransaction(
    db.transaction.bind(db),
    async (tx) => await resolveCitationsForDecision(tx, citingOwn),
  );
  expect((await outcomeOf(linked))?.cited).toBe(stored);

  // A second decision holding the same whole number, stored by the new
  // parser: the number no longer names one decision.
  expect(await arrive(arriving, record, "2019-06-04")).toEqual([linked]);
  expect(await outcomeOf(linked)).toEqual({
    cited: null,
    status: CITATION_RESOLUTION_STATUS.AMBIGUOUS,
    rule: null,
  });
});

test("a later holder arriving with its number under the old type answers a reference number", async () => {
  const citingOwn = createSafeId<"caseLawDecision">();
  const later = createSafeId<"caseLawDecision">();
  const waiting = createSafeId<"caseLawCitation">();
  const record = {
    spisová_značka: "R0913/2019/VZ",
    číslo_jednací: "R0913/2019/VZ-01313/2020/310/WXy",
  };
  await storeDecision(
    citingOwn,
    { spisová_značka: "S0914/2019/VZ", číslo_jednací: "29300/2019/521" },
    "2019-10-04",
  );
  const [citation] = citationsOf(
    "rozhodnutím předsedy Úřadu č. j. ÚOHS-R0913/2019/VZ-01313/2020/310/WXy",
  );
  await db.insert(caseLawCitations).values({
    ...citation!,
    id: waiting,
    citingDecisionId: citingOwn,
    resolutionStatus: CITATION_RESOLUTION_STATUS.UNMATCHED,
  });

  // Written by a parser from before the retype, dated after the citing text.
  await storePreRetypeDecision(later, record, "2020-03-03");
  const rows = await db
    .select({
      type: caseLawDecisionIdentifiers.type,
      normalizedValue: caseLawDecisionIdentifiers.normalizedValue,
    })
    .from(caseLawDecisionIdentifiers)
    .where(eq(caseLawDecisionIdentifiers.decisionId, later));
  await runCitationGraphTransaction(db.transaction.bind(db), async (tx) => {
    const reopened = await reopenCitationsForDecisionIdentifiers(tx, {
      identifiers: rows,
      decisionId: later,
      jurisdiction: "CZE",
      decisionDate: "2020-03-03",
    });
    expect(reopened.citationIds).toEqual([waiting]);
    await settleReopenedCitations(tx, [reopened]);
  });
  expect(await outcomeOf(waiting)).toEqual({
    cited: later,
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
    rule: CITATION_RESOLUTION_RULE.ORDER_EXEMPT_DOCUMENT_NUMBER,
  });
});

test("a second later holder under the old type contests a link the exemption made", async () => {
  const citingOwn = createSafeId<"caseLawDecision">();
  const first = createSafeId<"caseLawDecision">();
  const second = createSafeId<"caseLawDecision">();
  const linked = createSafeId<"caseLawCitation">();
  const record = {
    spisová_značka: "R0916/2019/VZ",
    číslo_jednací: "R0916/2019/VZ-01616/2020/310/ZAb",
  };
  await storeDecision(
    citingOwn,
    { spisová_značka: "S0917/2019/VZ", číslo_jednací: "29500/2019/521" },
    "2019-10-06",
  );
  await storeDecision(first, record, "2020-02-06");
  const [citation] = citationsOf(
    "rozhodnutím předsedy Úřadu č. j. ÚOHS-R0916/2019/VZ-01616/2020/310/ZAb",
  );
  await db.insert(caseLawCitations).values({
    ...citation!,
    id: linked,
    citingDecisionId: citingOwn,
    resolutionStatus: CITATION_RESOLUTION_STATUS.PENDING,
  });
  await runCitationGraphTransaction(
    db.transaction.bind(db),
    async (tx) => await resolveCitationsForDecision(tx, citingOwn),
  );
  expect(await outcomeOf(linked)).toEqual({
    cited: first,
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
    rule: CITATION_RESOLUTION_RULE.ORDER_EXEMPT_DOCUMENT_NUMBER,
  });

  // A second decision with the same whole number, written before the
  // retype and also dated after the citing text: the number no longer
  // names one decision.
  await storePreRetypeDecision(second, record, "2020-04-06");
  const rows = await db
    .select({
      type: caseLawDecisionIdentifiers.type,
      normalizedValue: caseLawDecisionIdentifiers.normalizedValue,
    })
    .from(caseLawDecisionIdentifiers)
    .where(eq(caseLawDecisionIdentifiers.decisionId, second));
  await runCitationGraphTransaction(db.transaction.bind(db), async (tx) => {
    const reopened = await reopenCitationsForDecisionIdentifiers(tx, {
      identifiers: rows,
      decisionId: second,
      jurisdiction: "CZE",
      decisionDate: "2020-04-06",
    });
    expect(reopened.citationIds).toEqual([linked]);
    await settleReopenedCitations(tx, [reopened]);
  });
  expect(await outcomeOf(linked)).toEqual({
    cited: null,
    status: CITATION_RESOLUTION_STATUS.AMBIGUOUS,
    rule: null,
  });
});

test("a later holder of a reference number leaves a link made by a file number", async () => {
  const citingOwn = createSafeId<"caseLawDecision">();
  const holder = createSafeId<"caseLawDecision">();
  const later = createSafeId<"caseLawDecision">();
  const linked = createSafeId<"caseLawCitation">();
  const reference = "S0918/2019/VZ-01818/2019/520/BCd";
  await storeDecision(
    citingOwn,
    { spisová_značka: "R0919/2019/VZ", číslo_jednací: "29600/2019/321" },
    "2019-10-07",
  );
  await storeDecision(
    holder,
    { spisová_značka: "S0918/2019/VZ", číslo_jednací: reference },
    "2019-06-07",
  );
  const [citation] = citationsOf(
    "Řízení vede Úřad pro ochranu hospodářské soutěže pod sp. zn. ÚOHS-S0918/2019/VZ.",
  );
  expect(citation?.identifierType).toBe(
    DECISION_IDENTIFIER_TYPES.AUTHORITY_DECISION_NUMBER,
  );
  await db.insert(caseLawCitations).values({
    ...citation!,
    id: linked,
    citingDecisionId: citingOwn,
    resolutionStatus: CITATION_RESOLUTION_STATUS.PENDING,
  });
  await runCitationGraphTransaction(
    db.transaction.bind(db),
    async (tx) => await resolveCitationsForDecision(tx, citingOwn),
  );
  const before = await outcomeOf(linked);
  expect(before?.cited).toBe(holder);

  // A later decision that holds the holder's reference number answers no
  // citation of its file number, whatever the dates say.
  expect(
    await arrive(
      later,
      { spisová_značka: "R0920/2019/VZ", číslo_jednací: reference },
      "2020-05-07",
    ),
  ).toEqual([]);
  expect(await outcomeOf(linked)).toEqual(before);
});

test("the linked types read in SQL are the ones an arrival is expanded to", async () => {
  for (const type of Object.values(DECISION_IDENTIFIER_TYPES)) {
    const [row] = (
      await db.execute<{ linked: string[] }>(
        sql`SELECT array_remove(${retypeLinkedTypesSql(sql`${type}::varchar`)}, NULL) AS linked`,
      )
    ).rows;
    expect({ type, linked: row?.linked.toSorted() }).toEqual({
      type,
      linked: retypeLinkedTypes(type).toSorted(),
    });
  }
});

test("the retype counts what still reads through it until rows are written again", async () => {
  const outstanding = async () =>
    (
      await db.execute<{
        holderRowsBelowSince: number;
        citationsAwaitingRetype: number;
      }>(identifierRetypeOutstandingSql(RETYPE))
    ).rows[0];
  const before = await outstanding();

  const citingOwn = createSafeId<"caseLawDecision">();
  const stale = createSafeId<"caseLawDecision">();
  await storeDecision(
    citingOwn,
    { spisová_značka: "R0912/2019/VZ", číslo_jednací: "29400/2019/321" },
    "2019-10-05",
  );
  await storePreRetypeDecision(
    stale,
    {
      spisová_značka: "S0913/2019/VZ",
      číslo_jednací: "S0913/2019/VZ-01313/2019/520/STu",
    },
    "2019-06-05",
  );
  // As stored before the retype: the reference number under the file
  // number's type, beside a file number and a reference already retyped.
  const citations = citationsOf(
    "rozhodnutím předsedy Úřadu č. j. ÚOHS-S0913/2019/VZ-01313/2019/520/STu, sp. zn. ÚOHS-S0914/2019/VZ, č. j. ÚOHS-01415/2019/520",
  );
  const oldTypedText = "ÚOHS-S0913/2019/VZ-01313/2019/520/STu";
  const oldTyped = createSafeId<"caseLawCitation">();
  await db.insert(caseLawCitations).values(
    citations
      .map((citation) =>
        citation.citationText === oldTypedText
          ? { ...citation, id: oldTyped, identifierType: RETYPE.from }
          : citation,
      )
      .map((citation) => ({
        ...citation,
        citingDecisionId: citingOwn,
        resolutionStatus: CITATION_RESOLUTION_STATUS.PENDING,
      })),
  );
  expect(await outstanding()).toEqual({
    holderRowsBelowSince: before!.holderRowsBelowSince + 1,
    citationsAwaitingRetype: before!.citationsAwaitingRetype + 1,
  });

  // Re-parsed and reconciled, neither reads through the retype any more.
  await db
    .update(caseLawDecisions)
    .set({ parserVersion: RETYPE.sinceParserVersion })
    .where(eq(caseLawDecisions.id, stale));
  await db
    .update(caseLawCitations)
    .set({ identifierType: RETYPE.to })
    .where(eq(caseLawCitations.id, oldTyped));
  expect(await outstanding()).toEqual(before);
});

test("only reference numbers are document numbers", () => {
  expect(
    Object.values(DECISION_IDENTIFIER_TYPES).filter(
      isDecisionDocumentNumberType,
    ),
  ).toEqual([DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER]);
});
