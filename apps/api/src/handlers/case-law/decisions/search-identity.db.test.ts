import type { PGlite } from "@electric-sql/pglite";
import { panic, Result } from "better-result";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";

import { DECISION_DOCKET_GRAMMARS } from "@stll/api-contract/decision-docket-grammar";
import {
  parseDecisionQuery,
  storedDecisionReferenceIntent,
} from "@stll/api-contract/decision-query-intent";
import { decisionReporterGrammarForJurisdiction } from "@stll/api-contract/decision-reporter-grammar";
import { IMPORT_SOURCE_KEYS } from "@stll/case-law-ingestion-core/ingestion-constants";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import type { DecisionIdentifierType } from "@stll/legal-ast/decision-identifier";

import {
  CASE_LAW_DECISION_ALIAS_PAIR_KIND,
  caseLawDecisionAliases,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSearchDocuments,
  caseLawSources,
} from "@/api/db/schema";
import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import {
  decisionIdentityLocatorOf,
  lookupDecisionsByIdentity,
} from "@/api/handlers/case-law/decisions/lookup-by-identity";
import {
  findDecisionIdsByIdentity,
  searchCorpusIndexDecisions,
  searchPostgresDecisions,
} from "@/api/handlers/case-law/decisions/search";
import {
  type CaseLawSearchCallScope,
  createCaseLawSearchCallScope,
} from "@/api/handlers/case-law/decisions/search-call-scope";
import {
  citationKeyOf,
  normalizeDecisionIdentifierValueIn,
} from "@/api/handlers/case-law/ingestion/citation-extractor";
import {
  DECISION_IDENTIFIER_BACKFILL_VERSION,
  runDecisionIdentifierBackfill,
} from "@/api/handlers/case-law/ingestion/decision-identifier-backfill";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { resetPublicCaseLawConfigForTesting } from "@/api/lib/case-law/public-case-law-config";
import { getCorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";
import { corpusIndexReadTarget } from "@/api/lib/legal-search/corpus-index-group-contract";
import { CORPUS_INDEX_MANIFESTS } from "@/api/lib/legal-search/corpus-index-manifest";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { installFakeCorpusEngine } from "@/api/tests/helpers/fake-corpus-engine";
import { executeRowsDatabase } from "@/api/tests/helpers/pglite-rows-scoped-db";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

const sourceId = createSafeId<"caseLawSource">();
const legacySourceId = createSafeId<"caseLawSource">();
const plenaryId = createSafeId<"caseLawDecision">();
const supremeId = createSafeId<"caseLawDecision">();
const reportedId = createSafeId<"caseLawDecision">();
const nssReportedId = createSafeId<"caseLawDecision">();
const docketLookalikeId = createSafeId<"caseLawDecision">();
const malformedReporterId = createSafeId<"caseLawDecision">();
const tokenOnlyId = createSafeId<"caseLawDecision">();
const tokenRevision = createSafeId<"corpusIndexProjectionIntent">();
const collectionTokenText = "R 60/2014 č. 3528/2017 Sb. NSS";

/** A row as ingestion writes it for a decision of `jurisdiction`. */
const identifierRow = (
  jurisdiction: string,
  decisionId: SafeId<"caseLawDecision">,
  type: DecisionIdentifierType,
  value: string,
) => ({
  decisionId,
  type,
  value,
  normalizedValue: normalizeDecisionIdentifierValueIn(
    jurisdiction,
    type,
    value,
  ),
});

/** Same budget as the schema push: an embedded Postgres is not fast. */
const DB_TEST_TIMEOUT_MS = 120_000;

let client: PGlite;
let caseLawDb: CaseLawPublicReadDb;
/** Every transaction the reader has opened, so a test can count its own. */
let transactionsOpened = 0;

beforeAll(
  async () => {
    client = await createTestPglite();
    const db = drizzle({ client });
    await client.exec(
      "CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)",
    );
    const readDb = async <T>(
      fn: (tx: CaseLawPublicReadTransaction) => Promise<T>,
    ) => {
      transactionsOpened += 1;
      return await withPublicLawReaderRole(db, async (roleTx) => {
        const adaptedTx = {
          select: roleTx.select.bind(roleTx),
          query: roleTx.query,
          execute: async (statement: Parameters<typeof roleTx.execute>[0]) => {
            const result = await roleTx.execute(statement);
            return Object.assign(result.rows, { rows: result.rows });
          },
        };
        // SAFETY: the role transaction supplies the select and SQL execution surfaces the reads use.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test handle stands in for a transaction
        const tx = adaptedTx as unknown as CaseLawPublicReadTransaction;
        return await fn(tx);
      });
    };
    // SAFETY: brand-only wrapper; the reads never inspect the marker.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the branded handle carries no behaviour
    caseLawDb = readDb as unknown as CaseLawPublicReadDb;

    await db.insert(caseLawSources).values([
      caseLawSourceRow({ adapterKey: "open", id: sourceId, name: "open" }),
      caseLawSourceRow({
        adapterKey: IMPORT_SOURCE_KEYS.COURTLISTENER,
        id: legacySourceId,
        name: "CourtListener",
      }),
    ]);
    await db.insert(caseLawDecisions).values([
      {
        id: plenaryId,
        sourceId,
        // As the publisher prints it: no space after the abbreviation.
        caseNumber: "Pl.ÚS 24/10",
        citationKey: citationKeyOf("Pl.ÚS 24/10"),
        ecli: "ECLI:CZ:US:2011:PL.US.24.10.1",
        court: "Ústavní soud",
        country: "CZE",
        language: "cs",
        languageGroupKey: "identity-plenary",
      },
      {
        id: supremeId,
        sourceId,
        caseNumber: "23 Cdo 1572/2012",
        citationKey: citationKeyOf("23 Cdo 1572/2012"),
        ecli: "ECLI:CZ:NS:2012:23.CDO.1572.2012.1",
        court: "Nejvyšší soud",
        country: "CZE",
        language: "cs",
        languageGroupKey: "identity-supreme",
      },
      {
        id: reportedId,
        sourceId,
        caseNumber: "1",
        citationKey: citationKeyOf("1"),
        court: "Supreme Court of the United States",
        courtId: "scotus",
        country: "USA",
        language: "cs",
        languageGroupKey: "identity-reported",
      },
    ]);
    await db.insert(caseLawDecisions).values([
      {
        id: nssReportedId,
        sourceId,
        caseNumber: "1 Afs 183/2014-55",
        citationKey: citationKeyOf("1 Afs 183/2014-55"),
        court: "Nejvyšší správní soud",
        country: "CZE",
        language: "cs",
        languageGroupKey: "identity-nss-reporter",
      },
      {
        id: docketLookalikeId,
        sourceId,
        caseNumber: "R 60/2014",
        citationKey: citationKeyOf("R 60/2014"),
        court: "Nejvyšší soud",
        country: "CZE",
        language: "cs",
        languageGroupKey: "identity-reporter-docket-lookalike",
      },
      {
        id: malformedReporterId,
        sourceId,
        caseNumber: "2 Cdo 2/2014",
        citationKey: citationKeyOf("2 Cdo 2/2014"),
        court: "Nejvyšší soud",
        country: "CZE",
        language: "cs",
        languageGroupKey: "identity-malformed-reporter",
      },
      {
        id: tokenOnlyId,
        sourceId,
        caseNumber: "1 Cdo 1/2020",
        citationKey: citationKeyOf("1 Cdo 1/2020"),
        court: "Nejvyšší soud",
        country: "CZE",
        language: "cs",
        fulltext: collectionTokenText,
        languageGroupKey: "identity-reporter-token-only",
      },
    ]);
    await db.insert(caseLawSearchDocuments).values({
      decisionId: tokenOnlyId,
      language: "cs",
      regconfig: "simple",
      searchableText: collectionTokenText,
      tsv: sql`to_tsvector('simple', ${collectionTokenText})`,
    });
    await db.insert(caseLawDecisionIdentifiers).values([
      // NSS legacy metadata loses the diacritic on the collection marker.
      identifierRow(
        "CZE",
        nssReportedId,
        DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
        "c. 3528/2017 Sb. NSS",
      ),
      identifierRow(
        "CZE",
        docketLookalikeId,
        DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        "R 60/2014",
      ),
      // Same normalized storage key, but no valid collection citation.
      identifierRow(
        "CZE",
        malformedReporterId,
        DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
        "R 60 2014",
      ),
      identifierRow(
        "CZE",
        supremeId,
        DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        "23 Cdo 1572/2012",
      ),
      identifierRow(
        "CZE",
        supremeId,
        DECISION_IDENTIFIER_TYPES.ECLI,
        "ECLI:CZ:NS:2012:23.CDO.1572.2012.1",
      ),
      identifierRow(
        "USA",
        reportedId,
        DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
        "347 U. S. Rep. 483",
      ),
      identifierRow(
        "USA",
        reportedId,
        DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        "No. 74-8631",
      ),
      // The other spelling the plenary decision declares.
      identifierRow(
        "CZE",
        plenaryId,
        DECISION_IDENTIFIER_TYPES.ECLI,
        "ECLI:CZ:US:2011:Pl.US.24.10",
      ),
    ]);
    resetPublicCaseLawConfigForTesting(caseLawDb);
  },
  { timeout: DB_TEST_TIMEOUT_MS },
);

afterAll(async () => {
  resetPublicCaseLawConfigForTesting();
  await client.close();
});

test("a docket resolves by its citation key however the reader spaces it", async () => {
  const spaced = await findDecisionIdsByIdentity({
    caseLawDb,
    country: "CZE",
    identity: {
      type: "identifier",
      kind: "docket",
      jurisdiction: "CZE",
      value: "Pl. ÚS 24/10",
      family: "Pl. ÚS 24/10",
      selector: { kind: "none" },
    },
  });
  expect(spaced).toEqual([plenaryId]);

  const unscoped = await findDecisionIdsByIdentity({
    caseLawDb,
    country: undefined,
    identity: {
      type: "identifier",
      kind: "docket",
      jurisdiction: "CZE",
      value: "23 Cdo 1572/2012",
      family: "23 Cdo 1572/2012",
      selector: { kind: "none" },
    },
  });
  expect(unscoped).toEqual([supremeId]);
});

test.each(["74-8631", "No. 74-8631"])(
  "finds the filed USA docket %s with or without a country filter",
  async (spelling) => {
    const docket = parseDecisionQuery(spelling, {
      grammar: DECISION_DOCKET_GRAMMARS.USA,
    });
    if (docket.type !== "identifier" || docket.kind !== "docket") {
      panic(`Not a docket: ${spelling}`);
    }
    for (const country of [undefined, "USA"]) {
      for (const identity of [
        docket,
        storedDecisionReferenceIntent(spelling),
      ]) {
        expect(
          await findDecisionIdsByIdentity({ caseLawDb, country, identity }),
        ).toEqual([reportedId]);
      }
    }
  },
);

// The backfill scans every US decision on this source, including listing-only copies.
const resetCourtListener = async () => {
  const db = drizzle({ client });
  const fromSource = eq(caseLawDecisions.sourceId, legacySourceId);
  const ids = db
    .select({ id: caseLawDecisions.id })
    .from(caseLawDecisions)
    .where(fromSource);
  await db
    .delete(caseLawDecisionAliases)
    .where(inArray(caseLawDecisionAliases.retiredDecisionId, ids));
  await db.delete(caseLawDecisions).where(fromSource);
  await db
    .update(caseLawSources)
    .set({ decisionIdentifierBackfillVersion: null })
    .where(eq(caseLawSources.id, legacySourceId));
  return db;
};

test("the scoped backfill makes a main-era labelled US docket findable by its bare key", async () => {
  const db = await resetCourtListener();
  const decisionId = createSafeId<"caseLawDecision">();
  const partId = createSafeId<"caseLawDecision">();
  const original = "Tax Ct. Nos. 74-8632";
  const bare = "74-8632";
  const partFamily = "No. 74-8637";
  const requestedPart = "No. 74-8637-II";
  const type = DECISION_IDENTIFIER_TYPES.CASE_NUMBER;
  const mainKey =
    citationKeyOf(original) ?? panic("Missing main-era docket key");
  const sourceDecision = {
    sourceId: legacySourceId,
    caseNumberType: type,
    court: "Supreme Court of the United States",
    courtId: "scotus",
    country: "USA",
    language: "en",
  } satisfies Partial<typeof caseLawDecisions.$inferInsert>;
  await db.insert(caseLawDecisions).values([
    {
      ...sourceDecision,
      id: decisionId,
      caseNumber: original,
      citationKey: mainKey,
      languageGroupKey: "identity-legacy-us-docket",
    },
    {
      ...sourceDecision,
      id: partId,
      caseNumber: partFamily,
      citationKey: citationKeyOf(partFamily),
      languageGroupKey: "identity-legacy-us-part",
      metadata: { publishedCaseNumber: requestedPart },
    },
  ]);
  await db.insert(caseLawDecisionIdentifiers).values({
    decisionId,
    type,
    value: original,
    normalizedValue: mainKey,
  });
  const readDocket = async (value: string, country: string | undefined) =>
    await findDecisionIdsByIdentity({
      caseLawDb,
      country,
      identity: storedDecisionReferenceIntent(value),
    });
  expect(mainKey).not.toBe(bare);
  expect(await readDocket(bare, undefined)).toEqual([]);
  expect(await readDocket(original, "USA")).toEqual([decisionId]);
  const exact = parseDecisionQuery(original, {
    grammar: DECISION_DOCKET_GRAMMARS.USA,
  });
  if (exact.type !== "identifier" || exact.kind !== "docket") {
    panic("Expected a labelled US docket");
  }
  expect(
    (
      await lookupDecisionsByIdentity({
        readingLanguages: ["en"],
        caseLawDb,
        country: "USA",
        locator: decisionIdentityLocatorOf(exact),
      })
    ).map(({ id }) => id),
  ).toEqual([decisionId]);
  const part = parseDecisionQuery(requestedPart, {
    grammar: DECISION_DOCKET_GRAMMARS.USA,
  });
  if (part.type !== "identifier" || part.kind !== "docket") {
    panic("Expected a labelled US docket selector");
  }
  expect(
    await findDecisionIdsByIdentity({
      caseLawDb,
      country: "USA",
      identity: part,
    }),
  ).toEqual([partId]);

  const result = await runDecisionIdentifierBackfill(executeRowsDatabase(db), {
    version: DECISION_IDENTIFIER_BACKFILL_VERSION,
  });

  expect(result.verification.checkpoint).toMatchObject({
    version: DECISION_IDENTIFIER_BACKFILL_VERSION,
    decisionsScanned: 2,
    citationsScanned: 0,
  });
  expect(await readDocket(bare, undefined)).toEqual([decisionId]);
  expect(await readDocket(bare, "USA")).toEqual([decisionId]);
  expect(
    await findDecisionIdsByIdentity({
      caseLawDb,
      country: "USA",
      identity: part,
    }),
  ).toEqual([partId]);
  expect(
    await db
      .select({ version: caseLawSources.decisionIdentifierBackfillVersion })
      .from(caseLawSources)
      .where(eq(caseLawSources.id, legacySourceId)),
  ).toEqual([{ version: DECISION_IDENTIFIER_BACKFILL_VERSION }]);
  expect(
    await db
      .select({
        caseNumber: caseLawDecisions.caseNumber,
        citationKey: caseLawDecisions.citationKey,
      })
      .from(caseLawDecisions)
      .where(eq(caseLawDecisions.id, decisionId)),
  ).toEqual([{ caseNumber: original, citationKey: bare }]);
  expect(
    await db
      .select({
        value: caseLawDecisionIdentifiers.value,
        normalizedValue: caseLawDecisionIdentifiers.normalizedValue,
      })
      .from(caseLawDecisionIdentifiers)
      .where(eq(caseLawDecisionIdentifiers.decisionId, decisionId)),
  ).toEqual([{ value: original, normalizedValue: bare }]);

  // Only the unscoped read keeps the main-era key after completion.
  await db
    .update(caseLawDecisions)
    .set({ citationKey: mainKey })
    .where(eq(caseLawDecisions.id, decisionId));
  await db
    .update(caseLawDecisionIdentifiers)
    .set({ normalizedValue: mainKey })
    .where(eq(caseLawDecisionIdentifiers.decisionId, decisionId));
  expect(await readDocket(original, "USA")).toEqual([]);
  expect(await readDocket(original, undefined)).toEqual([decisionId]);
});

test("a listing-only copy's US docket rows name its published canonical decision, scoped or not", async () => {
  const db = await resetCourtListener();
  const copyId = createSafeId<"caseLawDecision">();
  const canonicalId = createSafeId<"caseLawDecision">();
  const unrelatedId = createSafeId<"caseLawDecision">();
  const legacy = "Tax Ct. Nos. 74-8652";
  const normalized = "No. 74-8653";
  const type = DECISION_IDENTIFIER_TYPES.CASE_NUMBER;
  const legacyKey =
    citationKeyOf(legacy) ?? panic("Missing main-era docket key");
  const legacyRow = (decisionId: SafeId<"caseLawDecision">) => ({
    decisionId,
    type,
    value: legacy,
    normalizedValue: legacyKey,
  });
  const normalizedRow = (decisionId: SafeId<"caseLawDecision">) => ({
    decisionId,
    type,
    value: normalized,
    normalizedValue: normalizeDecisionIdentifierValueIn(
      "USA",
      type,
      normalized,
    ),
  });
  const decision = (id: SafeId<"caseLawDecision">, caseNumber: string) => ({
    id,
    sourceId: legacySourceId,
    caseNumber,
    caseNumberType: type,
    court: "Supreme Court of the United States",
    courtId: "scotus",
    country: "USA",
    language: "en",
    languageGroupKey: `identity-retired-us-${String(id)}`,
  });
  await db.insert(caseLawDecisions).values([
    {
      ...decision(copyId, legacy),
      metadata: {
        _stellaPartialObservation: {
          caseNumberIsPlaceholder: false,
          isListingOnly: true,
        },
      },
    },
    decision(canonicalId, "No. 74-8659"),
  ]);
  await db
    .insert(caseLawDecisionIdentifiers)
    .values([legacyRow(copyId), normalizedRow(copyId)]);
  await db.insert(caseLawDecisionAliases).values({
    retiredDecisionId: copyId,
    canonicalDecisionId: canonicalId,
    pairKind: CASE_LAW_DECISION_ALIAS_PAIR_KIND.republished,
  });
  const named = async () => ({
    scopedLegacy: await findDecisionIdsByIdentity({
      caseLawDb,
      country: "USA",
      identity: storedDecisionReferenceIntent(legacy),
    }),
    unscopedNormalized: await findDecisionIdsByIdentity({
      caseLawDb,
      country: undefined,
      identity: storedDecisionReferenceIntent(normalized),
    }),
  });
  expect(await named()).toEqual({
    scopedLegacy: [canonicalId],
    unscopedNormalized: [canonicalId],
  });

  // The added spelling belongs to US rows only, even without a country filter.
  const foreignId = createSafeId<"caseLawDecision">();
  await db.insert(caseLawDecisions).values({
    id: foreignId,
    sourceId,
    country: "CZE",
    court: "Example Court",
    language: "cs",
    caseNumber: "74-8653",
    caseNumberType: type,
  });
  await db.insert(caseLawDecisionIdentifiers).values(normalizedRow(foreignId));
  expect((await named()).unscopedNormalized).toEqual([canonicalId]);

  // An unrelated published holder of both spellings keeps the answer two.
  await db
    .insert(caseLawDecisions)
    .values(decision(unrelatedId, "No. 74-8660"));
  await db
    .insert(caseLawDecisionIdentifiers)
    .values([legacyRow(unrelatedId), normalizedRow(unrelatedId)]);
  const both = [canonicalId, unrelatedId].toSorted();
  const withUnrelated = await named();
  expect({
    scopedLegacy: withUnrelated.scopedLegacy.toSorted(),
    unscopedNormalized: withUnrelated.unscopedNormalized.toSorted(),
  }).toEqual({ scopedLegacy: both, unscopedNormalized: both });

  await db
    .update(caseLawDecisions)
    .set({
      metadata: {
        _stellaPartialObservation: {
          caseNumberIsPlaceholder: false,
          isListingOnly: true,
        },
      },
    })
    .where(eq(caseLawDecisions.id, canonicalId));
  expect(await named()).toEqual({
    scopedLegacy: [unrelatedId],
    unscopedNormalized: [unrelatedId],
  });
});

test("an ECLI resolves by equality regardless of the reader's case", async () => {
  const ids = await findDecisionIdsByIdentity({
    caseLawDb,
    country: "CZE",
    identity: {
      type: "identifier",
      kind: "ecli",
      value: "ecli:cz:ns:2012:23.cdo.1572.2012.1",
    },
  });
  expect(ids).toEqual([supremeId]);
});

test("an ECLI resolves by a spelling the decision declares as an identifier", async () => {
  const ids = await findDecisionIdsByIdentity({
    caseLawDb,
    country: "CZE",
    identity: {
      type: "identifier",
      kind: "ecli",
      value: "ECLI:CZ:US:2011:Pl.US.24.10",
    },
  });
  expect(ids).toEqual([plenaryId]);
});

test("an identifier nobody holds, or held in another jurisdiction, resolves to nothing", async () => {
  const unknown = await findDecisionIdsByIdentity({
    caseLawDb,
    country: "CZE",
    identity: {
      type: "identifier",
      kind: "docket",
      jurisdiction: "CZE",
      value: "22 Cdo 1/2026",
      family: "22 Cdo 1/2026",
      selector: { kind: "none" },
    },
  });
  expect(unknown).toEqual([]);

  const elsewhere = await findDecisionIdsByIdentity({
    caseLawDb,
    country: "SVK",
    identity: {
      type: "identifier",
      kind: "docket",
      jurisdiction: "CZE",
      value: "Pl. ÚS 24/10",
      family: "Pl. ÚS 24/10",
      selector: { kind: "none" },
    },
  });
  expect(elsewhere).toEqual([]);
});

test("a docket or ECLI held in both the row and its identifiers is one hit", async () => {
  const byDocket = await findDecisionIdsByIdentity({
    caseLawDb,
    country: "CZE",
    identity: {
      type: "identifier",
      kind: "docket",
      jurisdiction: "CZE",
      value: "23 Cdo 1572/2012",
      family: "23 Cdo 1572/2012",
      selector: { kind: "none" },
    },
  });
  expect(byDocket).toEqual([supremeId]);

  const byEcli = await findDecisionIdsByIdentity({
    caseLawDb,
    country: undefined,
    identity: {
      type: "identifier",
      kind: "ecli",
      value: "ECLI:CZ:NS:2012:23.CDO.1572.2012.1",
    },
  });
  expect(byEcli).toEqual([supremeId]);
});

test("a reporter citation resolves through the typed identifiers", async () => {
  // The entry as the query box reads it, spaced differently from the row.
  const intent = parseDecisionQuery("347 U. S. 483, 495", {
    reporters: decisionReporterGrammarForJurisdiction("USA"),
  });
  if (intent.type !== "identifier") {
    throw new Error(`Read as ${intent.type}, not as an identifier`);
  }
  expect(intent.kind).toBe("reporter");

  const ids = await findDecisionIdsByIdentity({
    caseLawDb,
    country: "USA",
    identity: intent,
  });
  expect(ids).toEqual([reportedId]);

  const elsewhere = await findDecisionIdsByIdentity({
    caseLawDb,
    country: "CZE",
    identity: intent,
  });
  expect(elsewhere).toEqual([]);
});

test("a searched competition authority decision number finds the decision that stores it", async () => {
  const db = drizzle({ client });
  const decisionId = createSafeId<"caseLawDecision">();
  const number = "DOK-1/2020";
  await db.insert(caseLawDecisions).values({
    id: decisionId,
    sourceId,
    caseNumber: number,
    caseNumberType: DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER,
    citationKey: citationKeyOf(number),
    court: "Prezes Urzędu Ochrony Konkurencji i Konsumentów",
    country: "POL",
    language: "pl",
    languageGroupKey: "identity-pl-authority-number",
  });
  await db.insert(caseLawDecisionIdentifiers).values({
    decisionId,
    type: DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER,
    value: number,
    normalizedValue: normalizeDecisionIdentifierValueIn(
      "POL",
      DECISION_IDENTIFIER_TYPES.AUTHORITY_REFERENCE_NUMBER,
      number,
    ),
  });
  for (const country of [undefined, "POL"]) {
    const identity = parseDecisionQuery(number, {
      grammar: country === undefined ? undefined : DECISION_DOCKET_GRAMMARS.POL,
    });
    if (identity.type !== "identifier") {
      panic(`Not an identifier: ${number}`);
    }
    expect(
      await findDecisionIdsByIdentity({ caseLawDb, country, identity }),
    ).toEqual([decisionId]);
  }
});

test("a reporter-shaped entry elsewhere stays text", () => {
  expect(
    parseDecisionQuery("347 U.S. 483", {
      reporters: decisionReporterGrammarForJurisdiction("CZE"),
    }),
  ).toEqual({
    type: "text",
    text: "347 U.S. 483",
  });
});

test("NSS collection references reach typed rows in their legacy publisher spelling", async () => {
  for (const query of ["č. 3528/2017 Sb. NSS", "c. 3528/2017 Sb. NSS"]) {
    const identity = parseDecisionQuery(query, {
      reporters: decisionReporterGrammarForJurisdiction("CZE"),
    });
    if (identity.type !== "identifier") {
      panic("Expected a recognized collection citation");
    }
    expect(
      await findDecisionIdsByIdentity({
        caseLawDb,
        country: "CZE",
        identity,
      }),
    ).toEqual([nssReportedId]);
  }
});

test("a collection identity rejects another identifier kind and malformed same-key reporter", async () => {
  expect(
    normalizeDecisionIdentifierValueIn(
      "CZE",
      DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
      "R 60 2014",
    ),
  ).toBe(
    normalizeDecisionIdentifierValueIn(
      "CZE",
      DECISION_IDENTIFIER_TYPES.REPORTER_CITATION,
      "R 60/2014",
    ),
  );
  const identity = parseDecisionQuery("R 60/2014", {
    reporters: decisionReporterGrammarForJurisdiction("CZE"),
  });
  if (identity.type !== "identifier") {
    panic("Expected a recognized collection citation");
  }
  expect(
    await findDecisionIdsByIdentity({
      caseLawDb,
      country: "CZE",
      identity,
    }),
  ).toEqual([]);
});

type CollectionSearchOptions = {
  provider: "postgres" | "corpus-index";
  query: string;
};

const CORPUS_MANIFEST = CORPUS_INDEX_MANIFESTS.case_law_v7;

/**
 * Runs `search` against an engine that would offer a lexical lookalike if
 * identity fell through, and fails when anything reached it.
 */
const withIdentityOnlyEngine = async <T>(search: () => Promise<T>) => {
  const engine = getCorpusIndexClient(CORPUS_MANIFEST.cluster);
  const fakeEngine = installFakeCorpusEngine(engine, {
    scoredSearch: async () =>
      Result.ok({
        numHits: 1,
        hits: [
          {
            fields: {
              document_id: tokenOnlyId,
              projection_revision: tokenRevision,
            },
            score: 1,
          },
        ],
      }),
    search: async () =>
      Result.ok({
        numHits: 1,
        hits: [
          { document_id: tokenOnlyId, projection_revision: tokenRevision },
        ],
        snippets: [{ text: [collectionTokenText] }],
      }),
    aggregate: async () => Result.ok({}),
  });
  try {
    const answer = await search();
    for (const spy of Object.values(fakeEngine.spies)) {
      expect(spy).not.toHaveBeenCalled();
    }
    return answer;
  } finally {
    fakeEngine.restore();
  }
};

/** One phrasing of a Czech search on the corpus index, in `callScope` if given. */
const searchCorpusIndex = async (
  query: string,
  callScope?: CaseLawSearchCallScope,
) => {
  const resolution = corpusIndexReadTarget({
    manifest: CORPUS_MANIFEST,
    jurisdiction: "CZE",
    attestedGroups: new Set(),
    enrolledGroups: new Set(),
  });
  if (resolution.type !== "ready") {
    panic("Expected a ready Czech corpus target");
  }
  return await searchCorpusIndexDecisions({
    body: { country: "CZE", query, limit: 10 },
    caseLawDb,
    observer: "unobserved",
    callScope,
    dependencies: {
      configuredVariant: "off",
      loadCourtWeights: async () => courtWeightMapFromSeed(),
      readSourceRegistry: async () =>
        Result.ok({ excludedSourceIds: [], nameById: new Map() }),
      readServingTarget: async () =>
        Result.ok({
          ...resolution.target,
          manifest: CORPUS_MANIFEST,
          serving: {
            family: "case_law",
            generation: CORPUS_MANIFEST.generation,
            cluster: CORPUS_MANIFEST.cluster,
          },
        }),
    },
  });
};

const searchCollection = async ({
  provider,
  query,
}: CollectionSearchOptions) =>
  provider === "postgres"
    ? await searchPostgresDecisions(
        { country: "CZE", query, limit: 10 },
        caseLawDb,
      )
    : await withIdentityOnlyEngine(async () => await searchCorpusIndex(query));

/** One docket per seeded Czech decision, each naming it alone. */
const CALL_DOCKETS = [
  ["Pl.ÚS 24/10", plenaryId],
  ["23 Cdo 1572/2012", supremeId],
  ["1 Afs 183/2014-55", nssReportedId],
  ["2 Cdo 2/2014", malformedReporterId],
  ["1 Cdo 1/2020", tokenOnlyId],
] as const;

/** The transactions a call's phrasings open, and what each phrasing found. */
const callNaming = async (
  dockets: readonly (typeof CALL_DOCKETS)[number][],
) => {
  const callScope = createCaseLawSearchCallScope();
  const before = transactionsOpened;
  const pages = await withIdentityOnlyEngine(
    async () =>
      await Promise.all(
        dockets.map(
          async ([docket]) => await searchCorpusIndex(docket, callScope),
        ),
      ),
  );
  return {
    transactions: transactionsOpened - before,
    found: pages.map((page) =>
      "hits" in page ? page.hits.map(({ decisionId }) => decisionId) : page,
    ),
  };
};

test("a call naming five decisions reads them as one naming one does", async () => {
  const [first] = CALL_DOCKETS;
  const alone = await callNaming([first]);
  const together = await callNaming(CALL_DOCKETS);

  expect(alone.found).toEqual([[first[1]]]);
  expect(together.found).toEqual(CALL_DOCKETS.map(([, id]) => [id]));
  // The identity read, the candidate rows, the page rows and the language
  // versions: one transaction each, however many decisions the call names.
  expect(alone.transactions).toBeGreaterThan(0);
  expect(together.transactions).toBe(alone.transactions);
});

test("the language facet counts a recognized decision that has no text search document", async () => {
  const page = await searchPostgresDecisions(
    {
      country: "CZE",
      query: "č. 3528/2017 Sb. NSS",
      limit: 10,
      facets: ["language"],
    },
    caseLawDb,
  );
  if (!("hits" in page)) {
    panic("Expected a successful collection search page");
  }
  expect(page.hits.map(({ decisionId }) => decisionId)).toEqual([
    nssReportedId,
  ]);
  expect(
    page.facets?.language.map(({ value, count }) => ({ value, count })),
  ).toEqual([{ value: "cs", count: 1 }]);
});

for (const provider of ["postgres", "corpus-index"] as const) {
  test(`${provider} returns a recognized NSS identity without a text search document`, async () => {
    const page = await searchCollection({
      provider,
      query: "č. 3528/2017 Sb. NSS",
    });
    if (!("hits" in page)) {
      panic("Expected a successful collection search page");
    }
    expect(page.hits.map(({ decisionId }) => decisionId)).toEqual([
      nssReportedId,
    ]);
    expect(page.nextCursor).toBeNull();
    expect(page.warnings).toEqual([]);
    expect(page.hits.some(({ decisionId }) => decisionId === tokenOnlyId)).toBe(
      false,
    );
  });

  test(`${provider} keeps an unresolved collection citation empty despite lexical and storage-key lookalikes`, async () => {
    const page = await searchCollection({ provider, query: "R 60/2014" });
    if (!("hits" in page)) {
      panic("Expected a successful unresolved collection page");
    }
    expect(page.hits).toEqual([]);
    expect(page.total).toEqual({ type: "exact", count: 0 });
    expect(page.nextCursor).toBeNull();
    expect(page.warnings).toEqual([
      expect.objectContaining({
        code: "collection_citation_unresolved",
        message: expect.stringContaining("R 60/2014"),
        hint: expect.stringContaining("resolve_case_law_decision"),
      }),
    ]);
  });
}
