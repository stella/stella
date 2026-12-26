import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import type { CaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import { resolveUsCourt } from "@stll/api-contract/us-courts";
import { DECISION_IDENTIFIER_TYPES } from "@stll/legal-ast/decision-identifier";
import type { DecisionIdentifierType } from "@stll/legal-ast/decision-identifier";
import { drawPropertySamples } from "@stll/property-testing";
import { rejectionOf } from "@stll/property-testing/rejection";

import type { ScopedDb } from "@/api/db/safe-db";
import {
  caseLawCitationArrivals,
  caseLawCitationHostReopens,
  caseLawCitationKeyReopens,
  caseLawCitations,
  caseLawDecisionCitationStats,
  caseLawDecisionIdentifiers,
  caseLawDecisions,
  caseLawSources,
} from "@/api/db/schema";
import {
  drainCitationArrivals,
  reopenCitationsForDecisionIdentifiers,
} from "@/api/handlers/case-law/citation-arrivals";
import { redactCaseLawDecision } from "@/api/handlers/case-law/erasure";
import {
  CASE_LAW_REMOVAL_STORES,
  removeCaseLawDerivedRowsTx,
} from "@/api/handlers/case-law/removal-stores";
import type { CaseLawRemovalTransaction } from "@/api/handlers/case-law/removal-stores";
import {
  DOCUMENT_REMOVAL,
  withdrawCaseLawDecisionDocument,
} from "@/api/handlers/case-law/withdraw-document";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  caseNumberKeysMatchSql,
  caseNumberMatchKey,
  caseNumberMatchKeySql,
} from "@/api/lib/case-law/case-number-match-key";
import {
  citationArrivalsOf,
  enqueueCitationArrivals,
} from "@/api/lib/case-law/citation-arrival-queue";
import type { CitationCourtCountry } from "@/api/lib/case-law/citation-court-country";
import { CITATION_DECISION_TYPE_HINT } from "@/api/lib/case-law/citation-decision-type-hint";
import type { CitationDecisionTypeHint } from "@/api/lib/case-law/citation-decision-type-hint";
import { runCitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import type { CitationGraphTransaction } from "@/api/lib/case-law/citation-graph-transaction";
import {
  CITATION_IDENTIFIER_MATCH_KEY_FUNCTION,
  CITATION_IDENTIFIER_MATCH_KEY_TRIGGER,
} from "@/api/lib/case-law/citation-identifier-match-key";
import { citationResolutionPolicyRows } from "@/api/lib/case-law/citation-jurisdiction-policy";
import {
  reopenCitationsForArrivals,
  resolveCitationBatch,
  resolveCitationsForDecision,
  tryResolveCitationBatch,
  UNKEYED_CITATIONS_REMAIN_SQL,
} from "@/api/lib/case-law/citation-resolution";
import type { CitationArrival } from "@/api/lib/case-law/citation-resolution";
import {
  CITATION_RESOLUTION_RULE,
  CITATION_RESOLUTION_STATUS,
  citationReopenableByKeySql,
  effectiveCitationIdentifierTypeSql,
  effectiveCitationIdentifierValueSql,
  unsettledCitationSql,
} from "@/api/lib/case-law/citation-resolution-status";
import type { CitationResolutionStatus } from "@/api/lib/case-law/citation-resolution-status";
import { CITATION_ARRIVAL_SETTLE_CAP } from "@/api/lib/case-law/citation-resolution-transitions";
import {
  writeDecisionResolution,
  writtenDecisions,
} from "@/api/lib/case-law/decision-resolution-write";
import type { DecisionResolutionWriteTransaction } from "@/api/lib/case-law/decision-resolution-write";
import { IDENTIFIER_RETYPES } from "@/api/lib/case-law/identifier-retypes";
import { lockCaseLawDecisionRowsForRemoval } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { metadataMarkedListingOnly } from "@/api/lib/legal-search/partial-observation-sql";
import { isRecord } from "@/api/lib/type-guards";
import { citationFixtureKeyOf } from "@/api/tests/helpers/citation-fixtures";
import { drainTestCitationKeyReopens } from "@/api/tests/helpers/citation-key-reopen";
import {
  testTransaction,
  transactionScopedDb,
} from "@/api/tests/helpers/test-transaction";
import { createTestPglite } from "@/api/tests/pglite-test-db";

import { CITATION_MATCH_KEY_WALK } from "../../db/citation-identifier-match-key-backfill";
import { runPendingRowWalk } from "../../db/pending-row-backfill";

/**
 * The arrival reopen reads citations by their stored match key, in one
 * statement per drain. These cases hold it to the per-decision statement it
 * replaced, kept here verbatim as the oracle: over generated corpora and over
 * real docket shapes, the drain reopens exactly the citations the old
 * statement selected for each of its decisions, before the stored keys are
 * written, while only some are, and after the repair has written them all.
 * The stored key itself is held to `caseNumberMatchKey`, whoever writes the
 * row.
 */

let client: Awaited<ReturnType<typeof createTestPglite>>;
let db: ReturnType<typeof drizzle>;
const dialect = new PgDialect();

// timeout: booting the full PGlite schema can exceed the default hook budget.
beforeAll(
  async () => {
    client = await createTestPglite();
    db = drizzle({ client });
  },
  { timeout: 120_000 },
);

afterAll(async () => {
  await client.close();
});

type StoredDecision = {
  id: SafeId<"caseLawDecision">;
  jurisdiction: CaseLawJurisdiction;
  decisionDate: string | null;
  identifiers: { type: DecisionIdentifierType; normalizedValue: string }[];
};

// ---------------------------------------------------------------------------
// The oracle: the per-decision statement this module replaced, as a read.

const policyRowsJson = JSON.stringify(
  citationResolutionPolicyRows().map(
    ({ jurisdiction, resolvesTo, resolvesToByEcli }) => ({
      citing_country: jurisdiction,
      resolves_to: resolvesTo,
      resolves_to_by_ecli: resolvesToByEcli,
    }),
  ),
);

const legacyReopenSelectSql = ({
  id,
  jurisdiction,
  decisionDate,
  identifiers,
}: StoredDecision): SQL => {
  const arriving = JSON.stringify(
    identifiers.map(({ type, normalizedValue }) => ({
      type,
      normalized_value: normalizedValue,
    })),
  );
  // Read inside the arm's `arriving` row: the reach is that identifier's.
  const reachedFrom = sql`(
    SELECT pol.citing_country
      FROM jsonb_to_recordset(${policyRowsJson}::text::jsonb) AS pol(
        citing_country varchar,
        resolves_to varchar[],
        resolves_to_by_ecli varchar[]
      )
     WHERE ${jurisdiction}::varchar = ANY (
       CASE WHEN arriving.type = 'ecli' THEN pol.resolves_to_by_ecli ELSE pol.resolves_to END
     )
  )`;
  return sql`
    WITH arriving(type, normalized_value) AS (
      SELECT a.type, a.normalized_value
        FROM jsonb_to_recordset(${arriving}::text::jsonb) AS a(
          type varchar,
          normalized_value varchar
        )
    )
    SELECT citation.id::text AS id, 'revived' AS arm, citing.country AS citing_country
      FROM ${caseLawCitations} citation, ${caseLawDecisions} citing
     WHERE citing.id = citation.citing_decision_id
       AND EXISTS (
         SELECT 1
         FROM arriving
         WHERE citing.country IN ${reachedFrom}
           AND arriving.type = ${effectiveCitationIdentifierTypeSql(
             sql.raw("citation.identifier_type"),
           )}
           AND ${caseNumberKeysMatchSql(
             sql.raw("arriving.normalized_value"),
             effectiveCitationIdentifierValueSql(
               sql.raw("citation.normalized_identifier_value"),
               sql.raw("citation.citation_key"),
             ),
           )}
       )
       AND ${citationReopenableByKeySql(sql.raw("citation.resolution_status"))}
       AND (
             citing.decision_date IS NULL
          OR ${decisionDate}::date IS NULL
          OR citing.decision_date >= ${decisionDate}::date
           )
    UNION ALL
    SELECT citation.id::text AS id, 'contested' AS arm, citing.country AS citing_country
      FROM ${caseLawCitations} citation, ${caseLawDecisions} citing, ${caseLawDecisions} cited
     WHERE citing.id = citation.citing_decision_id
       AND cited.id = citation.cited_decision_id
       AND cited.id <> ${id}::uuid
       AND EXISTS (
         SELECT 1
         FROM arriving
         JOIN ${caseLawDecisionIdentifiers} cited_identifier
           ON cited_identifier.type = arriving.type
          AND ${caseNumberKeysMatchSql(
            sql.raw("cited_identifier.normalized_value"),
            sql.raw("arriving.normalized_value"),
          )}
         WHERE cited_identifier.decision_id = cited.id
           AND citing.country IN ${reachedFrom}
       )
       AND citation.resolution_status = ${CITATION_RESOLUTION_STATUS.RESOLVED}
       AND (
             citing.decision_date IS NULL
          OR ${decisionDate}::date IS NULL
          OR citing.decision_date >= ${decisionDate}::date
           )
  `;
};

type LegacySelection = {
  ids: string[];
  revived: number;
  contested: number;
  /** Rows another jurisdiction's citation gave a Strasbourg arrival, by arm. */
  strasbourg: { revived: number; contested: number };
};

const legacySelection = async (
  decisions: readonly StoredDecision[],
): Promise<LegacySelection> => {
  const ids = new Set<string>();
  let revived = 0;
  let contested = 0;
  const strasbourg = { revived: 0, contested: 0 };
  for (const decision of decisions) {
    // db-await-in-loop: the oracle is the per-decision statement, run per decision
    const rows = executedRows(
      await db.execute(legacyReopenSelectSql(decision)),
    );
    for (const row of rows) {
      if (!isRecord(row) || typeof row["id"] !== "string") {
        throw new TypeError("legacy reopen row without an id");
      }
      ids.add(row["id"]);
      const crossesToStrasbourg =
        decision.jurisdiction === "COE" && row["citing_country"] !== "COE";
      if (row["arm"] === "revived") {
        revived++;
        strasbourg.revived += crossesToStrasbourg ? 1 : 0;
      } else {
        contested++;
        strasbourg.contested += crossesToStrasbourg ? 1 : 0;
      }
    }
  }
  return { ids: [...ids].toSorted(), revived, contested, strasbourg };
};

// ---------------------------------------------------------------------------
// The drain's statement, run and rolled back so every comparison reads one
// corpus.

class RolledBackError extends Error {
  readonly ids: readonly string[];

  constructor(ids: readonly string[]) {
    super("rolled back");
    this.name = "RolledBackError";
    this.ids = ids;
  }
}

const UNCAPPED = 1_000_000;

const batchedSelection = async (
  arrivals: readonly CitationArrival[],
): Promise<string[]> => {
  try {
    await runCitationGraphTransaction(db.transaction.bind(db), async (tx) => {
      const reopened = await reopenCitationsForArrivals(tx, arrivals, UNCAPPED);
      expect(reopened.citationIds).toHaveLength(reopened.reopened);
      throw new RolledBackError(reopened.citationIds);
    });
  } catch (error) {
    if (error instanceof RolledBackError) {
      return [...error.ids].toSorted();
    }
    throw error;
  }
  throw new Error("the reopen did not roll back");
};

const singleDecisionSelection = async (
  decision: StoredDecision,
): Promise<string[]> => {
  try {
    await runCitationGraphTransaction(db.transaction.bind(db), async (tx) => {
      const reopened = await reopenCitationsForDecisionIdentifiers(tx, {
        decisionId: decision.id,
        jurisdiction: decision.jurisdiction,
        decisionDate: decision.decisionDate,
        identifiers: decision.identifiers,
      });
      throw new RolledBackError(reopened.citationIds);
    });
  } catch (error) {
    if (error instanceof RolledBackError) {
      return [...error.ids].toSorted();
    }
    throw error;
  }
  throw new Error("the reopen did not roll back");
};

const arrivalsOf = (decisions: readonly StoredDecision[]) =>
  decisions.flatMap((decision) =>
    citationArrivalsOf({
      decisionId: decision.id,
      jurisdiction: decision.jurisdiction,
      decisionDate: decision.decisionDate,
      identifiers: decision.identifiers,
    }),
  );

// ---------------------------------------------------------------------------
// Corpora.

const resetCorpus = async () => {
  await client.exec(
    "TRUNCATE case_law_citation_arrivals, case_law_citation_key_reopens, case_law_citations, case_law_decision_identifiers, case_law_decisions, case_law_sources CASCADE",
  );
};

type DecisionSeed = {
  jurisdiction: CaseLawJurisdiction;
  caseNumber: string;
  citationKey: string;
  decisionDate: string | null;
  identifiers: { type: DecisionIdentifierType; normalizedValue: string }[];
};

type CitationSeed = {
  citing: number;
  citationKey: string | null;
  identifier: {
    type: DecisionIdentifierType;
    normalizedValue: string;
  } | null;
  status: CitationResolutionStatus;
  /** The cited decision of a `resolved` row; ignored otherwise. */
  cited: number;
  /** The state the citing text marked the cited court as belonging to. */
  courtCountry?: CitationCourtCountry;
};

/** Store a corpus, each decision under a source of its own. */
const storeCorpus = async (
  decisionSeeds: readonly DecisionSeed[],
  citationSeeds: readonly CitationSeed[],
): Promise<{
  decisions: StoredDecision[];
  citationIds: SafeId<"caseLawCitation">[];
}> => {
  await resetCorpus();
  const decisions = decisionSeeds.map((seed) => ({
    ...seed,
    id: createSafeId<"caseLawDecision">(),
    sourceId: createSafeId<"caseLawSource">(),
  }));
  await db.insert(caseLawSources).values(
    decisions.map(({ sourceId }, index) => ({
      id: sourceId,
      adapterKey: `arrivals-${String(index)}`,
      name: `arrivals ${String(index)}`,
    })),
  );
  await db.insert(caseLawDecisions).values(
    decisions.map(
      ({
        id,
        sourceId,
        jurisdiction,
        caseNumber,
        citationKey,
        decisionDate,
      }) => ({
        id,
        sourceId,
        court: "Court",
        country: jurisdiction,
        language: "cs",
        fulltext: "text",
        caseNumber,
        citationKey,
        decisionDate,
        slug: `arrivals-${id}`,
        languageGroupKey: `arrivals-${id}`,
      }),
    ),
  );
  const identifierRows = decisions.flatMap(({ id, identifiers }) =>
    identifiers.map(({ type, normalizedValue }) => ({
      decisionId: id,
      type,
      value: normalizedValue,
      normalizedValue,
    })),
  );
  if (identifierRows.length > 0) {
    await db.insert(caseLawDecisionIdentifiers).values(identifierRows);
  }
  const citationIds = citationSeeds.map(() =>
    createSafeId<"caseLawCitation">(),
  );
  const citationRows = citationSeeds.map((seed, index) => {
    const citing =
      decisions[seed.citing % decisions.length] ??
      fail("a citation without a citing decision");
    const cited =
      decisions[seed.cited % decisions.length] ??
      fail("a resolved citation without a target");
    const resolved = seed.status === CITATION_RESOLUTION_STATUS.RESOLVED;
    return {
      id: citationIds[index] ?? fail("missing citation id"),
      citingDecisionId: citing.id,
      citationText: `citation ${String(index)}`,
      citationKey: citationFixtureKeyOf(seed.citationKey),
      identifierType: seed.identifier?.type ?? null,
      normalizedIdentifierValue: seed.identifier?.normalizedValue ?? null,
      resolutionStatus: seed.status,
      citedCourtCountry: seed.courtCountry ?? null,
      citedDecisionId: resolved ? cited.id : null,
      resolutionAttemptedAt:
        seed.status === CITATION_RESOLUTION_STATUS.PENDING
          ? null
          : new Date("2026-11-01T10:00:00.000Z"),
    };
  });
  if (citationRows.length > 0) {
    await db.insert(caseLawCitations).values(citationRows);
  }
  return {
    decisions: decisions.map(
      ({ id, jurisdiction, decisionDate, identifiers }) => ({
        id,
        jurisdiction,
        decisionDate,
        identifiers,
      }),
    ),
    citationIds,
  };
};

const fail = (message: string): never => {
  throw new Error(message);
};

/**
 * Forget the stored key of the given citations, as rows stored before the
 * column existed: the trigger is held off for the write that clears it.
 */
const unkeyCitations = async (ids: readonly SafeId<"caseLawCitation">[]) => {
  if (ids.length === 0) {
    return;
  }
  await db.execute(
    sql.raw(
      `ALTER TABLE case_law_citations DISABLE TRIGGER ${CITATION_IDENTIFIER_MATCH_KEY_TRIGGER}`,
    ),
  );
  await db
    .update(caseLawCitations)
    .set({ identifierMatchKey: null })
    .where(inArray(caseLawCitations.id, [...ids]));
  await db.execute(
    sql.raw(
      `ALTER TABLE case_law_citations ENABLE TRIGGER ${CITATION_IDENTIFIER_MATCH_KEY_TRIGGER}`,
    ),
  );
};

const unkeyedRemain = async (): Promise<boolean> => {
  const row = executedRows(await db.execute(UNKEYED_CITATIONS_REMAIN_SQL)).at(
    0,
  );
  return isRecord(row) && row["remain"] === true;
};

/** Run the online repair's walk to its end; the rows it keyed. */
const runBackfill = async (batchSize: number): Promise<number> =>
  await runPendingRowWalk({
    tx: {
      query: async (text, params = []) =>
        (await client.query(text, [...params])).rows,
    },
    target: CITATION_MATCH_KEY_WALK,
    size: batchSize,
  });

/** Every stored key, against `caseNumberMatchKey` of the row's own columns. */
const expectEveryKeyFolded = async () => {
  const rows = await db
    .select({
      key: caseLawCitations.identifierMatchKey,
      value: caseLawCitations.normalizedIdentifierValue,
      citationKey: caseLawCitations.citationKey,
    })
    .from(caseLawCitations);
  for (const { key, value, citationKey } of rows) {
    const effective = value ?? citationKey;
    expect(key).toBe(effective === null ? null : caseNumberMatchKey(effective));
  }
};

// ---------------------------------------------------------------------------
// Generated corpora: few cases, printed with a four- or two-digit year, held
// by several decisions across jurisdictions, so keys collide, fold together
// and reach across borders.

const JURISDICTIONS = ["CZE", "SVK", "EU", "COE"] as const;
const DATES = [null, "2001-03-01", "2012-06-15", "2018-01-01", "2023-09-30"];

const caseArbitrary: fc.Arbitrary<CaseShape> = fc.record({
  senate: fc.integer({ min: 1, max: 9 }),
  register: fc.constantFrom("cdo", "as", "tdo", "obdo"),
  number: fc.integer({ min: 1, max: 4 }),
  year: fc.integer({ min: 1996, max: 2026 }),
  sheet: fc.constantFrom("", "", "-33"),
});

type CaseShape = {
  senate: number;
  register: string;
  number: number;
  year: number;
  sheet: string;
};

const printed = (
  { senate, register, number, year, sheet }: CaseShape,
  twoDigit: boolean,
) =>
  `${String(senate)}${register}/${String(number)}/${
    twoDigit ? String(year % 100).padStart(2, "0") : String(year)
  }${sheet}`;

const ecliOf = (caseShape: CaseShape) =>
  `ecli:cz:ns:${String(caseShape.year)}:${String(caseShape.senate)}.${caseShape.register}.${String(caseShape.number)}.${String(caseShape.year)}.1`;

const corpusArbitrary = fc.record({
  cases: fc.array(caseArbitrary, { minLength: 3, maxLength: 7 }),
  decisions: fc.array(
    fc.record({
      caseIndex: fc.nat(),
      twoDigit: fc.boolean(),
      otherForm: fc.boolean(),
      ecli: fc.boolean(),
      jurisdiction: fc.constantFrom(...JURISDICTIONS),
      date: fc.constantFrom(...DATES),
    }),
    { minLength: 4, maxLength: 10 },
  ),
  citations: fc.array(
    fc.record({
      citing: fc.nat(),
      caseIndex: fc.nat(),
      twoDigit: fc.boolean(),
      shape: fc.constantFrom(
        "legacy-key",
        "case-number",
        "case-number-other-form",
        "ecli",
        "ecli-without-key",
        "foreign",
      ),
      status: fc.constantFrom(
        CITATION_RESOLUTION_STATUS.PENDING,
        CITATION_RESOLUTION_STATUS.UNMATCHED,
        CITATION_RESOLUTION_STATUS.AMBIGUOUS,
        CITATION_RESOLUTION_STATUS.RESOLVED,
      ),
      cited: fc.nat(),
      unkeyed: fc.boolean(),
    }),
    { minLength: 20, maxLength: 80 },
  ),
  arrivalSets: fc.array(
    fc.uniqueArray(fc.nat(), { minLength: 1, maxLength: 4 }),
    {
      minLength: 2,
      maxLength: 5,
    },
  ),
});

type Corpus = typeof corpusArbitrary extends fc.Arbitrary<infer T> ? T : never;

const seedsOf = (corpus: Corpus) => {
  const caseAt = (index: number) =>
    corpus.cases[index % corpus.cases.length] ?? fail("no case");
  const decisionSeeds: DecisionSeed[] = corpus.decisions.map((decision) => {
    const caseShape = caseAt(decision.caseIndex);
    const key = printed(caseShape, decision.twoDigit);
    return {
      jurisdiction: decision.jurisdiction,
      caseNumber: key,
      citationKey: key,
      decisionDate: decision.date,
      identifiers: [
        { type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER, normalizedValue: key },
        ...(decision.otherForm
          ? [
              {
                type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
                normalizedValue: printed(caseShape, !decision.twoDigit),
              },
            ]
          : []),
        ...(decision.ecli
          ? [
              {
                type: DECISION_IDENTIFIER_TYPES.ECLI,
                normalizedValue: ecliOf(caseShape),
              },
            ]
          : []),
      ],
    };
  });
  const citationSeeds: CitationSeed[] = corpus.citations.map((citation) => {
    const caseShape = caseAt(citation.caseIndex);
    const key = printed(caseShape, citation.twoDigit);
    const other = printed(caseShape, !citation.twoDigit);
    const base = {
      citing: citation.citing,
      status: citation.status,
      cited: citation.cited,
    };
    switch (citation.shape) {
      case "legacy-key":
        return { ...base, citationKey: key, identifier: null };
      case "case-number":
        return {
          ...base,
          citationKey: key,
          identifier: {
            type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
            normalizedValue: key,
          },
        };
      case "case-number-other-form":
        return {
          ...base,
          citationKey: key,
          identifier: {
            type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
            normalizedValue: other,
          },
        };
      case "ecli":
        return {
          ...base,
          citationKey: key,
          identifier: {
            type: DECISION_IDENTIFIER_TYPES.ECLI,
            normalizedValue: ecliOf(caseShape),
          },
        };
      case "ecli-without-key":
        return {
          ...base,
          citationKey: null,
          identifier: {
            type: DECISION_IDENTIFIER_TYPES.ECLI,
            normalizedValue: ecliOf(caseShape),
          },
        };
      case "foreign":
        return {
          ...base,
          citationKey: `${key}x`,
          identifier: null,
        };
      default:
        return citation.shape satisfies never;
    }
  });
  return { decisionSeeds, citationSeeds };
};

type Tally = {
  compared: number;
  revived: number;
  contested: number;
  strasbourg: { revived: number; contested: number };
};

const emptyTally = (): Tally => ({
  compared: 0,
  revived: 0,
  contested: 0,
  strasbourg: { revived: 0, contested: 0 },
});

/** Each arrival set reopens what the old statement reopened per decision. */
const expectEquivalent = async (
  decisions: readonly StoredDecision[],
  arrivalSets: readonly (readonly number[])[],
  label: string,
  tally: Tally,
) => {
  for (const set of arrivalSets) {
    const arriving = [
      ...new Set(set.map((index) => index % decisions.length)),
    ].map((index) => decisions[index] ?? fail("no decision"));
    // db-await-in-loop: each arrival set is compared on the same corpus
    const legacy = await legacySelection(arriving);
    // db-await-in-loop: each arrival set is compared on the same corpus
    expect(await batchedSelection(arrivalsOf(arriving)), label).toEqual(
      legacy.ids,
    );
    tally.compared++;
    tally.revived += legacy.revived;
    tally.contested += legacy.contested;
    tally.strasbourg.revived += legacy.strasbourg.revived;
    tally.strasbourg.contested += legacy.strasbourg.contested;
  }
  for (const decision of decisions) {
    // db-await-in-loop: the single-decision wrapper, per decision
    expect(await singleDecisionSelection(decision), label).toEqual(
      (await legacySelection([decision])).ids,
    );
  }
};

// timeout: stores and compares several generated corpora.
test(
  "a drain reopens exactly what the per-decision statement reopened, before, during and after the repair",
  async () => {
    const tally = emptyTally();
    const samples = await drawPropertySamples(corpusArbitrary, { numRuns: 12 });
    for (const { value: corpus, label } of samples) {
      const { decisionSeeds, citationSeeds } = seedsOf(corpus);
      // db-await-in-loop: one corpus at a time, each compared three ways
      const { decisions, citationIds } = await storeCorpus(
        decisionSeeds,
        citationSeeds,
      );
      // Every row written since the column: keyed by the trigger.
      expect(await unkeyedRemain(), label).toBe(false);
      await expectEveryKeyFolded();
      await expectEquivalent(decisions, corpus.arrivalSets, label, tally);

      // The backfill window: some rows stored before the column.
      const unkeyed = citationIds.filter(
        (_, index) => corpus.citations[index]?.unkeyed === true,
      );
      await unkeyCitations(unkeyed);
      const anyUnkeyable = citationSeeds.some(
        (seed, index) =>
          corpus.citations[index]?.unkeyed === true &&
          (seed.identifier !== null || seed.citationKey !== null),
      );
      expect(await unkeyedRemain(), label).toBe(anyUnkeyable);
      await expectEquivalent(decisions, corpus.arrivalSets, label, tally);

      // After the repair: every row keyed, the folded arm left out.
      await runBackfill(7);
      expect(await unkeyedRemain(), label).toBe(false);
      await expectEveryKeyFolded();
      await expectEquivalent(decisions, corpus.arrivalSets, label, tally);
    }
    // Non-vacuity: both arms of the old statement selected rows.
    expect(tally.compared).toBeGreaterThan(0);
    expect(tally.revived).toBeGreaterThan(0);
    expect(tally.contested).toBeGreaterThan(0);
    // Both again across the one border only an ECLI opens.
    expect(tally.strasbourg.revived).toBeGreaterThan(0);
    expect(tally.strasbourg.contested).toBeGreaterThan(0);
  },
  { timeout: 240_000 },
);

// ---------------------------------------------------------------------------
// Real docket shapes, as courts print them.

test("real dockets reopen alike in either year form, across the EU reach and by date", async () => {
  const seeds: DecisionSeed[] = [
    {
      jurisdiction: "CZE",
      caseNumber: "23 Cdo 1/2022",
      citationKey: "23cdo/1/2022",
      decisionDate: "2022-06-01",
      identifiers: [
        { type: "case-number", normalizedValue: "23cdo/1/2022" },
        {
          type: "ecli",
          normalizedValue: "ecli:cz:ns:2022:23.cdo.1.2022.1",
        },
      ],
    },
    {
      jurisdiction: "EU",
      caseNumber: "C-679/18",
      citationKey: "c-679/18",
      decisionDate: "2019-10-02",
      identifiers: [{ type: "case-number", normalizedValue: "c-679/18" }],
    },
    {
      jurisdiction: "SVK",
      caseNumber: "5Obdo/12/2019",
      citationKey: "5obdo/12/2019",
      decisionDate: "2020-02-27",
      identifiers: [{ type: "case-number", normalizedValue: "5obdo/12/2019" }],
    },
    {
      jurisdiction: "CZE",
      caseNumber: "8 As 287/2020-33",
      citationKey: "8as/287/2020-33",
      decisionDate: "2021-03-04",
      identifiers: [
        { type: "case-number", normalizedValue: "8as/287/2020-33" },
      ],
    },
    // A second holder of the EU key, from another court's source.
    {
      jurisdiction: "EU",
      caseNumber: "C-679/2018",
      citationKey: "c-679/2018",
      decisionDate: "2019-10-02",
      identifiers: [{ type: "case-number", normalizedValue: "c-679/2018" }],
    },
  ];
  const statuses = [
    CITATION_RESOLUTION_STATUS.UNMATCHED,
    CITATION_RESOLUTION_STATUS.AMBIGUOUS,
    CITATION_RESOLUTION_STATUS.RESOLVED,
    CITATION_RESOLUTION_STATUS.PENDING,
  ];
  const printings: CitationSeed["identifier"][] = [
    { type: "case-number", normalizedValue: "23cdo/1/22" },
    { type: "case-number", normalizedValue: "23cdo/1/2022" },
    { type: "ecli", normalizedValue: "ecli:cz:ns:2022:23.cdo.1.2022.1" },
    { type: "case-number", normalizedValue: "c-679/2018" },
    { type: "case-number", normalizedValue: "c-679/18" },
    { type: "case-number", normalizedValue: "5obdo/12/19" },
    { type: "case-number", normalizedValue: "8as/287/20-33" },
    { type: "case-number", normalizedValue: "8as/287/2020" },
    null,
  ];
  // A citation names its case by key, except one that printed only an ECLI.
  const citationKeyFor = (identifier: CitationSeed["identifier"]) => {
    if (identifier === null) {
      return "c-679/2018";
    }
    return identifier.type === "ecli" ? null : identifier.normalizedValue;
  };
  const citationSeeds: CitationSeed[] = printings.flatMap((identifier, p) =>
    seeds.flatMap((_, citing) =>
      statuses.map((status, s) => ({
        citing,
        citationKey: citationKeyFor(identifier),
        identifier,
        status,
        cited: p + s,
      })),
    ),
  );
  const { decisions, citationIds } = await storeCorpus(seeds, citationSeeds);
  const everySet = [[0], [1], [2], [3], [4], [0, 1, 2, 3, 4], [1, 4]];
  const tally = emptyTally();
  await expectEquivalent(decisions, everySet, "real dockets", tally);
  expect(tally.revived).toBeGreaterThan(0);
  expect(tally.contested).toBeGreaterThan(0);
  await unkeyCitations(citationIds.filter((_, index) => index % 2 === 0));
  await expectEquivalent(
    decisions,
    everySet,
    "real dockets, half unkeyed",
    tally,
  );
  await runBackfill(5);
  await expectEveryKeyFolded();
  await expectEquivalent(decisions, everySet, "real dockets, repaired", tally);
});

// ---------------------------------------------------------------------------
// The stored key and its one owner.

const keyArbitrary = fc.oneof(
  fc
    .tuple(
      fc.stringMatching(/^[a-zà-ž0-9. /-]{1,20}$/u),
      fc.integer({ min: 1890, max: 2110 }),
      fc.constantFrom("", "-", "-1", "-33", "a", " ", "/4"),
    )
    .map(([head, year, tail]) => `${head}/${String(year)}${tail}`),
  fc
    .string({ unit: "grapheme", minLength: 1, maxLength: 24 })
    .filter((key) => !key.includes("\u0000") && key.trim() === key),
);

test("the trigger's fold is the renderer's, character for character", async () => {
  const { rows } = await client.query<{ source: string }>(
    "SELECT prosrc AS source FROM pg_proc WHERE proname = $1",
    [CITATION_IDENTIFIER_MATCH_KEY_FUNCTION],
  );
  const rendered = dialect.sqlToQuery(
    caseNumberMatchKeySql(
      sql.raw("coalesce(NEW.normalized_identifier_value, NEW.citation_key)"),
    ),
  );
  expect(rendered.params).toEqual([]);
  expect(rows.at(0)?.source).toContain(
    `NEW.identifier_match_key := ${rendered.sql};`,
  );
});

test("every write stores the key caseNumberMatchKey folds, whoever writes it", async () => {
  const { decisions } = await storeCorpus(
    [
      {
        jurisdiction: "CZE",
        caseNumber: "1 As 1/2020",
        citationKey: "1as/1/2020",
        decisionDate: null,
        identifiers: [],
      },
    ],
    [],
  );
  const citing = decisions.at(0)?.id ?? fail("no citing decision");
  const samples = await drawPropertySamples(
    fc.record({
      key: keyArbitrary,
      value: fc.option(keyArbitrary, { nil: null }),
      rewrite: keyArbitrary,
    }),
    { numRuns: 200 },
  );
  const ids = samples.map(() => createSafeId<"caseLawCitation">());
  await db.insert(caseLawCitations).values(
    samples.map(({ value: { key, value } }, index) => ({
      id: ids[index] ?? fail("no id"),
      citingDecisionId: citing,
      citationText: "text",
      citationKey: citationFixtureKeyOf(key),
      identifierType:
        value === null ? null : DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      normalizedIdentifierValue: value,
      // A writer cannot choose the key: the trigger overwrites it.
      identifierMatchKey: "written by the caller",
    })),
  );
  await expectEveryKeyFolded();
  // A rewrite of the key the row falls back to re-derives the stored one.
  for (const [index, { value }] of samples.entries()) {
    // db-await-in-loop: one rewrite per sampled row
    await db
      .update(caseLawCitations)
      .set({ citationKey: citationFixtureKeyOf(value.rewrite) })
      .where(eq(caseLawCitations.id, ids[index] ?? fail("no id")));
  }
  await expectEveryKeyFolded();
  // So does a write that names only the key.
  await db
    .update(caseLawCitations)
    .set({ identifierMatchKey: "set directly" })
    .where(inArray(caseLawCitations.id, ids));
  await expectEveryKeyFolded();
});

// ---------------------------------------------------------------------------
// The queue: enqueued with the write, drained once, never lost, withdrawn
// with an erased decision.

const queued = async () =>
  (
    await db
      .select({ id: caseLawCitationArrivals.id })
      .from(caseLawCitationArrivals)
  ).length;

const statusOf = async (id: SafeId<"caseLawCitation">) =>
  (
    await db
      .select({ status: caseLawCitations.resolutionStatus })
      .from(caseLawCitations)
      .where(eq(caseLawCitations.id, id))
  ).at(0)?.status;

const queueCorpus = async () => {
  const { decisions, citationIds } = await storeCorpus(
    [
      {
        jurisdiction: "CZE",
        caseNumber: "23 Cdo 1/2021",
        citationKey: "23cdo/1/2021",
        decisionDate: "2021-01-01",
        identifiers: [],
      },
      {
        jurisdiction: "CZE",
        caseNumber: "23 Cdo 7/2019",
        citationKey: "23cdo/7/2019",
        decisionDate: "2019-01-01",
        identifiers: [{ type: "case-number", normalizedValue: "23cdo/7/2019" }],
      },
    ],
    [
      {
        citing: 0,
        citationKey: "23cdo/7/19",
        identifier: { type: "case-number", normalizedValue: "23cdo/7/19" },
        status: CITATION_RESOLUTION_STATUS.UNMATCHED,
        cited: 0,
      },
    ],
  );
  const [citing, arriving] = decisions;
  const [waiting] = citationIds;
  return {
    citing: citing ?? fail("no citing decision"),
    arriving: arriving ?? fail("no arriving decision"),
    waiting: waiting ?? fail("no waiting citation"),
  };
};

const enqueue = async (decision: StoredDecision) =>
  await runCitationGraphTransaction(
    db.transaction.bind(db),
    async (tx) =>
      await enqueueCitationArrivals(tx, [
        {
          decisionId: decision.id,
          jurisdiction: decision.jurisdiction,
          decisionDate: decision.decisionDate,
          identifiers: decision.identifiers,
        },
      ]),
  );

/** A decision's removal, inside its resolution write as the erasure owner runs it. */
const removalWrite = async (
  decisionId: SafeId<"caseLawDecision">,
  remove: (tx: CaseLawRemovalTransaction) => Promise<void>,
) =>
  await runCitationGraphTransaction(transactionScopedDb(db), async (tx) => {
    await lockCaseLawDecisionRowsForRemoval({ tx, decisionIds: [decisionId] });
    return await writeDecisionResolution(tx, [decisionId], async (rowTx) => {
      await remove(rowTx);
      return { value: null, written: writtenDecisions([{ id: decisionId }]) };
    });
  });

type DrainTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * A runner whose queue probe commits and whose locked drain fails only after
 * it has taken the arrival and settled what it reopened, as seen inside that
 * transaction, so the rollback undoes real progress.
 */
const failingAfterDrain = (waiting: SafeId<"caseLawCitation">) => {
  let transactions = 0;
  return async <T>(run: (tx: DrainTransaction) => Promise<T>): Promise<T> =>
    await db.transaction(async (tx) => {
      transactions += 1;
      const value = await run(tx);
      if (transactions === 1) {
        return value;
      }
      const left = await tx
        .select({ id: caseLawCitationArrivals.id })
        .from(caseLawCitationArrivals);
      expect(left).toHaveLength(0);
      const settled = await tx
        .select({ status: caseLawCitations.resolutionStatus })
        .from(caseLawCitations)
        .where(eq(caseLawCitations.id, waiting));
      expect(settled.at(0)?.status).toBe(CITATION_RESOLUTION_STATUS.RESOLVED);
      throw new Error("the drain's transaction fails");
    });
};

test("an enqueued arrival is drained once, in the transaction that settles what it reopened", async () => {
  const { arriving, waiting } = await queueCorpus();
  expect(await enqueue(arriving)).toBe(1);
  expect(await queued()).toBe(1);
  // Enqueuing reopens nothing by itself.
  expect(await statusOf(waiting)).toBe(CITATION_RESOLUTION_STATUS.UNMATCHED);

  const drained = await drainCitationArrivals(db.transaction.bind(db));
  expect(drained).toMatchObject({ drained: 1, reopened: 1 });
  expect(await queued()).toBe(0);
  expect(await statusOf(waiting)).toBe(CITATION_RESOLUTION_STATUS.RESOLVED);
  // An empty queue is a no-op.
  expect(await drainCitationArrivals(db.transaction.bind(db))).toEqual({
    drained: 0,
    reopened: 0,
    settled: null,
  });
});

test("a drain that does not commit leaves its arrivals for the next one", async () => {
  const { arriving, waiting } = await queueCorpus();
  await enqueue(arriving);
  const failing = failingAfterDrain(waiting);
  const rejected = await rejectionOf(drainCitationArrivals(failing));
  expect(rejected instanceof Error ? rejected.message : rejected).toBe(
    "the drain's transaction fails",
  );
  expect(await queued()).toBe(1);
  expect(await statusOf(waiting)).toBe(CITATION_RESOLUTION_STATUS.UNMATCHED);
  expect(await drainCitationArrivals(db.transaction.bind(db))).toMatchObject({
    drained: 1,
    reopened: 1,
  });
  expect(await statusOf(waiting)).toBe(CITATION_RESOLUTION_STATUS.RESOLVED);
});

test("the standing walk takes arrivals a failed drain left behind, with no later write", async () => {
  const { arriving, waiting } = await queueCorpus();
  await enqueue(arriving);
  // The write's own drain fails; nothing else is ever written.
  const failing = failingAfterDrain(waiting);
  const rejected = await rejectionOf(drainCitationArrivals(failing));
  expect(rejected instanceof Error ? rejected.message : rejected).toBe(
    "the drain's transaction fails",
  );
  expect(await queued()).toBe(1);
  expect(await statusOf(waiting)).toBe(CITATION_RESOLUTION_STATUS.UNMATCHED);

  const scopedDb: ScopedDb = async (callback) =>
    await db.transaction(async (tx) => await callback(testTransaction(tx)));
  const batch = await tryResolveCitationBatch(scopedDb, { limit: 50 });
  expect(batch).not.toBeNull();
  expect(await queued()).toBe(0);
  expect(await statusOf(waiting)).toBe(CITATION_RESOLUTION_STATUS.RESOLVED);
  // What the arrival settled is counted with the batch.
  expect(batch?.resolved).toBeGreaterThanOrEqual(1);
});

test("an arrival whose reopen keeps failing does not hold the arrivals behind it", async () => {
  const { arriving, waiting } = await queueCorpus();
  // Queued first, and never readable: every drain that takes it fails.
  await db.execute(sql`
    INSERT INTO case_law_citation_arrivals (
      decision_id, identifier_type, match_key, jurisdiction
    ) VALUES (${arriving.id}, 'not-an-identifier-type', 'poison', 'CZE')
  `);
  await enqueue(arriving);
  expect(await queued()).toBe(2);

  const scopedDb: ScopedDb = async (callback) =>
    await db.transaction(async (tx) => await callback(testTransaction(tx)));
  expect(await tryResolveCitationBatch(scopedDb, { limit: 5 })).not.toBeNull();
  // The arrival behind it was drained and settled; the failing one waits.
  expect(await statusOf(waiting)).toBe(CITATION_RESOLUTION_STATUS.RESOLVED);
  expect(await queued()).toBe(1);
  await db.execute(sql`DELETE FROM case_law_citation_arrivals`);
});

/**
 * The erasure up to a publisher removal's stores: the row keeps its key,
 * ECLI, court and date as a tombstone, and loses its text.
 */
const fence = async (decisionId: SafeId<"caseLawDecision">) => {
  const outcome = await redactCaseLawDecision({
    reason: "takedown",
    decisionId,
    scopedDb: transactionScopedDb(db),
    sweepRaw: async () =>
      await Promise.resolve({ type: "swept", legacy: "none" }),
  });
  expect(outcome.unwrap().type).toBe("redacted");
};

/**
 * The publisher removal after the fence, as `removePublisherDecision` runs
 * it: the scrub and every removal store, inside the row's resolution write.
 */
const publisherRemoval = async (decisionId: SafeId<"caseLawDecision">) =>
  await removalWrite(decisionId, async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set({
        analysis: null,
        metadata: {},
        parsedSourceHash: null,
        parsedSourceHashVersion: null,
        parsedSourceRawS3Key: null,
      })
      .where(eq(caseLawDecisions.id, decisionId));
    await removeCaseLawDerivedRowsTx(tx, decisionId);
  });

/** Citations whose target is a decision its publisher removed. */
const citationsToRemoved = async () =>
  (
    await db
      .select({ id: caseLawCitations.id })
      .from(caseLawCitations)
      .innerJoin(
        caseLawDecisions,
        eq(caseLawDecisions.id, caseLawCitations.citedDecisionId),
      )
      .where(isNotNull(caseLawDecisions.redactedAt))
  ).length;

const outcomeOf = async (id: SafeId<"caseLawCitation">) =>
  (
    await db
      .select({
        status: caseLawCitations.resolutionStatus,
        cited: caseLawCitations.citedDecisionId,
      })
      .from(caseLawCitations)
      .where(eq(caseLawCitations.id, id))
  ).at(0);

/** Settle one decision's citations, as ingestion does right after writing them. */
const resolveOwnCitations = async (decisionId: SafeId<"caseLawDecision">) =>
  await runCitationGraphTransaction(
    db.transaction.bind(db),
    async (tx) => await resolveCitationsForDecision(tx, decisionId),
  );

/** One pass of the standing walk from the start. */
const walk = async () =>
  await resolveCitationBatch(transactionScopedDb(db), {
    limit: 50,
    after: null,
  });

/** A decision ingested later, citing "23 Cdo 7/2019" in a pending row. */
const citeLater = async (): Promise<{
  citing: SafeId<"caseLawDecision">;
  citation: SafeId<"caseLawCitation">;
}> => {
  const sourceId = createSafeId<"caseLawSource">();
  const citing = createSafeId<"caseLawDecision">();
  const citation = createSafeId<"caseLawCitation">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: "arrivals-later",
    name: "arrivals later",
  });
  await db.insert(caseLawDecisions).values({
    id: citing,
    sourceId,
    court: "Court",
    country: "CZE",
    language: "cs",
    fulltext: "text",
    caseNumber: "23 Cdo 9/2022",
    citationKey: "23cdo/9/2022",
    decisionDate: "2022-01-01",
    slug: `arrivals-${citing}`,
    languageGroupKey: `arrivals-${citing}`,
  });
  await db.insert(caseLawCitations).values({
    id: citation,
    citingDecisionId: citing,
    citationText: "23 Cdo 7/2019",
    citationKey: citationFixtureKeyOf("23cdo/7/2019"),
    identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    normalizedIdentifierValue: "23cdo/7/2019",
    resolutionStatus: CITATION_RESOLUTION_STATUS.PENDING,
  });
  return { citing, citation };
};

/** A citing decision and two holders of "23 Cdo 7/2019", each by its identifier. */
const twoHolderCorpus = async () => {
  const { decisions, citationIds } = await storeCorpus(
    [
      {
        jurisdiction: "CZE",
        caseNumber: "23 Cdo 1/2021",
        citationKey: "23cdo/1/2021",
        decisionDate: "2021-01-01",
        identifiers: [],
      },
      ...["2019-01-01", "2019-02-01"].map((decisionDate) => ({
        jurisdiction: "CZE" as const,
        caseNumber: "23 Cdo 7/2019",
        citationKey: "23cdo/7/2019",
        decisionDate,
        identifiers: [
          { type: "case-number" as const, normalizedValue: "23cdo/7/2019" },
        ],
      })),
    ],
    [
      {
        citing: 0,
        citationKey: "23cdo/7/2019",
        identifier: { type: "case-number", normalizedValue: "23cdo/7/2019" },
        status: CITATION_RESOLUTION_STATUS.PENDING,
        cited: 0,
      },
    ],
  );
  const [citing, removed, remaining] = decisions;
  const [citation] = citationIds;
  return {
    citing: (citing ?? fail("no citing decision")).id,
    removed: (removed ?? fail("no removed holder")).id,
    remaining: (remaining ?? fail("no remaining holder")).id,
    citation: citation ?? fail("no citation"),
  };
};

test("removed identifiers withdraw a decision's queued arrivals, and what the resolution write queues finds no holder in the tombstone", async () => {
  const { arriving, waiting } = await queueCorpus();
  await enqueue(arriving);
  await fence(arriving.id);
  // The stores run inside the resolution write, as the erasure owner runs them.
  let afterStores: number | undefined;
  await removalWrite(arriving.id, async (tx) => {
    await CASE_LAW_REMOVAL_STORES.case_law_decision_identifiers.erase(
      tx,
      arriving.id,
    );
    await CASE_LAW_REMOVAL_STORES.case_law_citation_arrivals.erase(
      tx,
      arriving.id,
    );
    afterStores = (
      await tx
        .select({ id: caseLawCitationArrivals.id })
        .from(caseLawCitationArrivals)
    ).length;
  });
  // The stores withdrew the queued arrival; the write then queued the
  // identifiers the decision held, which revive what they left unmatched.
  expect(afterStores).toBe(0);
  expect(await queued()).toBe(1);
  expect(await drainCitationArrivals(db.transaction.bind(db))).toMatchObject({
    drained: 1,
  });
  expect(await queued()).toBe(0);
  // The tombstone keeps its citation key, which no identifier covers any
  // more; it still answers nothing.
  expect(await outcomeOf(waiting)).toEqual({
    status: CITATION_RESOLUTION_STATUS.UNMATCHED,
    cited: null,
  });
  await walk();
  expect(await statusOf(waiting)).toBe(CITATION_RESOLUTION_STATUS.UNMATCHED);
  expect(await citationsToRemoved()).toBe(0);
});

test("a removed holder leaves the citation it made ambiguous to the holder that remains", async () => {
  const { citing, removed, remaining, citation } = await twoHolderCorpus();
  await resolveOwnCitations(citing);
  expect(await outcomeOf(citation)).toEqual({
    status: CITATION_RESOLUTION_STATUS.AMBIGUOUS,
    cited: null,
  });
  await fence(removed);
  await publisherRemoval(removed);
  await drainCitationArrivals(db.transaction.bind(db));
  expect(await outcomeOf(citation)).toEqual({
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
    cited: remaining,
  });
  // A decision ingested afterwards, and the walk, find the same one holder.
  const later = await citeLater();
  await resolveOwnCitations(later.citing);
  expect(await outcomeOf(later.citation)).toEqual({
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
    cited: remaining,
  });
  await walk();
  expect(await citationsToRemoved()).toBe(0);
});

test("with no other holder, a citation made after the removal stays unmatched", async () => {
  const { arriving } = await queueCorpus();
  await fence(arriving.id);
  await publisherRemoval(arriving.id);
  await drainCitationArrivals(db.transaction.bind(db));
  const later = await citeLater();
  await resolveOwnCitations(later.citing);
  expect(await outcomeOf(later.citation)).toEqual({
    status: CITATION_RESOLUTION_STATUS.UNMATCHED,
    cited: null,
  });
  await walk();
  expect(await statusOf(later.citation)).toBe(
    CITATION_RESOLUTION_STATUS.UNMATCHED,
  );
  expect(await citationsToRemoved()).toBe(0);
});

test("a fenced holder answers nothing while its identifiers remain", async () => {
  // Between the fence and the removal stores the identifier rows still name
  // the decision; the identifier join must not take it either.
  const { citing, removed, remaining, citation } = await twoHolderCorpus();
  await fence(removed);
  await resolveOwnCitations(citing);
  expect(await outcomeOf(citation)).toEqual({
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
    cited: remaining,
  });
  await walk();
  expect(await citationsToRemoved()).toBe(0);
});

/** The rule and target a citation's row now holds, or undefined once it is gone. */
const linkOf = async (id: SafeId<"caseLawCitation">) =>
  (
    await db
      .select({
        status: caseLawCitations.resolutionStatus,
        rule: caseLawCitations.resolutionRuleId,
        cited: caseLawCitations.citedDecisionId,
      })
      .from(caseLawCitations)
      .where(eq(caseLawCitations.id, id))
  ).at(0);

test("another decision's citation drawn to a removed holder is kept and answered by the one that remains", async () => {
  const { citing, removed, remaining, citation } = await twoHolderCorpus();
  // The text dates the removed holder, which the date rule links.
  await db
    .update(caseLawCitations)
    .set({ citedDecisionDate: "2019-01-01" })
    .where(eq(caseLawCitations.id, citation));
  await resolveOwnCitations(citing);
  expect(await linkOf(citation)).toEqual({
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
    rule: CITATION_RESOLUTION_RULE.DECISION_DATE,
    cited: removed,
  });
  await fence(removed);
  await publisherRemoval(removed);
  // The removal write answers it itself: the row stays, unlinked from the
  // tombstone, and the one remaining holder takes it before any drain.
  const answered = {
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
    rule: CITATION_RESOLUTION_RULE.UNIQUE_KEY,
    cited: remaining,
  };
  expect(await citationsToRemoved()).toBe(0);
  expect(await linkOf(citation)).toEqual(answered);
  await drainCitationArrivals(db.transaction.bind(db));
  expect(await linkOf(citation)).toEqual(answered);
});

test("a removal answers its cited holder's citations up to the settle cap and leaves the rest keyed for the walk", async () => {
  const { citing, removed, remaining, citation } = await twoHolderCorpus();
  const past = 5;
  const extra = Array.from(
    { length: CITATION_ARRIVAL_SETTLE_CAP + past - 1 },
    () => createSafeId<"caseLawCitation">(),
  );
  await db.insert(caseLawCitations).values(
    extra.map((id) => ({
      id,
      citingDecisionId: citing,
      citationText: "23 Cdo 7/2019",
      citationKey: citationFixtureKeyOf("23cdo/7/2019"),
      identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      normalizedIdentifierValue: "23cdo/7/2019",
      resolutionStatus: CITATION_RESOLUTION_STATUS.PENDING,
    })),
  );
  const all = [citation, ...extra];
  // The texts date the removed holder, which the date rule links.
  await db
    .update(caseLawCitations)
    .set({ citedDecisionDate: "2019-01-01" })
    .where(inArray(caseLawCitations.id, all));
  await resolveOwnCitations(citing);
  const holderNames = new Map<string | null, string>([
    [removed, "removed"],
    [remaining, "remaining"],
  ]);
  const linkCounts = async () =>
    Object.fromEntries(
      (
        await db
          .select({
            status: caseLawCitations.resolutionStatus,
            cited: caseLawCitations.citedDecisionId,
            count: sql<number>`count(*)::int`,
          })
          .from(caseLawCitations)
          .where(inArray(caseLawCitations.id, all))
          .groupBy(
            caseLawCitations.resolutionStatus,
            caseLawCitations.citedDecisionId,
          )
      ).map(({ status, cited, count }) => [
        `${status}:${holderNames.get(cited) ?? String(cited)}`,
        count,
      ]),
    );
  expect(await linkCounts()).toEqual({
    "resolved:removed": CITATION_ARRIVAL_SETTLE_CAP + past,
  });
  // The fence unlinks every row: those past the cap are pending, unlinked
  // and keyed, which is what the walk reads, so none waits for a host queue.
  const fenced = {
    "resolved:remaining": CITATION_ARRIVAL_SETTLE_CAP,
    "pending:null": past,
  };
  await fence(removed);
  expect(await linkCounts()).toEqual(fenced);
  expect(await db.$count(caseLawCitationHostReopens)).toBe(0);
  await publisherRemoval(removed);
  expect(await linkCounts()).toEqual(fenced);
  const unsettled = await db
    .select({ id: caseLawCitations.id })
    .from(caseLawCitations)
    .where(
      sql`${inArray(caseLawCitations.id, all)} AND ${unsettledCitationSql({
        resolutionStatus: caseLawCitations.resolutionStatus,
        citedDecisionId: caseLawCitations.citedDecisionId,
        citationKey: caseLawCitations.citationKey,
      })}`,
    );
  expect(unsettled).toHaveLength(past);
  await walk();
  expect(await linkCounts()).toEqual({
    "resolved:remaining": CITATION_ARRIVAL_SETTLE_CAP + past,
  });
});

test.each([
  { name: "without a key", country: "CZE", isKeyed: false },
  // No policy declares the country, so no resolver answers its citations.
  { name: "from an undeclared country", country: "XXX", isKeyed: true },
])(
  "a citation $name keeps no link to a removed decision",
  async ({ country, isKeyed }) => {
    const { arriving } = await queueCorpus();
    const later = await citeLater();
    await db
      .update(caseLawDecisions)
      .set({ country })
      .where(eq(caseLawDecisions.id, later.citing));
    await db
      .update(caseLawCitations)
      .set({
        ...(isKeyed
          ? {}
          : {
              citationKey: null,
              identifierType: null,
              normalizedIdentifierValue: null,
            }),
        citedDecisionId: arriving.id,
        resolutionStatus: CITATION_RESOLUTION_STATUS.RESOLVED,
      })
      .where(eq(caseLawCitations.id, later.citation));
    await fence(arriving.id);
    expect(await outcomeOf(later.citation)).toEqual({
      status: CITATION_RESOLUTION_STATUS.PENDING,
      cited: null,
    });
    expect(await citationsToRemoved()).toBe(0);
  },
);

test("another decision's citation drawn to a removed sole holder is kept and left unmatched", async () => {
  const { arriving } = await queueCorpus();
  const later = await citeLater();
  await resolveOwnCitations(later.citing);
  expect(await outcomeOf(later.citation)).toEqual({
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
    cited: arriving.id,
  });
  // A pending row an earlier reopen left linked, with no key the resolver
  // could answer it by.
  const unkeyed = createSafeId<"caseLawCitation">();
  await db.insert(caseLawCitations).values({
    id: unkeyed,
    citingDecisionId: later.citing,
    citationText: "unkeyed",
    resolutionStatus: CITATION_RESOLUTION_STATUS.PENDING,
    citedDecisionId: arriving.id,
  });
  await db.execute(
    sql`SELECT refresh_decision_citation_stats(${later.citing}::uuid)`,
  );
  await fence(arriving.id);
  await publisherRemoval(arriving.id);
  // The citing decision's totals count both citations as unresolved and
  // credit nothing to the removed decision, as a recount does.
  const unresolvedOnly = [
    {
      direction: "outgoing" as const,
      relatedCountry: null,
      relatedSourceId: null,
      count: 2,
    },
  ];
  const statsOf = async () =>
    await db
      .select({
        direction: caseLawDecisionCitationStats.direction,
        relatedCountry: caseLawDecisionCitationStats.relatedCountry,
        relatedSourceId: caseLawDecisionCitationStats.relatedSourceId,
        count: caseLawDecisionCitationStats.count,
      })
      .from(caseLawDecisionCitationStats)
      .where(eq(caseLawDecisionCitationStats.decisionId, later.citing));
  expect(await statsOf()).toEqual(unresolvedOnly);
  await db.execute(
    sql`SELECT refresh_decision_citation_stats(${later.citing}::uuid)`,
  );
  expect(await statsOf()).toEqual(unresolvedOnly);
  await drainCitationArrivals(db.transaction.bind(db));
  expect(await linkOf(later.citation)).toEqual({
    status: CITATION_RESOLUTION_STATUS.UNMATCHED,
    rule: null,
    cited: null,
  });
  expect(await linkOf(unkeyed)).toEqual({
    status: CITATION_RESOLUTION_STATUS.PENDING,
    rule: null,
    cited: null,
  });
  await walk();
  expect(await citationsToRemoved()).toBe(0);
});

test("a deleted decision takes its queued arrivals with it", async () => {
  const { arriving } = await queueCorpus();
  await enqueue(arriving);
  await db.delete(caseLawDecisions).where(eq(caseLawDecisions.id, arriving.id));
  expect(await queued()).toBe(0);
});

test("a withdrawn citation is neither revived nor counted", async () => {
  const { citing, arriving, waiting } = await queueCorpus();
  await enqueue(arriving);
  // The citing decision's erasure removes the citations it makes.
  await removalWrite(citing.id, async (tx) => {
    await CASE_LAW_REMOVAL_STORES.case_law_citations.erase(tx, citing.id);
  });
  expect(await statusOf(waiting)).toBeUndefined();
  expect(await drainCitationArrivals(db.transaction.bind(db))).toMatchObject({
    drained: 1,
    reopened: 0,
  });
});

test("a decision arriving across the border settles only the citations that named its state", async () => {
  // Two Slovak decisions cite "29 Cdo 3317/2007" before the corpus holds it:
  // one names the Czech Supreme Court, one prints the bare docket.
  const { decisions, citationIds } = await storeCorpus(
    [
      {
        jurisdiction: "SVK",
        caseNumber: "III. ÚS 603/2017",
        citationKey: "iiius/603/2017",
        decisionDate: "2018-03-27",
        identifiers: [],
      },
      {
        jurisdiction: "SVK",
        caseNumber: "3 Cdo 18/2016",
        citationKey: "3cdo/18/2016",
        decisionDate: "2017-01-01",
        identifiers: [],
      },
      {
        jurisdiction: "CZE",
        caseNumber: "29 Cdo 3317/2007",
        citationKey: "29cdo/3317/2007",
        decisionDate: "2009-06-24",
        identifiers: [
          { type: "case-number", normalizedValue: "29cdo/3317/2007" },
        ],
      },
    ],
    [
      {
        citing: 0,
        citationKey: "29cdo/3317/2007",
        identifier: { type: "case-number", normalizedValue: "29cdo/3317/2007" },
        status: CITATION_RESOLUTION_STATUS.UNMATCHED,
        cited: 0,
        courtCountry: "CZE",
      },
      {
        citing: 1,
        citationKey: "29cdo/3317/2007",
        identifier: { type: "case-number", normalizedValue: "29cdo/3317/2007" },
        status: CITATION_RESOLUTION_STATUS.UNMATCHED,
        cited: 0,
      },
    ],
  );
  const arriving = decisions[2] ?? fail("no arriving decision");
  const [named, bare] = citationIds;
  expect(await enqueue(arriving)).toBe(1);
  expect(await drainCitationArrivals(db.transaction.bind(db))).toMatchObject({
    drained: 1,
    reopened: 1,
  });
  expect(await statusOf(named ?? fail("no named citation"))).toBe(
    CITATION_RESOLUTION_STATUS.RESOLVED,
  );
  expect(await statusOf(bare ?? fail("no bare citation"))).toBe(
    CITATION_RESOLUTION_STATUS.UNMATCHED,
  );
});

test("a Court of Human Rights decision arriving settles the citations that print its ECLI, not its number", async () => {
  const ecli = {
    type: "ecli" as const,
    normalizedValue: "ceechr20180405jud004016012",
  };
  const applicationNumber = {
    type: "case-number" as const,
    normalizedValue: "40160/12",
  };
  const { decisions, citationIds } = await storeCorpus(
    [
      {
        jurisdiction: "CZE",
        caseNumber: "III. ÚS 604/2019",
        citationKey: "iiius/604/2019",
        decisionDate: "2019-03-27",
        identifiers: [],
      },
      {
        jurisdiction: "COE",
        caseNumber: "40160/12",
        citationKey: applicationNumber.normalizedValue,
        decisionDate: "2018-04-05",
        identifiers: [ecli, applicationNumber],
      },
    ],
    [
      {
        citing: 0,
        citationKey: ecli.normalizedValue,
        identifier: ecli,
        status: CITATION_RESOLUTION_STATUS.UNMATCHED,
        cited: 0,
      },
      {
        citing: 0,
        citationKey: applicationNumber.normalizedValue,
        identifier: applicationNumber,
        status: CITATION_RESOLUTION_STATUS.UNMATCHED,
        cited: 0,
      },
    ],
  );
  const [byEcli, byNumber] = citationIds;
  expect(await enqueue(decisions[1] ?? fail("no arriving decision"))).toBe(2);
  expect(await drainCitationArrivals(db.transaction.bind(db))).toMatchObject({
    drained: 2,
    reopened: 1,
  });
  expect(await statusOf(byEcli ?? fail("no ECLI citation"))).toBe(
    CITATION_RESOLUTION_STATUS.RESOLVED,
  );
  expect(await statusOf(byNumber ?? fail("no number citation"))).toBe(
    CITATION_RESOLUTION_STATUS.UNMATCHED,
  );
});

// ---------------------------------------------------------------------------
// The resolution write: whatever a decision write changes that resolution
// reads is queued or reopened in the same transaction, by whichever writer.

const resolutionWrite = async (
  decisionIds: readonly SafeId<"caseLawDecision">[],
  write: (
    tx: DecisionResolutionWriteTransaction<
      CitationGraphTransaction<DrainTransaction>
    >,
  ) => Promise<unknown>,
  holderReopen: "settle" | "keep-links" = "settle",
) =>
  await runCitationGraphTransaction(db.transaction.bind(db), async (tx) => {
    await lockCaseLawDecisionRowsForRemoval({ tx, decisionIds });
    return await writeDecisionResolution(
      tx,
      decisionIds,
      async (rowTx) => {
        await write(rowTx);
        return {
          value: null,
          written: writtenDecisions(decisionIds.map((id) => ({ id }))),
        };
      },
      { recordReopened: () => undefined, holderReopen },
    );
  });

/** Each citation's status and target, in the order given. */
const linksOf = async (ids: readonly SafeId<"caseLawCitation">[]) => {
  const rows = new Map(
    (
      await db
        .select({
          id: caseLawCitations.id,
          status: caseLawCitations.resolutionStatus,
          cited: caseLawCitations.citedDecisionId,
        })
        .from(caseLawCitations)
        .where(inArray(caseLawCitations.id, [...ids]))
    ).map(({ id, status, cited }) => [id, { status, cited }]),
  );
  return ids.map((id) => rows.get(id));
};

const SHARED_KEY = {
  caseNumber: "23 Cdo 7/2019",
  citationKey: "23cdo/7/2019",
  identifiers: [
    { type: "case-number" as const, normalizedValue: "23cdo/7/2019" },
  ],
};

test("a holder write keeps the links its settle cap leaves to the host queue", async () => {
  const past = 3;
  const { decisions, citationIds } = await storeCorpus(
    [
      {
        jurisdiction: "CZE",
        caseNumber: "23 Cdo 1/2021",
        citationKey: "23cdo/1/2021",
        decisionDate: "2021-01-01",
        identifiers: [],
      },
      { jurisdiction: "CZE", decisionDate: "2019-01-01", ...SHARED_KEY },
    ],
    Array.from({ length: CITATION_ARRIVAL_SETTLE_CAP + past }, () => ({
      citing: 0,
      citationKey: SHARED_KEY.citationKey,
      identifier: SHARED_KEY.identifiers[0] ?? null,
      status: CITATION_RESOLUTION_STATUS.RESOLVED,
      cited: 1,
    })),
  );
  const holder = decisions[1] ?? fail("no holder");
  await resolutionWrite([holder.id], async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set({ court: "Renamed Court" })
      .where(eq(caseLawDecisions.id, holder.id));
  });
  // The first page was answered again in the write; the rest wait behind
  // the host queue, still linked, for its drain.
  const links = await linksOf(citationIds);
  expect(links.filter((link) => link?.cited === holder.id)).toHaveLength(
    citationIds.length,
  );
  expect(
    links.filter(
      (link) => link?.status === CITATION_RESOLUTION_STATUS.RESOLVED,
    ),
  ).toHaveLength(citationIds.length);
  expect(
    await db
      .select({ host: caseLawCitationHostReopens.hostDecisionId })
      .from(caseLawCitationHostReopens),
  ).toEqual([{ host: holder.id }]);
});

test("a judgment's links follow the version held with its text", async () => {
  const { decisions, citationIds } = await storeCorpus(
    [
      {
        jurisdiction: "CZE",
        caseNumber: "23 Cdo 1/2021",
        citationKey: "23cdo/1/2021",
        decisionDate: "2021-01-01",
        identifiers: [],
      },
      { jurisdiction: "CZE", decisionDate: "2019-01-01", ...SHARED_KEY },
      { jurisdiction: "CZE", decisionDate: "2019-01-01", ...SHARED_KEY },
    ],
    [
      {
        citing: 0,
        citationKey: SHARED_KEY.citationKey,
        identifier: SHARED_KEY.identifiers[0] ?? null,
        status: CITATION_RESOLUTION_STATUS.RESOLVED,
        cited: 1,
      },
    ],
  );
  // One judgment in the citing decision's language and in another.
  const holder = decisions[1] ?? fail("no holder");
  const other = decisions[2] ?? fail("no other version");
  await db
    .update(caseLawDecisions)
    .set({ languageGroupKey: "one-judgment" })
    .where(inArray(caseLawDecisions.id, [holder.id, other.id]));
  await db
    .update(caseLawDecisions)
    .set({ language: "fr" })
    .where(eq(caseLawDecisions.id, other.id));
  const holdText = async (held: boolean) => {
    await resolutionWrite([holder.id], async (tx) => {
      await tx
        .update(caseLawDecisions)
        .set({
          metadata: held
            ? {}
            : metadataMarkedListingOnly(caseLawDecisions.metadata),
        })
        .where(eq(caseLawDecisions.id, holder.id));
    });
    await drainCitationArrivals(db.transaction.bind(db));
    return await linksOf(citationIds);
  };
  const linkedTo = (decision: StoredDecision) => [
    { status: CITATION_RESOLUTION_STATUS.RESOLVED, cited: decision.id },
  ];
  expect(await holdText(false)).toEqual(linkedTo(other));
  expect(await holdText(true)).toEqual(linkedTo(holder));
  expect(await holdText(false)).toEqual(linkedTo(other));
});

/** What a resolution write left for the drains. */
const reopenQueues = async () => ({
  arrivals: await queued(),
  keys: await db.$count(caseLawCitationKeyReopens),
  hosts: await db.$count(caseLawCitationHostReopens),
});

test("text arriving for decisions with no other version reopens nothing", async () => {
  const count = 40;
  const { decisions, citationIds } = await storeCorpus(
    [
      {
        jurisdiction: "CZE",
        caseNumber: "23 Cdo 1/2021",
        citationKey: "23cdo/1/2021",
        decisionDate: "2021-01-01",
        identifiers: [],
      },
      ...Array.from({ length: count }, (_, index) => {
        const key = `23cdo/${String(index + 10)}/2019`;
        return {
          jurisdiction: "CZE" as const,
          caseNumber: key,
          citationKey: key,
          decisionDate: "2019-01-01",
          identifiers: [
            {
              type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
              normalizedValue: key,
            },
          ],
        };
      }),
    ],
    Array.from({ length: count }, (_, index) => {
      const key = `23cdo/${String(index + 10)}/2019`;
      return {
        citing: 0,
        citationKey: key,
        identifier: {
          type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
          normalizedValue: key,
        },
        status: CITATION_RESOLUTION_STATUS.RESOLVED,
        cited: index + 1,
      };
    }),
  );
  const held = decisions.slice(1).map(({ id }) => id);
  // A quarter carry no group key, and a quarter are rulings of one language
  // grouped by their docket. The rest are each alone in a group, as ingestion
  // stores a decision published in one language.
  await db
    .update(caseLawDecisions)
    .set({ languageGroupKey: null })
    .where(inArray(caseLawDecisions.id, held.slice(0, count / 4)));
  await db
    .update(caseLawDecisions)
    .set({ languageGroupKey: "one-docket" })
    .where(inArray(caseLawDecisions.id, held.slice(-count / 4)));
  const citations = async () =>
    await db
      .select()
      .from(caseLawCitations)
      .where(inArray(caseLawCitations.id, citationIds))
      .orderBy(caseLawCitations.id);
  const untouched = await citations();
  for (const metadata of [
    metadataMarkedListingOnly(caseLawDecisions.metadata),
    {},
  ]) {
    // db-await-in-loop: the text goes, then arrives, on the same rows
    const written = await resolutionWrite(held, async (tx) => {
      await tx
        .update(caseLawDecisions)
        .set({ metadata })
        .where(inArray(caseLawDecisions.id, held));
    });
    expect(written.reopened).toEqual({
      reopened: 0,
      citationIds: [],
      queuedHosts: 0,
    });
    expect(await reopenQueues()).toEqual({ arrivals: 0, keys: 0, hosts: 0 });
    expect(await citations()).toEqual(untouched);
  }
});

test("a changed decision announces each identifier it keeps once", async () => {
  const { decisions } = await storeCorpus(
    [{ jurisdiction: "CZE", decisionDate: "2019-01-01", ...SHARED_KEY }],
    [],
  );
  const holder = decisions[0] ?? fail("no holder");
  await resolutionWrite([holder.id], async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set({ court: "Renamed Court" })
      .where(eq(caseLawDecisions.id, holder.id));
  });
  expect(await queued()).toBe(SHARED_KEY.identifiers.length);
});

const versionsArbitrary = fc.record({
  holders: fc.array(
    fc.record({
      // Mostly versions of one judgment, and mostly older than the citing
      // decision: competing judgments leave the citation ambiguous, and a
      // later one out of reach, so neither has a link to move.
      judgment: fc.constantFrom("first", "first", "first", "second", null),
      language: fc.constantFrom("cs", "sk", "fr"),
      decisionDate: fc.constantFrom(
        "2019-01-01",
        "2019-01-01",
        "2019-01-01",
        "2022-01-01",
      ),
      decisionType: fc.constantFrom(null, "rozsudek", "usnesení", "nález"),
      isListingOnly: fc.boolean(),
    }),
    { minLength: 2, maxLength: 6 },
  ),
  hints: fc.array(
    fc.constantFrom(
      null,
      CITATION_DECISION_TYPE_HINT.JUDGMENT,
      CITATION_DECISION_TYPE_HINT.ORDER,
    ),
    { minLength: 2, maxLength: 4 },
  ),
  flips: fc.array(fc.nat(), { minLength: 3, maxLength: 8 }),
});

const DECISION_TYPES = [null, "rozsudek", "usnesení", "nález"] as const;

/**
 * A judgment's versions, and rulings that join and leave its group or are
 * removed. Those are mostly later than the citing decision: out of its reach,
 * one moves a link only by what it makes of the group, where an earlier one
 * also competes for the citation.
 */
const regroupingsArbitrary = fc.record({
  versions: fc.uniqueArray(
    fc.record({
      judgment: fc.constant("first"),
      language: fc.constantFrom("cs", "sk", "fr"),
      decisionDate: fc.constant("2019-01-01"),
      decisionType: fc.constantFrom(...DECISION_TYPES),
      isListingOnly: fc.constantFrom(true, true, false),
    }),
    { minLength: 2, maxLength: 3, selector: ({ language }) => language },
  ),
  rulings: fc.array(
    fc.record({
      judgment: fc.constantFrom(null, "first", "first", "first"),
      language: fc.constantFrom("cs", "sk", "fr"),
      decisionDate: fc.constantFrom(
        "2022-01-01",
        "2022-01-01",
        "2022-01-01",
        "2022-01-01",
        "2019-01-01",
      ),
      decisionType: fc.constantFrom(...DECISION_TYPES),
      isListingOnly: fc.boolean(),
    }),
    { minLength: 1, maxLength: 4 },
  ),
  hints: fc.array(
    fc.constantFrom(
      null,
      CITATION_DECISION_TYPE_HINT.JUDGMENT,
      CITATION_DECISION_TYPE_HINT.ORDER,
    ),
    { minLength: 2, maxLength: 4 },
  ),
  steps: fc.array(
    fc.record({
      at: fc.nat(),
      of: fc.constantFrom("rulings", "rulings", "rulings", "versions"),
      judgment: fc.constantFrom(null, "first", "first", "second"),
      isRemoval: fc.boolean(),
    }),
    { minLength: 3, maxLength: 6 },
  ),
});

type StoredVersion = {
  judgment: string | null;
  language: string;
  decisionDate: string;
  decisionType: string | null;
  isListingOnly: boolean;
};

/** The given holders, and one 2021 decision citing their shared docket. */
const storeVersions = async ({
  holders,
  hints,
}: {
  holders: readonly StoredVersion[];
  hints: readonly (CitationDecisionTypeHint | null)[];
}) => {
  const { decisions, citationIds } = await storeCorpus(
    [
      {
        jurisdiction: "CZE",
        caseNumber: "23 Cdo 1/2021",
        citationKey: "23cdo/1/2021",
        decisionDate: "2021-01-01",
        identifiers: [],
      },
      ...holders.map(({ decisionDate }) => ({
        jurisdiction: "CZE" as const,
        decisionDate,
        ...SHARED_KEY,
      })),
    ],
    hints.map(() => ({
      citing: 0,
      citationKey: SHARED_KEY.citationKey,
      identifier: SHARED_KEY.identifiers[0] ?? null,
      status: CITATION_RESOLUTION_STATUS.PENDING,
      cited: 1,
    })),
  );
  const held = decisions.slice(1);
  for (const [index, holder] of holders.entries()) {
    const { id } = held[index] ?? fail("no holder");
    // db-await-in-loop: each version is described on its own
    await db
      .update(caseLawDecisions)
      .set({
        language: holder.language,
        languageGroupKey: holder.judgment ?? id,
        decisionType: holder.decisionType,
        metadata: holder.isListingOnly
          ? metadataMarkedListingOnly(caseLawDecisions.metadata)
          : {},
      })
      .where(eq(caseLawDecisions.id, id));
  }
  for (const [index, citedDecisionTypeHint] of hints.entries()) {
    // db-await-in-loop: each citation is described on its own
    await db
      .update(caseLawCitations)
      .set({ citedDecisionTypeHint })
      .where(
        eq(caseLawCitations.id, citationIds[index] ?? fail("no citation")),
      );
  }
  return { held, citationIds };
};

type StoredLinks = Awaited<ReturnType<typeof linksOf>>;

/** The links the walk gives the citations with nothing decided before. */
const freshLinksOf = async (
  citationIds: readonly SafeId<"caseLawCitation">[],
): Promise<StoredLinks> => {
  await db
    .update(caseLawCitations)
    .set({
      resolutionStatus: CITATION_RESOLUTION_STATUS.PENDING,
      resolutionRuleId: null,
      citedDecisionId: null,
    })
    .where(inArray(caseLawCitations.id, [...citationIds]));
  await walk();
  return await linksOf(citationIds);
};

const movedBetween = (before: StoredLinks, after: StoredLinks): number =>
  after.filter((link, position) => link?.cited !== before[position]?.cited)
    .length;

// timeout: stores several generated corpora and resolves each after every flip.
test(
  "stored links follow every gain and loss of text as a fresh resolution would",
  async () => {
    let moved = 0;
    for (const { value, label } of await drawPropertySamples(
      versionsArbitrary,
      {
        numRuns: 20,
        seed: 20_261_215,
      },
    )) {
      // db-await-in-loop: one corpus at a time, through its whole history
      const { held, citationIds } = await storeVersions(value);
      const listingOnly = value.holders.map(
        ({ isListingOnly }) => isListingOnly,
      );
      let links = await freshLinksOf(citationIds);
      for (const flip of value.flips) {
        const index = flip % held.length;
        const { id } = held[index] ?? fail("no holder");
        const isListingOnly = !listingOnly[index];
        listingOnly[index] = isListingOnly;
        const judgment = value.holders[index]?.judgment ?? null;
        const group = value.holders.flatMap((holder, position) =>
          judgment !== null && holder.judgment === judgment
            ? [{ position, language: holder.language }]
            : [],
        );
        const others = group.filter(({ position }) => position !== index);
        const holdsVersions =
          others.length > 0 &&
          new Set(group.map(({ language }) => language)).size === group.length;
        // A version that lost its text may lose its own links; one that gained
        // it may take the other versions'. No other link is decided again.
        const mayMove = new Set<string | undefined>(
          isListingOnly
            ? [id]
            : others.map(({ position }) => held[position]?.id),
        );
        const expectedReopened = holdsVersions
          ? links.filter(
              (link) =>
                link?.cited !== null &&
                link?.cited !== undefined &&
                mayMove.has(link.cited),
            ).length
          : 0;
        // db-await-in-loop: each step starts from the links the last one left
        const written = await resolutionWrite([id], async (tx) => {
          await tx
            .update(caseLawDecisions)
            .set({
              metadata: isListingOnly
                ? metadataMarkedListingOnly(caseLawDecisions.metadata)
                : {},
            })
            .where(eq(caseLawDecisions.id, id));
        });
        expect(written.reopened.reopened, label).toBe(expectedReopened);
        const stored = await linksOf(citationIds);
        expect(await reopenQueues(), label).toEqual({
          arrivals: 0,
          keys: 0,
          hosts: 0,
        });
        expect(stored, label).toEqual(await freshLinksOf(citationIds));
        // Text decides no citation's status, only the version it opens.
        expect(
          stored.map((link) => link?.status),
          label,
        ).toEqual(links.map((link) => link?.status));
        moved += movedBetween(links, stored);
        links = stored;
      }
    }
    // Not vacuous: the histories moved many links between versions.
    expect(moved).toBeGreaterThan(10);
  },
  { timeout: 120_000 },
);

/** A resolution write that moves one decision to another language group. */
const regroup = async (
  id: SafeId<"caseLawDecision">,
  languageGroupKey: string,
) => {
  const written = await resolutionWrite([id], async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set({ languageGroupKey })
      .where(eq(caseLawDecisions.id, id));
  });
  return written.reopened.reopened;
};

test("a ruling joining or leaving a group decides its links again whatever its date", async () => {
  const docket = "first";
  const version = { judgment: docket, decisionType: null } as const;
  const { held, citationIds } = await storeVersions({
    holders: [
      {
        ...version,
        language: "cs",
        decisionDate: "2019-01-01",
        isListingOnly: true,
      },
      {
        ...version,
        language: "fr",
        decisionDate: "2019-01-01",
        isListingOnly: false,
      },
      // After the citing decision, so no arrival of it reaches the citation.
      {
        ...version,
        judgment: null,
        language: "cs",
        decisionDate: "2022-01-01",
        isListingOnly: false,
      },
    ],
    hints: [null],
  });
  const listed = held[0] ?? fail("no listed version");
  const published = held[1] ?? fail("no published version");
  const later = held[2] ?? fail("no later ruling");
  const linkedTo = ({ id }: StoredDecision) => [
    { status: CITATION_RESOLUTION_STATUS.RESOLVED, cited: id },
  ];
  expect(await freshLinksOf(citationIds)).toEqual(linkedTo(published));

  // Two rulings of one language: the docket's group holds no versions.
  expect(await regroup(later.id, docket)).toBe(1);
  expect(await linksOf(citationIds)).toEqual(linkedTo(listed));
  expect(await freshLinksOf(citationIds)).toEqual(linkedTo(listed));

  expect(await regroup(later.id, later.id)).toBe(1);
  expect(await linksOf(citationIds)).toEqual(linkedTo(published));

  // A removed ruling leaves the group with its row still there: what remains
  // is one judgment in its versions, and its links open the published one.
  await regroup(later.id, docket);
  expect(await linksOf(citationIds)).toEqual(linkedTo(listed));
  await fence(later.id);
  expect(await linksOf(citationIds)).toEqual(linkedTo(published));
  expect(await freshLinksOf(citationIds)).toEqual(linkedTo(published));

  // The row's later deletion finds the group as the removal left it.
  await resolutionWrite([later.id], async (tx) => {
    await tx
      .delete(caseLawDecisionIdentifiers)
      .where(eq(caseLawDecisionIdentifiers.decisionId, later.id));
    await tx.delete(caseLawDecisions).where(eq(caseLawDecisions.id, later.id));
  });
  expect(await linksOf(citationIds)).toEqual(linkedTo(published));
});

test("a ruling whose text is withdrawn stays one of its group's rulings", async () => {
  const version = {
    judgment: "first",
    decisionType: null,
    decisionDate: "2019-01-01",
  } as const;
  const { held, citationIds } = await storeVersions({
    holders: [
      { ...version, language: "cs", isListingOnly: true },
      { ...version, language: "cs", isListingOnly: false },
      { ...version, language: "fr", isListingOnly: false },
    ],
    hints: [null],
  });
  const withdrawn = held[0] ?? fail("no withdrawn ruling");
  const linked = [
    { status: CITATION_RESOLUTION_STATUS.RESOLVED, cited: withdrawn.id },
  ];
  expect(await freshLinksOf(citationIds)).toEqual(linked);
  const outcome = await withdrawCaseLawDecisionDocument({
    decisionId: withdrawn.id,
    removal: DOCUMENT_REMOVAL.SUPPLEMENT_ERASED,
    reason: "its text is withdrawn",
    scopedDb: transactionScopedDb(db),
  });
  expect(outcome.unwrap()).toEqual({ type: "withdrawn" });
  // It still answers its citations, so the other ruling's versions are none
  // of its own and take no link from it.
  expect(await linksOf(citationIds)).toEqual(linked);
  expect(await freshLinksOf(citationIds)).toEqual(linked);
});

test("a removal decides again every citation the removed decision answered", async () => {
  // One judgment in two published versions: the removal of the linked one
  // leaves the other to open, whatever the group held before.
  const version = {
    judgment: "first",
    decisionType: null,
    decisionDate: "2019-01-01",
    isListingOnly: false,
  } as const;
  const { held, citationIds } = await storeVersions({
    holders: [
      { ...version, language: "cs" },
      { ...version, language: "fr" },
    ],
    hints: [null],
  });
  const [linked, other] = held;
  const linkedTo = (decision: StoredDecision | undefined) => [
    {
      status: CITATION_RESOLUTION_STATUS.RESOLVED,
      cited: (decision ?? fail("no version")).id,
    },
  ];
  expect(await freshLinksOf(citationIds)).toEqual(linkedTo(linked));
  await fence((linked ?? fail("no version")).id);
  expect(await linksOf(citationIds)).toEqual(linkedTo(other));
  expect(await freshLinksOf(citationIds)).toEqual(linkedTo(other));
});

/**
 * The links a step moved between two decisions it did not touch: only what
 * the step made of the group decides those again. A link that came, went, or
 * left the touched decision says nothing of the group.
 */
const movedPast = (
  touched: SafeId<"caseLawDecision">,
  before: StoredLinks,
  after: StoredLinks,
): number =>
  after.filter((link, position) => {
    const from = before[position]?.cited ?? null;
    const to = link?.cited ?? null;
    return (
      from !== null &&
      to !== null &&
      from !== to &&
      from !== touched &&
      to !== touched
    );
  }).length;

// timeout: stores several generated corpora and resolves each after every step.
test(
  "stored links follow every regrouping as a fresh resolution would",
  async () => {
    const moved = { regrouping: 0, removal: 0 };
    for (const { value, label } of await drawPropertySamples(
      regroupingsArbitrary,
      {
        numRuns: 30,
        seed: 20_261_216,
      },
    )) {
      // db-await-in-loop: one corpus at a time, through its whole history
      const { held, citationIds } = await storeVersions({
        holders: [...value.versions, ...value.rulings],
        hints: value.hints,
      });
      let links = await freshLinksOf(citationIds);
      const touched = {
        versions: held.slice(0, value.versions.length),
        rulings: held.slice(value.versions.length),
      };
      for (const { at, of, judgment, isRemoval } of value.steps) {
        const { id } =
          touched[of][at % touched[of].length] ?? fail("no holder");
        // db-await-in-loop: each step starts from the links the last one left
        if (isRemoval) {
          await fence(id);
        } else {
          await regroup(id, judgment ?? id);
        }
        await drainCitationArrivals(db.transaction.bind(db));
        await drainTestCitationKeyReopens(db);
        await walk();
        const stored = await linksOf(citationIds);
        expect(stored, label).toEqual(await freshLinksOf(citationIds));
        moved[isRemoval ? "removal" : "regrouping"] += movedPast(
          id,
          links,
          stored,
        );
        links = stored;
      }
    }
    // Not vacuous: a ruling coming or going moved links between the others.
    expect(moved.regrouping).toBeGreaterThan(4);
    expect(moved.removal).toBeGreaterThan(4);
  },
  { timeout: 120_000 },
);

/** `count` resolved citations of one citing decision, each to `cited`. */
const resolvedSeeds = (count: number, citing: number, cited: number) =>
  Array.from({ length: count }, () => ({
    citing,
    citationKey: SHARED_KEY.citationKey,
    identifier: SHARED_KEY.identifiers[0] ?? null,
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
    cited,
  }));

test("only graph reach reopens a shared key and announces the new identifier", async () => {
  const count = 32;
  const seeds = resolvedSeeds(count, 0, 1);
  const { citationIds } = await storeCorpus(
    [
      {
        jurisdiction: "CZE",
        caseNumber: "23 Cdo 1/2023",
        citationKey: "23cdo/1/2023",
        decisionDate: "2023-01-01",
        identifiers: [],
      },
      { jurisdiction: "CZE", decisionDate: "2019-01-01", ...SHARED_KEY },
    ],
    [
      ...seeds,
      ...seeds.map((seed) => ({
        ...seed,
        status: CITATION_RESOLUTION_STATUS.UNMATCHED,
      })),
    ],
  );
  const resolved = resolveUsCourt("scotus");
  const court =
    resolved.type === "accepted" ? resolved.court : fail("missing US court");
  const insertHolder = async (country: "USA" | "CZE") => {
    const id = createSafeId<"caseLawDecision">();
    const sourceId = createSafeId<"caseLawSource">();
    await db
      .insert(caseLawSources)
      .values({ id: sourceId, adapterKey: `reach-${country}`, name: country });
    return await resolutionWrite([id], async (tx) => {
      await tx.insert(caseLawDecisions).values({
        id,
        sourceId,
        country,
        language: "en",
        fulltext: "text",
        ...(country === "USA"
          ? { court: court.canonicalName, courtId: court.id }
          : { court: "Court" }),
        caseNumber: SHARED_KEY.caseNumber,
        citationKey: SHARED_KEY.citationKey,
        decisionDate: "2021-01-01",
        slug: `reach-${id}`,
        languageGroupKey: `reach-${id}`,
      });
      await tx.insert(caseLawDecisionIdentifiers).values({
        decisionId: id,
        type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
        value: SHARED_KEY.caseNumber,
        normalizedValue: SHARED_KEY.citationKey,
      });
    });
  };
  // Transition tables count statements even when the update finds no rows.
  await client.exec(`
    CREATE TEMP TABLE reach_updates (affected int);
    GRANT INSERT ON reach_updates TO stella_ingestion;
    CREATE FUNCTION pg_temp.track_reach() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO reach_updates SELECT count(*) FROM changed;
      RETURN NULL;
    END $$;
    CREATE TRIGGER track_reach AFTER UPDATE ON case_law_citations
      REFERENCING NEW TABLE AS changed FOR EACH STATEMENT EXECUTE FUNCTION pg_temp.track_reach();
  `);
  const updates = async () =>
    (
      await client.query<{ affected: number }>(
        "SELECT affected FROM reach_updates",
      )
    ).rows;
  const keyEvents = async () =>
    await db
      .select({ jurisdiction: caseLawCitationKeyReopens.jurisdiction })
      .from(caseLawCitationKeyReopens);
  try {
    expect((await insertHolder("USA")).reopened.reopened).toBe(0);
    expect(await updates()).toEqual([]);
    expect(await queued()).toBe(0);
    expect(await keyEvents()).toEqual([]);
    const graph = await insertHolder("CZE");
    expect(graph.reopened.reopened).toBe(0);
    expect((await updates()).every(({ affected }) => affected === 0)).toBe(
      true,
    );
    expect(await keyEvents()).toEqual([{ jurisdiction: "CZE" }]);
    expect(await queued()).toBe(1);
    const reopened = await drainTestCitationKeyReopens(db);
    expect(reopened.reopened).toBe(count * 2);
    expect(reopened.citationIds.toSorted()).toEqual(citationIds.toSorted());
    expect(
      (await updates()).reduce((sum, { affected }) => sum + affected, 0),
    ).toBe(count * 4);
  } finally {
    await client.exec(
      "DROP TRIGGER track_reach ON case_law_citations; DROP FUNCTION pg_temp.track_reach(); DROP TABLE reach_updates",
    );
  }
});

test("a previously queued annotation-only arrival drains without a citation probe", async () => {
  await resetCorpus();
  await db.insert(caseLawCitationArrivals).values({
    jurisdiction: "USA",
    identifierType: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    matchKey: "18-3157",
  });
  const probes: string[] = [];
  const observed = drizzle({
    client,
    logger: {
      logQuery(query) {
        if (query.includes("case_law_citations")) {
          probes.push(query);
        }
      },
    },
  });
  const drained = await drainCitationArrivals(
    observed.transaction.bind(observed),
  );
  expect(drained).toMatchObject({ drained: 1, reopened: 0 });
  expect(probes).toEqual([]);
  expect(await queued()).toBe(0);
});

test("a key write leaves the links of a holder it cannot answer", async () => {
  // A Slovak and a Czech decision under one key: an unmarked Czech citation
  // reaches only the Czech one, so a repair of the Slovak one's date answers
  // none of them differently. More of them than one write settles, so a
  // link taken from them would stay taken.
  const czechCount = CITATION_ARRIVAL_SETTLE_CAP + 3;
  const { decisions, citationIds } = await storeCorpus(
    [
      {
        jurisdiction: "CZE",
        caseNumber: "23 Cdo 1/2021",
        citationKey: "23cdo/1/2021",
        decisionDate: "2021-01-01",
        identifiers: [],
      },
      {
        jurisdiction: "SVK",
        caseNumber: "2 Cdo 1/2021",
        citationKey: "2cdo/1/2021",
        decisionDate: "2021-01-01",
        identifiers: [],
      },
      { jurisdiction: "CZE", decisionDate: "2019-01-01", ...SHARED_KEY },
      { jurisdiction: "SVK", decisionDate: "2019-01-01", ...SHARED_KEY },
    ],
    [...resolvedSeeds(czechCount, 0, 2), ...resolvedSeeds(1, 1, 3)],
  );
  const czech = decisions[2] ?? fail("no Czech holder");
  const slovak = decisions[3] ?? fail("no Slovak holder");
  const written = await resolutionWrite(
    [slovak.id],
    async (tx) => {
      await tx
        .update(caseLawDecisions)
        .set({ decisionDate: "2019-02-01" })
        .where(eq(caseLawDecisions.id, slovak.id));
    },
    "keep-links",
  );
  // Only the Slovak decision's own citation is asked again, keeping its link.
  expect(written.reopened.reopened).toBe(1);
  expect(await drainTestCitationKeyReopens(db)).toMatchObject({ reopened: 0 });
  const links = await linksOf(citationIds);
  expect(links.slice(0, czechCount)).toEqual(
    Array.from({ length: czechCount }, () => ({
      status: CITATION_RESOLUTION_STATUS.RESOLVED,
      cited: czech.id,
    })),
  );
  expect(links.slice(czechCount)).toEqual([
    { status: CITATION_RESOLUTION_STATUS.PENDING, cited: slovak.id },
  ]);
});

test("a decision stored under a held key contests only the citations not older than it", async () => {
  const olderCount = CITATION_ARRIVAL_SETTLE_CAP + 3;
  const { decisions, citationIds } = await storeCorpus(
    [
      {
        jurisdiction: "CZE",
        caseNumber: "23 Cdo 1/2020",
        citationKey: "23cdo/1/2020",
        decisionDate: "2020-01-01",
        identifiers: [],
      },
      {
        jurisdiction: "CZE",
        caseNumber: "23 Cdo 1/2023",
        citationKey: "23cdo/1/2023",
        decisionDate: "2023-01-01",
        identifiers: [],
      },
      { jurisdiction: "CZE", decisionDate: "2019-01-01", ...SHARED_KEY },
    ],
    [...resolvedSeeds(olderCount, 0, 2), ...resolvedSeeds(1, 1, 2)],
  );
  const held = decisions[2] ?? fail("no holder");
  const sourceId = createSafeId<"caseLawSource">();
  await db.insert(caseLawSources).values({
    id: sourceId,
    adapterKey: "arrivals-second-holder",
    name: "arrivals second holder",
  });
  const second = createSafeId<"caseLawDecision">();
  const written = await resolutionWrite([second], async (tx) => {
    await tx.insert(caseLawDecisions).values({
      id: second,
      sourceId,
      court: "Court",
      country: "CZE",
      language: "cs",
      fulltext: "text",
      caseNumber: SHARED_KEY.caseNumber,
      citationKey: SHARED_KEY.citationKey,
      decisionDate: "2022-01-01",
      slug: `arrivals-${second}`,
      languageGroupKey: `arrivals-${second}`,
    });
  });
  // The 2020 citations were never about a 2022 decision and keep their
  // links; the 2023 one now has two candidates and is answered again.
  expect(written.reopened.reopened).toBe(0);
  expect(await linksOf(citationIds)).toEqual(
    Array.from({ length: citationIds.length }, () => ({
      status: CITATION_RESOLUTION_STATUS.RESOLVED,
      cited: held.id,
    })),
  );
  expect(await drainTestCitationKeyReopens(db)).toMatchObject({
    reopened: 1,
    citationIds: citationIds.slice(olderCount),
  });
  const links = await linksOf(citationIds);
  expect(links.slice(0, olderCount)).toEqual(
    Array.from({ length: olderCount }, () => ({
      status: CITATION_RESOLUTION_STATUS.RESOLVED,
      cited: held.id,
    })),
  );
  expect(links.slice(olderCount)).toEqual([
    { status: CITATION_RESOLUTION_STATUS.AMBIGUOUS, cited: null },
  ]);
});

test("an identifier a write adds is queued with it, whoever writes it", async () => {
  // An attachment declaring an identifier on its host writes the row alone.
  const { arriving, waiting } = await queueCorpus();
  await db
    .delete(caseLawDecisionIdentifiers)
    .where(eq(caseLawDecisionIdentifiers.decisionId, arriving.id));
  await resolutionWrite([arriving.id], async (tx) => {
    await tx.insert(caseLawDecisionIdentifiers).values({
      decisionId: arriving.id,
      type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
      value: "23 Cdo 7/2019",
      normalizedValue: "23cdo/7/2019",
    });
  });
  expect(await queued()).toBe(1);
  await drainCitationArrivals(db.transaction.bind(db));
  expect(await statusOf(waiting)).toBe(CITATION_RESOLUTION_STATUS.RESOLVED);
});

test("an identifier a write removes revives the citations its holder made ambiguous", async () => {
  const { decisions, citationIds } = await storeCorpus(
    [
      {
        jurisdiction: "CZE",
        caseNumber: "23 Cdo 1/2021",
        citationKey: "23cdo/1/2021",
        decisionDate: "2021-01-01",
        identifiers: [],
      },
      ...["2019-01-01", "2019-02-01"].map((decisionDate) => ({
        jurisdiction: "CZE" as const,
        caseNumber: "23 Cdo 7/2019",
        citationKey: "23cdo/7/2019",
        decisionDate,
        identifiers: [
          { type: "case-number" as const, normalizedValue: "23cdo/7/2019" },
        ],
      })),
    ],
    [
      {
        citing: 0,
        citationKey: "23cdo/7/2019",
        identifier: { type: "case-number", normalizedValue: "23cdo/7/2019" },
        status: CITATION_RESOLUTION_STATUS.AMBIGUOUS,
        cited: 0,
      },
    ],
  );
  const [, leaving, staying] = decisions;
  const [ambiguous] = citationIds;
  const leavingId = (leaving ?? fail("no leaving holder")).id;
  // The leaving holder gives up the docket, as an absorption or a withdrawn
  // attachment does: the remaining holder now answers it alone.
  await resolutionWrite([leavingId], async (tx) => {
    await tx
      .delete(caseLawDecisionIdentifiers)
      .where(eq(caseLawDecisionIdentifiers.decisionId, leavingId));
    await tx
      .update(caseLawDecisions)
      .set({ citationKey: null })
      .where(eq(caseLawDecisions.id, leavingId));
  });
  await drainCitationArrivals(db.transaction.bind(db));
  const settled = (
    await db
      .select({
        status: caseLawCitations.resolutionStatus,
        cited: caseLawCitations.citedDecisionId,
      })
      .from(caseLawCitations)
      .where(eq(caseLawCitations.id, ambiguous ?? fail("no citation")))
  ).at(0);
  expect(settled).toEqual({
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
    cited: (staying ?? fail("no staying holder")).id,
  });
});

/**
 * Two holders of one docket, the leaving one under another citation key, so
 * only the docket's arrival can answer the citation it left ambiguous.
 */
const departingDocketCorpus = async () => {
  const { decisions, citationIds } = await storeCorpus(
    [
      {
        jurisdiction: "CZE",
        caseNumber: "23 Cdo 1/2021",
        citationKey: "23cdo/1/2021",
        decisionDate: "2021-01-01",
        identifiers: [],
      },
      {
        jurisdiction: "CZE",
        caseNumber: "23 Cdo 9/2019",
        citationKey: "23cdo/9/2019",
        decisionDate: "2019-01-01",
        identifiers: SHARED_KEY.identifiers,
      },
      { jurisdiction: "CZE", decisionDate: "2019-02-01", ...SHARED_KEY },
    ],
    [
      {
        citing: 0,
        citationKey: SHARED_KEY.citationKey,
        identifier: SHARED_KEY.identifiers[0] ?? null,
        status: CITATION_RESOLUTION_STATUS.AMBIGUOUS,
        cited: 0,
      },
    ],
  );
  const leaving = decisions[1] ?? fail("no leaving holder");
  // The leaving holder gives up the docket; the drain has not run yet.
  await resolutionWrite([leaving.id], async (tx) => {
    await tx
      .delete(caseLawDecisionIdentifiers)
      .where(eq(caseLawDecisionIdentifiers.decisionId, leaving.id));
  });
  return {
    leaving: leaving.id,
    staying: (decisions[2] ?? fail("no staying holder")).id,
    ambiguous: citationIds[0] ?? fail("no citation"),
  };
};

test("a docket a decision gave up is answered after the decision's erasure", async () => {
  const { leaving, staying, ambiguous } = await departingDocketCorpus();
  await removalWrite(leaving, async (tx) => {
    await CASE_LAW_REMOVAL_STORES.case_law_citation_arrivals.erase(tx, leaving);
  });
  await drainCitationArrivals(db.transaction.bind(db));
  expect((await linksOf([ambiguous]))[0]).toEqual({
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
    cited: staying,
  });
});

test("a docket a decision gave up is answered after the decision's row is deleted", async () => {
  const { leaving, staying, ambiguous } = await departingDocketCorpus();
  await db.delete(caseLawDecisions).where(eq(caseLawDecisions.id, leaving));
  await drainCitationArrivals(db.transaction.bind(db));
  expect((await linksOf([ambiguous]))[0]).toEqual({
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
    cited: staying,
  });
});

test("a departed key and identifier remain queued after the holder is deleted", async () => {
  const { citing, removed, remaining, citation } = await twoHolderCorpus();
  await resolveOwnCitations(citing);
  expect(await statusOf(citation)).toBe(CITATION_RESOLUTION_STATUS.AMBIGUOUS);
  await resolutionWrite([removed], async (tx) => {
    await tx
      .delete(caseLawDecisionIdentifiers)
      .where(eq(caseLawDecisionIdentifiers.decisionId, removed));
    await tx.delete(caseLawDecisions).where(eq(caseLawDecisions.id, removed));
  });
  expect(await queued()).toBe(1);
  expect(await statusOf(citation)).toBe(CITATION_RESOLUTION_STATUS.AMBIGUOUS);
  expect(await drainTestCitationKeyReopens(db)).toMatchObject({
    reopened: 1,
    citationIds: [citation],
  });
  const answered = {
    status: CITATION_RESOLUTION_STATUS.RESOLVED,
    cited: remaining,
  };
  expect(await outcomeOf(citation)).toEqual(answered);
  expect(await drainCitationArrivals(db.transaction.bind(db))).toMatchObject({
    drained: 1,
  });
  await resolveOwnCitations(citing);
  expect(await outcomeOf(citation)).toEqual(answered);
});

test("a holder input that moves reopens what resolved to it; other columns reopen nothing", async () => {
  const { decisions } = await storeCorpus(
    [
      {
        jurisdiction: "CZE",
        caseNumber: "23 Cdo 1/2021",
        citationKey: "23cdo/1/2021",
        decisionDate: "2021-01-01",
        identifiers: [],
      },
      {
        jurisdiction: "CZE",
        caseNumber: "23 Cdo 7/2019",
        citationKey: "23cdo/7/2019",
        decisionDate: "2019-01-01",
        identifiers: [{ type: "case-number", normalizedValue: "23cdo/7/2019" }],
      },
    ],
    [
      {
        citing: 0,
        citationKey: "23cdo/7/2019",
        identifier: { type: "case-number", normalizedValue: "23cdo/7/2019" },
        status: CITATION_RESOLUTION_STATUS.RESOLVED,
        cited: 1,
      },
    ],
  );
  const holderId = (decisions[1] ?? fail("no holder")).id;
  const text = await resolutionWrite([holderId], async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set({ fulltext: "a new text" })
      .where(eq(caseLawDecisions.id, holderId));
  });
  expect(text.reopened.reopened).toBe(0);
  expect(await queued()).toBe(0);
  // The court is a holder input the identity check used to leave out.
  const court = await resolutionWrite([holderId], async (tx) => {
    await tx
      .update(caseLawDecisions)
      .set({ court: "Another court" })
      .where(eq(caseLawDecisions.id, holderId));
  });
  expect(court.reopened.reopened).toBe(1);
});

test("a retyped holder losing the docket its key repeats reopens the reference numbers resolved to it", async () => {
  // pl-uokik stored decision numbers as dockets below parser version 41, so
  // such a row's case-number identifier also answers an authority reference
  // number. Its citation key answers no such citation: dropping the row
  // moves who holds the reference number although the key is unchanged.
  const retype =
    IDENTIFIER_RETYPES.find(
      ({ from }) => from === DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
    ) ?? fail("no retype reads case-number rows as another type");
  const number = "rwa-12/2019";
  const { decisions, citationIds } = await storeCorpus(
    [
      {
        jurisdiction: "POL",
        caseNumber: "RWA-12/2019",
        citationKey: number,
        decisionDate: "2020-01-01",
        identifiers: [],
      },
      {
        jurisdiction: "POL",
        caseNumber: "RWA-12/2019",
        citationKey: number,
        decisionDate: "2019-01-01",
        identifiers: [
          {
            type: DECISION_IDENTIFIER_TYPES.CASE_NUMBER,
            normalizedValue: number,
          },
        ],
      },
    ],
    [
      {
        citing: 0,
        citationKey: number,
        identifier: { type: retype.to, normalizedValue: number },
        status: CITATION_RESOLUTION_STATUS.RESOLVED,
        cited: 1,
      },
    ],
  );
  const holderId = (decisions[1] ?? fail("no holder")).id;
  const [citation] = citationIds;
  const [holder] = await db
    .select({ sourceId: caseLawDecisions.sourceId })
    .from(caseLawDecisions)
    .where(eq(caseLawDecisions.id, holderId));
  await db
    .update(caseLawSources)
    .set({ adapterKey: retype.adapterKey })
    .where(eq(caseLawSources.id, holder?.sourceId ?? fail("no holder row")));
  await db
    .update(caseLawDecisions)
    .set({ parserVersion: retype.sinceParserVersion - 1 })
    .where(eq(caseLawDecisions.id, holderId));

  const dropped = await resolutionWrite([holderId], async (tx) => {
    await tx
      .delete(caseLawDecisionIdentifiers)
      .where(eq(caseLawDecisionIdentifiers.decisionId, holderId));
  });
  expect(dropped.reopened.citationIds).toContain(
    citation ?? fail("no citation"),
  );
});

test("a write that touches an undeclared decision is refused", async () => {
  const { citing, arriving } = await queueCorpus();
  const refused = await rejectionOf(
    runCitationGraphTransaction(
      db.transaction.bind(db),
      async (tx) =>
        await writeDecisionResolution(
          tx,
          [citing.id],
          async () => ({
            value: null,
            written: writtenDecisions([citing, arriving]),
          }),
          { countedInputs: "kept" },
        ),
    ),
  );
  expect(String(refused)).toContain("undeclared decisions");
});
