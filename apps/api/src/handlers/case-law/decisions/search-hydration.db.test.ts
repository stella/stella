import type { PGlite } from "@electric-sql/pglite";
import { panic, Result } from "better-result";
import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";
import * as fc from "fast-check";

import {
  DEFAULT_CASE_LAW_SEARCH_FACETS,
  DEFAULT_SEARCH_EXCERPT,
  DEFAULT_SEARCH_SORT,
  SEARCH_PAGE_END,
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
  SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET,
  SEARCH_TOTAL_NOT_COUNTED,
  searchPageEnd,
  type SearchPageReach,
} from "@stll/api-contract/search";
import { assertProperty } from "@stll/property-testing";

import {
  caseLawDecisions,
  caseLawProvisionCitations,
  caseLawSearchDocuments,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import {
  assertProvisionWalkOrder,
  candidateDecisionRowsQuery,
  caseLawSearchPlan,
  decisionHitsPage,
  listCaseLawProvisionDecisions,
  pageDecisionRowsQuery,
  provisionDecisionWalkQuery,
  provisionListCursorCodec,
  readCaseLawPageDecisionRows,
  readNamedCaseLawPageDecisionRows,
  rehydrateCaseLawCandidates,
  rehydrateNamedCaseLawDecisions,
  searchCorpusIndexDecisions,
  searchPostgresDecisions,
  servableCandidateRevisionsQuery,
  servableCandidateRevisionsStatement,
  unresolvedCandidateDecisionRowsStatement,
  unresolvedPageDecisionRowsStatement,
} from "@/api/handlers/case-law/decisions/search";
import type { ProvisionRank } from "@/api/handlers/case-law/decisions/search";
import { NO_HIT_TERMS } from "@/api/handlers/case-law/decisions/search-relaxed";
import { citationKeyOf } from "@/api/handlers/case-law/ingestion/citation-extractor";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { decisionDateRankSql } from "@/api/lib/case-law/decision-date-order";
import {
  type DecisionWorkGroups,
  readPublicDecisionLanguageAlternatesByGroup,
} from "@/api/lib/case-law/language-alternates";
import { provisionScopeLinksQuery } from "@/api/lib/case-law/provision-filter";
import { CASE_LAW_PROVISION_SEARCH_INDEX } from "@/api/lib/case-law/provision-search-index";
import { resetPublicCaseLawConfigForTesting } from "@/api/lib/case-law/public-case-law-config";
import { createCorpusHitDispositionCounter } from "@/api/lib/legal-search/corpus-hit-telemetry";
import {
  type CorpusIndexBatchedAggregation,
  type CorpusIndexClient,
  CorpusIndexError,
  getCorpusIndexClient,
} from "@/api/lib/legal-search/corpus-index-client";
import { corpusIndexReadTarget } from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  corpusIndexLexicalScore,
  NATIVE_SCAN_TRANSPORT,
  readCorpusIndexSearchPage,
} from "@/api/lib/legal-search/corpus-index-pagination";
import {
  rankCorpusIndexProviderCandidates,
  rehydrateCorpusIndexProviderCandidatesQuery,
  rehydrateCorpusIndexProviderCandidatesStatement,
} from "@/api/lib/legal-search/corpus-index-provider";
import { CORPUS_BM25_RATIO_POWER } from "@/api/lib/legal-search/corpus-ranking-policy";
import { RELEVANCE_ORDER } from "@/api/lib/legal-search/corpus-search-order";
import { corpusIndexId } from "@/api/lib/legal-search/index-naming";
import { SEARCH_INDEX_UNAVAILABLE_CODE } from "@/api/lib/legal-search/search-index-unavailable";
import { LIMITS } from "@/api/lib/limits";
import {
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import {
  installCorpusDispositionScan,
  installCorpusRevisionScan,
} from "@/api/tests/helpers/corpus-disposition-scan";
import { optOutOfCorpusProjectionSeedingGuard } from "@/api/tests/helpers/corpus-projection-seeding-guard";
import { installFakeCorpusEngine } from "@/api/tests/helpers/fake-corpus-engine";
import {
  APPLIED_FINGERPRINT,
  heldProjection,
} from "@/api/tests/helpers/held-corpus-projection";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";
import { explainRoot } from "@/api/tests/query-plans/plan-walker";

/**
 * Search reads Postgres twice per request. The blend read answers for every
 * candidate the scan reaches — a few hundred per request — and carries only
 * what ranking and the language fold consume. The page read answers for the
 * ids the page emits and carries what a result card shows. These tests hold
 * the split: what each read returns, that the request's filters bind on both,
 * and that a candidate is read once however many rounds the scan spends.
 */

const GENERATION = "case_law_v5";
/** A second generation, holding a different set of decisions. */
const OTHER_GENERATION = "case_law_v6";
const INDEX_ID = corpusIndexId(GENERATION, "CZE");
const OTHER_INDEX_ID = corpusIndexId(OTHER_GENERATION, "CZE");
const DESIRED_FINGERPRINT = "b".repeat(64);
const sourceId = createSafeId<"caseLawSource">();
const withheldSourceId = createSafeId<"caseLawSource">();
const withheldIntentId = createSafeId<"corpusIndexProjectionIntent">();
const withheldId = createSafeId<"caseLawDecision">();
const closedSourceId = createSafeId<"caseLawSource">();
const czechId = createSafeId<"caseLawDecision">();
const slovakId = createSafeId<"caseLawDecision">();
const foreignId = createSafeId<"caseLawDecision">();
const closedId = createSafeId<"caseLawDecision">();
const projectedId = createSafeId<"caseLawDecision">();
const queuedId = createSafeId<"caseLawDecision">();
const erasingId = createSafeId<"caseLawDecision">();
const czechIntentId = createSafeId<"corpusIndexProjectionIntent">();
const slovakIntentId = createSafeId<"corpusIndexProjectionIntent">();
const closedIntentId = createSafeId<"corpusIndexProjectionIntent">();
const projectedIntentId = createSafeId<"corpusIndexProjectionIntent">();
const queuedIntentId = createSafeId<"corpusIndexProjectionIntent">();
const erasingIntentId = createSafeId<"corpusIndexProjectionIntent">();

/** Same budget as the schema push: an embedded Postgres is not fast. */
const DB_TEST_TIMEOUT_MS = 120_000;
const SEARCH_BODY = { country: "CZE", query: "promlčení" } as const;

let client: PGlite;
let caseLawDb: CaseLawPublicReadDb;
/** The SQL of every raw statement the reader ran, for a test to clear and read. */
const executedStatements: string[] = [];
const statementText = new PgDialect();
let reads: number;

/** The request's record of blend rows, as the handler holds it. */
type HydratedRows = NonNullable<
  Parameters<typeof rehydrateCaseLawCandidates>[0]["hydrated"]
>;

const candidatesOf = (...ids: string[]) => ids.map((id) => ({ id, score: 1 }));

/** The registry as a request holds it, without a database to read it from. */
const courtWeights = courtWeightMapFromSeed();
const originalPayload = {
  fulltext: "Synthetic decision text.",
  metadata: { category: "A", legalSentence: "Právní věta." },
  textS3Key: null,
  normalizedS3Key: null,
  astS3Key: null,
};

beforeAll(
  async () => {
    client = await createTestPglite();
    await optOutOfCorpusProjectionSeedingGuard(client, {
      reason:
        "Reader suite: stands up canonical rows and their serving states as fixtures; no desired writer runs here, and the writer suites keep the guard.",
    });
    const db = drizzle({ client });
    await client.exec(
      "CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)",
    );
    const readDb = async <T>(
      fn: (tx: CaseLawPublicReadTransaction) => Promise<T>,
    ) => {
      reads += 1;
      return await withPublicLawReaderRole(db, async (roleTx) => {
        const adaptedTx = {
          select: roleTx.select.bind(roleTx),
          query: roleTx.query,
          execute: async (statement: Parameters<typeof roleTx.execute>[0]) => {
            executedStatements.push(
              typeof statement === "string"
                ? statement
                : statementText.sqlToQuery(statement.getSQL()).sql,
            );
            const result = await roleTx.execute(statement);
            // Public SQL readers accept postgres-js arrays and PGlite's rows envelope.
            return Object.assign(result.rows, { rows: result.rows });
          },
        };
        // SAFETY: the role transaction supplies the select surface the reads use.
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
        adapterKey: "withheld",
        id: withheldSourceId,
        descriptor: {
          allowsDerivedAi: false,
          allowsRedistribution: true,
          attribution: null,
          license: "restricted",
        },
      }),
      caseLawSourceRow({
        adapterKey: "closed",
        descriptor: {
          allowsDerivedAi: false,
          allowsRedistribution: false,
          attribution: null,
          license: "restricted",
        },
        id: closedSourceId,
        name: "closed",
      }),
    ]);
    await db.insert(caseLawDecisions).values([
      {
        id: withheldId,
        sourceId: withheldSourceId,
        caseNumber: "12 Cdo 2/2026",
        court: "Nejvyšší soud",
        country: "CZE",
        language: "cs",
        fulltext: "sampleword",
        metadata: { headnote: "sampleword summary" },
      },
      {
        id: czechId,
        sourceId,
        caseNumber: "22 Cdo 1/2026",
        court: "Nejvyšší soud",
        country: "CZE",
        language: "cs",
        languageGroupKey: "hydration-group",
        contentHash: "hash-cze",
        ...originalPayload,
        decisionType: "nález",
        citationAuthority: 2,
        citationCount: 7,
      },
      {
        id: slovakId,
        sourceId,
        caseNumber: "22 Cdo 1/2026",
        court: "Nejvyšší soud",
        country: "CZE",
        language: "sk",
        languageGroupKey: "hydration-group",
        contentHash: "hash-svk",
        fulltext: "Synthetic decision text.",
        metadata: { category: "B" },
        decisionType: "Nález",
        citationAuthority: 1,
        citationCount: 3,
      },
      {
        id: foreignId,
        sourceId,
        caseNumber: "1 Cdo 2/2026",
        court: "Najvyšší súd",
        country: "SVK",
        language: "sk",
        contentHash: "hash-foreign",
        fulltext: "Synthetic decision text.",
        decisionType: "Nález",
        indexedHash: "hash-foreign",
      },
      {
        id: closedId,
        sourceId: closedSourceId,
        caseNumber: "1 Afs 2/2026",
        court: "Nejvyšší správní soud",
        country: "CZE",
        language: "cs",
        contentHash: "hash-closed",
        fulltext: "Synthetic decision text.",
      },
      {
        id: projectedId,
        sourceId,
        caseNumber: "30 Cdo 3/2026",
        court: "Nejvyšší soud",
        country: "CZE",
        language: "cs",
        languageGroupKey: "projected-group",
        contentHash: "hash-projected",
        fulltext: "Synthetic decision text.",
      },
      {
        id: queuedId,
        sourceId,
        caseNumber: "30 Cdo 4/2026",
        court: "Nejvyšší soud",
        country: "CZE",
        language: "cs",
        languageGroupKey: "queued-group",
        contentHash: "hash-queued",
        fulltext: "Synthetic decision text.",
      },
      {
        id: erasingId,
        sourceId,
        caseNumber: "30 Cdo 5/2026",
        court: "Nejvyšší soud",
        country: "CZE",
        language: "cs",
        languageGroupKey: "erasing-group",
        contentHash: "hash-erasing",
        fulltext: "Synthetic decision text.",
      },
    ]);

    const link = (
      decisionId: SafeId<"caseLawDecision">,
      work: { number: number; year: number },
      section: number,
      subsection: string | null,
      spanStart: number,
    ): typeof caseLawProvisionCitations.$inferInsert => {
      const anchor = `par_${String(section)}${subsection === null ? "" : `-odst_${subsection}`}`;
      return {
        anchor,
        confidence: 0.9,
        decisionDate: "2024-01-01",
        decisionId,
        jurisdiction: "CZE",
        section,
        subsection,
        sentenceText: `sentence ${anchor}`,
        spanEnd: spanStart + 10,
        spanStart,
        unit: "section",
        workCollection: "Sb.",
        workIdentifier: `${String(work.number)}/${String(work.year)} Sb.`,
        workNumber: work.number,
        workYear: work.year,
      };
    };
    const labourCode = { number: 262, year: 2006 };
    const civilCode = { number: 89, year: 2012 };
    await db
      .insert(caseLawProvisionCitations)
      .values([
        link(czechId, labourCode, 316, "2", 10),
        link(slovakId, labourCode, 31, null, 10),
        link(slovakId, civilCode, 316, "1", 30),
      ]);

    await db.insert(caseLawSearchDocuments).values(
      [czechId, withheldId].map((decisionId) => ({
        decisionId,
        language: "cs",
        regconfig: "simple",
        searchableText: "sampleword",
        tsv: sql`to_tsvector('simple', 'sampleword')`,
      })),
    );

    await db.insert(corpusIndexGenerations).values(
      ([GENERATION, OTHER_GENERATION] as const).map((generation) => ({
        family: "case_law" as const,
        generation,
        cluster: "q09" as const,
        manifestDigest: corpusIndexManifestDigest(
          CORPUS_INDEX_MANIFESTS[generation],
        ),
        status: "building" as const,
      })),
    );

    // What a generation holds is stated by its projection state alone.
    const held = [
      {
        entityId: withheldId,
        generation: GENERATION,
        indexId: INDEX_ID,
        intentId: withheldIntentId,
      },
      {
        entityId: czechId,
        generation: GENERATION,
        indexId: INDEX_ID,
        intentId: czechIntentId,
      },
      {
        entityId: slovakId,
        generation: GENERATION,
        indexId: INDEX_ID,
        intentId: slovakIntentId,
      },
      {
        entityId: foreignId,
        generation: GENERATION,
        indexId: INDEX_ID,
        intentId: createSafeId<"corpusIndexProjectionIntent">(),
      },
      {
        entityId: closedId,
        generation: GENERATION,
        indexId: INDEX_ID,
        intentId: closedIntentId,
      },
      {
        entityId: projectedId,
        generation: OTHER_GENERATION,
        indexId: OTHER_INDEX_ID,
        intentId: projectedIntentId,
      },
    ].map(heldProjection);
    const queuedAt = new Date();
    await db.insert(corpusIndexProjectionIntents).values([
      ...held.map(({ intent }) => intent),
      {
        id: queuedIntentId,
        family: "case_law",
        generation: OTHER_GENERATION,
        entityId: queuedId,
        epoch: 1n,
        fingerprint: APPLIED_FINGERPRINT,
        indexId: OTHER_INDEX_ID,
        status: "applied",
        appendStartedAt: queuedAt,
        appendCommittedAt: queuedAt,
        expectedDocumentCount: 1,
        appliedAt: queuedAt,
      },
      {
        id: erasingIntentId,
        family: "case_law",
        generation: OTHER_GENERATION,
        entityId: erasingId,
        epoch: 1n,
        fingerprint: APPLIED_FINGERPRINT,
        indexId: OTHER_INDEX_ID,
        status: "applied",
        appendStartedAt: queuedAt,
        appendCommittedAt: queuedAt,
        expectedDocumentCount: 1,
        appliedAt: queuedAt,
      },
    ]);
    await db.insert(corpusIndexProjectionStates).values([
      ...held.map(({ state }) => state),
      // The applied revision is behind a queued content change: the engine
      // still holds the applied copy, and it answers until the new one lands.
      {
        family: "case_law",
        generation: OTHER_GENERATION,
        entityId: queuedId,
        desiredAction: "upsert",
        desiredEpoch: 2n,
        desiredFingerprint: DESIRED_FINGERPRINT,
        desiredIndexId: OTHER_INDEX_ID,
        appliedAction: "upsert",
        appliedEpoch: 1n,
        appliedRevision: queuedIntentId,
        appliedFingerprint: APPLIED_FINGERPRINT,
        appliedIndexId: OTHER_INDEX_ID,
        appliedAt: queuedAt,
      },
      // The applied copy is still in the index, but the generation has
      // queued its erasure: nothing may stand on it any more.
      {
        family: "case_law",
        generation: OTHER_GENERATION,
        entityId: erasingId,
        desiredAction: "erase",
        desiredEpoch: 2n,
        desiredFingerprint: null,
        desiredIndexId: null,
        appliedAction: "upsert",
        appliedEpoch: 1n,
        appliedRevision: erasingIntentId,
        appliedFingerprint: APPLIED_FINGERPRINT,
        appliedIndexId: OTHER_INDEX_ID,
        appliedAt: queuedAt,
      },
    ]);
  },
  { timeout: DB_TEST_TIMEOUT_MS },
);

beforeEach(() => {
  reads = 0;
});

afterAll(async () => {
  await client.close();
});

test.each([
  { selection: "count only", facets: [] },
  { selection: "court only", facets: ["court"] },
  { selection: "matrix only", facets: ["courtYear"] },
] as const)(
  "indexed search requests $selection while preserving its decision total",
  async ({ selection, facets }) => {
    const db = drizzle({ client });
    const manifest = CORPUS_INDEX_MANIFESTS.case_law_v7;
    const indexId = corpusIndexId(manifest.generation, "CZE");
    const projection = heldProjection({
      entityId: czechId,
      generation: manifest.generation,
      indexId,
      intentId: createSafeId<"corpusIndexProjectionIntent">(),
    });
    await db
      .insert(corpusIndexGenerations)
      .values({
        family: "case_law",
        generation: manifest.generation,
        cluster: manifest.cluster,
        manifestDigest: corpusIndexManifestDigest(manifest),
        status: "building",
      })
      .onConflictDoNothing();
    await db.insert(corpusIndexProjectionIntents).values(projection.intent);
    await db.insert(corpusIndexProjectionStates).values(projection.state);
    const resolution = corpusIndexReadTarget({
      manifest,
      jurisdiction: "CZE",
      attestedGroups: new Set(),
      enrolledGroups: new Set(),
    });
    if (resolution.type !== "ready") {
      panic("Expected the Czech corpus group to be ready");
    }
    const engine = getCorpusIndexClient(manifest.cluster);
    // Counts are kept per query for the process: a second pass over this file
    // must not be answered by the first.
    const uniqueWord = `run${projection.intent.id.replaceAll(/[^a-f]/gu, "")}`;
    const requestedAggregations: string[] = [];
    const fakeEngine = installFakeCorpusEngine(engine, {
      scoredSearch: async () =>
        Result.ok({
          numHits: 1,
          hits: [
            {
              fields: {
                document_id: czechId,
                projection_revision: projection.intent.id,
                anchor_id: "facet-selection-passage",
              },
              score: 1,
            },
          ],
        }),
      search: async () =>
        Result.ok({
          numHits: 1,
          hits: [
            {
              document_id: czechId,
              projection_revision: projection.intent.id,
              anchor_id: "facet-selection-passage",
            },
          ],
          snippets: [{ text: ["<b>Facet</b> selection"] }],
        }),
      aggregate: async ({ aggs }) => {
        requestedAggregations.push(...Object.keys(aggs));
        const answered: Record<string, unknown> = {};
        for (const name of Object.keys(aggs)) {
          switch (name) {
            case "total":
              answered[name] = { value: 412 };
              break;
            case "courtYear":
              answered[name] = {
                sum_other_doc_count: 0,
                doc_count_error_upper_bound: 0,
                buckets: [
                  {
                    key: "Nejvyšší soud",
                    years: {
                      buckets: [
                        {
                          key: "2024",
                          doc_count: 40,
                          decisions: { value: 3 },
                        },
                      ],
                    },
                  },
                ],
              };
              break;
            default:
              answered[name] = {
                buckets: [
                  {
                    key: "Nejvyšší soud",
                    doc_count: 40,
                    decisions: { value: 3 },
                  },
                ],
              };
          }
        }
        return Result.ok(answered);
      },
    });
    resetPublicCaseLawConfigForTesting(caseLawDb);
    try {
      const result = await searchCorpusIndexDecisions({
        body: {
          country: "CZE",
          query: `facet selection ${selection} ${uniqueWord}`,
          facets: [...facets],
          strict: true,
          limit: 1,
        },
        caseLawDb,
        observer: "unobserved",
        dependencies: {
          configuredVariant: "off",
          loadCourtWeights: async () => courtWeights,
          readSourceRegistry: async () =>
            Result.ok({
              excludedSourceIds: [],
              nameById: new Map(),
            }),
          readServingTarget: async () =>
            Result.ok({
              ...resolution.target,
              manifest,
              serving: {
                family: "case_law",
                generation: manifest.generation,
                cluster: manifest.cluster,
              },
            }),
        },
      });
      if (!("hits" in result)) {
        panic("Expected a successful indexed search page");
      }
      expect(result.hits.map(({ decisionId }) => decisionId)).toEqual([
        czechId,
      ]);
      expect(result.total).toEqual({ type: "estimate", count: 412 });
      expect(requestedAggregations.toSorted()).toEqual(
        [...facets, "total"].toSorted(),
      );
      if (selection === "count only") {
        expect(result.facets).toBeNull();
        return;
      }
      expect(result.facets).not.toBeNull();
      expect(result.facets?.courtYear).toEqual(
        selection === "matrix only"
          ? {
              buckets: [
                {
                  court: "Nejvyšší soud",
                  courtName: "Nejvyšší soud",
                  courtAbbreviation: "NS",
                  tier: "supreme",
                  year: 2024,
                  count: 3,
                  citationSum: null,
                  treatment: null,
                },
              ],
              truncated: false,
            }
          : null,
      );
      expect(result.facets?.court.flatMap(({ courts }) => courts).length).toBe(
        selection === "court only" ? 1 : 0,
      );
    } finally {
      fakeEngine.restore();
      resetPublicCaseLawConfigForTesting();
      await db
        .delete(corpusIndexProjectionStates)
        .where(
          and(
            eq(corpusIndexProjectionStates.entityId, czechId),
            eq(corpusIndexProjectionStates.generation, manifest.generation),
          ),
        );
      await db
        .delete(corpusIndexProjectionIntents)
        .where(eq(corpusIndexProjectionIntents.id, projection.intent.id));
    }
  },
);

test("the blend read carries what ranking and the fold need, and nothing a card shows", async () => {
  const hydrated: HydratedRows = new Map();
  const ranking = await rehydrateCaseLawCandidates({
    body: SEARCH_BODY,
    candidates: candidatesOf(czechId, slovakId),
    caseLawDb,
    courtWeights,
    generation: GENERATION,
    hydrated,
  });

  // Two language versions of one judgment fold into their best-blended member.
  expect(ranking.ranked.map((hit) => hit.id)).toEqual([czechId]);
  expect(ranking.ranked.at(0)?.citationAuthority).toBe(2);
  expect([...hydrated.keys()].toSorted()).toEqual(
    [czechId, slovakId].toSorted(),
  );
  for (const row of hydrated.values()) {
    expect(Object.keys(row ?? {}).toSorted()).toEqual([
      "appliedGeneration",
      "appliedRevision",
      "canRecur",
      "citationAuthority",
      "country",
      "court",
      "courtId",
      "id",
      "instance",
      "languageGroupKey",
    ]);
  }
});

test("a scan reads each candidate once and shares one group read with the page", async () => {
  const hydrated: HydratedRows = new Map();
  const groups: DecisionWorkGroups = new Map();
  let candidateReads = 0;
  const rank = async (candidates: ReturnType<typeof candidatesOf>) =>
    await rehydrateCaseLawCandidates({
      body: SEARCH_BODY,
      candidates,
      caseLawDb,
      courtWeights,
      generation: GENERATION,
      hydrated,
      groups,
      carryGroups: false,
      timeDbRead: async (run) => {
        candidateReads += 1;
        return await run();
      },
    });

  await rank(candidatesOf(czechId));
  expect(candidateReads).toBe(1);
  expect(reads).toBe(1);
  expect(groups.size).toBe(0);

  const pair = candidatesOf(czechId, slovakId);
  expect((await rank(pair)).ranked.map((hit) => hit.id)).toEqual([czechId]);
  expect(candidateReads).toBe(2);
  expect(reads).toBe(3);
  const page = await readPublicDecisionLanguageAlternatesByGroup({
    caseLawDb,
    groups,
    languageGroupKeys: ["hydration-group"],
  });
  expect(
    page
      .alternatesFor({ id: czechId, languageGroupKey: "hydration-group" })
      .map((row) => row.id),
  ).toEqual([czechId, slovakId]);
  await rank(pair);
  expect(candidateReads).toBe(2);
  expect(reads).toBe(3);
});

test("a window carries the work even when its translation is only in the next window", async () => {
  const options = {
    body: SEARCH_BODY,
    caseLawDb,
    courtWeights,
    generation: GENERATION,
  };
  const first = await rehydrateCaseLawCandidates({
    ...options,
    candidates: candidatesOf(czechId),
    carryGroups: true,
  });
  expect(first.groups).toHaveLength(1);
  const next = await rehydrateCaseLawCandidates({
    ...options,
    candidates: candidatesOf(slovakId),
    carryGroups: false,
    excludedGroups: new Set(first.groups),
  });
  expect(next.ranked).toEqual([]);
});

test("the page read carries what a result card shows, for the page ids only", async () => {
  const rows = await readCaseLawPageDecisionRows({
    body: SEARCH_BODY,
    caseLawDb,
    generation: GENERATION,
    ids: [czechId],
  });

  expect([...rows.keys()]).toEqual([czechId]);
  const row = rows.get(czechId);
  expect(row?.caseNumber).toBe("22 Cdo 1/2026");
  expect(row?.court).toBe("Nejvyšší soud");
  expect(row?.citationCount).toBe(7);
  // The publisher summary is SQL over `metadata`, and it is the reason the
  // wide row is worth reading only for the ids the page emits.
  expect(row?.headnote).toBe("Právní věta.");
});

test("an empty page reads nothing", async () => {
  const rows = await readCaseLawPageDecisionRows({
    body: SEARCH_BODY,
    caseLawDb,
    generation: GENERATION,
    ids: [],
  });

  expect(rows.size).toBe(0);
  expect(reads).toBe(0);
});

test.each(["unchanged", "refreshed"] as const)(
  "the final search page exposes passages only while their applied revision is %s",
  async (revisionState) => {
    const db = drizzle({ client });
    const manifest = CORPUS_INDEX_MANIFESTS.case_law_v7;
    const indexId = corpusIndexId(manifest.generation, "CZE");
    const originalRevision = createSafeId<"corpusIndexProjectionIntent">();
    const refreshedRevision = createSafeId<"corpusIndexProjectionIntent">();
    expect(originalRevision).not.toBe(refreshedRevision);
    const projection = heldProjection({
      entityId: czechId,
      generation: manifest.generation,
      indexId,
      intentId: originalRevision,
    });
    await db
      .insert(corpusIndexGenerations)
      .values({
        family: "case_law",
        generation: manifest.generation,
        cluster: manifest.cluster,
        manifestDigest: corpusIndexManifestDigest(manifest),
        status: "building",
      })
      .onConflictDoNothing();
    await db
      .insert(corpusIndexProjectionIntents)
      .values([
        projection.intent,
        { ...projection.intent, id: refreshedRevision, epoch: 2n },
      ]);
    await db.insert(corpusIndexProjectionStates).values(projection.state);
    const resolution = corpusIndexReadTarget({
      manifest,
      jurisdiction: "CZE",
      attestedGroups: new Set(),
      enrolledGroups: new Set(),
    });
    if (resolution.type !== "ready") {
      panic("Expected the Czech corpus group to be ready");
    }
    const anchorId = "revision-a-passage";
    const snippet = "<b>Promlčení</b> podle původní úpravy.";
    const headline = "<mark>Promlčení</mark> podle původní úpravy.";
    let highlighted = 0;
    const answerSearch: CorpusIndexClient["search"] = async (options) => {
      if (options.snippetFields?.includes("text")) {
        highlighted += 1;
        expect(options.query).toContain(originalRevision);
        const candidateRows = await readCaseLawPageDecisionRows({
          body: SEARCH_BODY,
          caseLawDb,
          generation: manifest.generation,
          ids: [czechId],
        });
        expect(candidateRows.get(czechId)?.appliedRevision).toBe(
          originalRevision,
        );
        if (revisionState === "refreshed") {
          await db
            .update(corpusIndexProjectionStates)
            .set({
              desiredEpoch: 2n,
              appliedEpoch: 2n,
              appliedRevision: refreshedRevision,
            })
            .where(
              and(
                eq(corpusIndexProjectionStates.entityId, czechId),
                eq(corpusIndexProjectionStates.generation, manifest.generation),
              ),
            );
        }
      }
      return Result.ok({
        numHits: 1,
        hits: [
          {
            document_id: czechId,
            anchor_id: anchorId,
            projection_revision: originalRevision,
          },
        ],
        snippets: options.snippetFields?.includes("text")
          ? [{ text: [snippet] }]
          : [],
      });
    };
    // The words of a decision shown from its refreshed copy are read again
    // off that copy; here the refreshed copy no longer holds the word.
    const wordReads: string[] = [];
    const fakeEngine = installFakeCorpusEngine(
      getCorpusIndexClient(manifest.cluster),
      {
        search: answerSearch,
        // This page is ordered by date, so nothing is read by score.
        scoredSearch: async () =>
          await Promise.resolve(
            Result.err(new CorpusIndexError({ message: "not read by score" })),
          ),
        aggregate: async ({ query }) => {
          wordReads.push(query);
          return await Promise.resolve(
            Result.ok({
              term_coverage: {
                buckets: [],
                sum_other_doc_count: 0,
                doc_count_error_upper_bound: 0,
              },
            }),
          );
        },
      },
    );
    resetPublicCaseLawConfigForTesting(caseLawDb);
    try {
      const result = await searchCorpusIndexDecisions({
        body: { ...SEARCH_BODY, category: "A", limit: 1, sort: "newest" },
        caseLawDb,
        observer: "unobserved",
        dependencies: {
          configuredVariant: "off",
          readServingTarget: async () =>
            Result.ok({
              ...resolution.target,
              manifest,
              serving: {
                family: "case_law",
                generation: manifest.generation,
                cluster: manifest.cluster,
              },
            }),
        },
      });
      if (!("hits" in result)) {
        panic("Expected a successful indexed search page");
      }
      expect(highlighted).toBe(1);
      expect(result.hits).toHaveLength(1);
      const hit = result.hits.at(0) ?? panic("Expected the hydrated decision");
      expect(hit.headline).toBe(
        revisionState === "refreshed" ? null : headline,
      );
      expect(hit.anchorId).toBe(
        revisionState === "refreshed" ? null : anchorId,
      );
      // Its words describe the copy it is shown from, never the one scanned.
      if (revisionState === "refreshed") {
        expect(wordReads).toHaveLength(1);
        expect(wordReads.at(0)).toContain(refreshedRevision);
        expect(wordReads.at(0)).not.toContain(originalRevision);
        expect(hit.matchedTerms).toEqual([]);
        expect(hit.missingTerms).toEqual(["promlčení"]);
        expect(hit.match).toBe("some_terms");
      } else {
        expect(wordReads).toEqual([]);
        expect(hit.matchedTerms).toEqual(["promlčení"]);
        expect(hit.match).toBe("all_terms");
      }
      const finalRows = await readCaseLawPageDecisionRows({
        body: SEARCH_BODY,
        caseLawDb,
        generation: manifest.generation,
        ids: [czechId],
      });
      expect(finalRows.get(czechId)?.appliedRevision).toBe(
        revisionState === "refreshed" ? refreshedRevision : originalRevision,
      );
    } finally {
      fakeEngine.restore();
      resetPublicCaseLawConfigForTesting();
      await db
        .delete(corpusIndexProjectionStates)
        .where(
          and(
            eq(corpusIndexProjectionStates.entityId, czechId),
            eq(corpusIndexProjectionStates.generation, manifest.generation),
          ),
        );
      await db
        .delete(corpusIndexProjectionIntents)
        .where(
          inArray(corpusIndexProjectionIntents.id, [
            originalRevision,
            refreshedRevision,
          ]),
        );
    }
  },
);

const relaxedPageAnswer = (result: {
  nextCursor: string | null;
  pageReach: SearchPageReach;
  paginationOutcome: { type: string };
}) => ({
  nextCursor: result.nextCursor,
  reach: result.pageReach,
  paginationOutcome: result.paginationOutcome,
});

test("a short strict page is topped up with new partial matches only, after the strict hits", async () => {
  const db = drizzle({ client });
  const manifest = CORPUS_INDEX_MANIFESTS.case_law_v7;
  const indexId = corpusIndexId(manifest.generation, "CZE");
  // The strict hit, its Slovak language sibling, and one other decision.
  const held = [czechId, slovakId, projectedId].map((entityId) =>
    heldProjection({
      entityId,
      generation: manifest.generation,
      indexId,
      intentId: createSafeId<"corpusIndexProjectionIntent">(),
    }),
  );
  await db
    .insert(corpusIndexGenerations)
    .values({
      family: "case_law",
      generation: manifest.generation,
      cluster: manifest.cluster,
      manifestDigest: corpusIndexManifestDigest(manifest),
      status: "building",
    })
    .onConflictDoNothing();
  await db
    .insert(corpusIndexProjectionIntents)
    .values(held.map(({ intent }) => intent));
  await db
    .insert(corpusIndexProjectionStates)
    .values(held.map(({ state }) => state));
  const resolution = corpusIndexReadTarget({
    manifest,
    jurisdiction: "CZE",
    attestedGroups: new Set(),
    enrolledGroups: new Set(),
  });
  if (resolution.type !== "ready") {
    panic("Expected the Czech corpus group to be ready");
  }
  // Relevance scans run through the scored endpoint: each request scans
  // strictly first, and a second scan in the same request is the relaxed one,
  // which returns the strict hit again, its sibling and one new partial
  // match. Highlights run through the search endpoint, facets through the
  // aggregate one.
  let scans = 0;
  let coverageRefuses = false;
  const wordQueries: string[] = [];
  const engine = getCorpusIndexClient(manifest.cluster);
  const fakeEngine = installFakeCorpusEngine(engine, {
    scoredSearch: async () => {
      scans += 1;
      const ids = scans === 1 ? [czechId] : [czechId, slovakId, projectedId];
      return await Promise.resolve(
        Result.ok({
          numHits: ids.length,
          hits: ids.map((id, index) => ({
            fields: { document_id: id, anchor_id: `${id}-p` },
            score: 10 - index,
          })),
        }),
      );
    },
    search: async (options) => {
      const named = [czechId, slovakId, projectedId].filter((id) =>
        options.query.includes(id),
      );
      const ids = named.length === 0 ? [czechId] : named;
      return await Promise.resolve(
        Result.ok({
          numHits: ids.length,
          hits: ids.map((id) => ({ document_id: id, anchor_id: `${id}-p` })),
          snippets: ids.map(() => ({ text: ["<b>promlčení</b> nároku"] })),
        }),
      );
    },
    aggregate: async ({ aggs, query }) => {
      if ("term_coverage" in aggs) {
        wordQueries.push(query);
        if (coverageRefuses) {
          return Result.err(new CorpusIndexError({ message: "over budget" }));
        }
        const ids = query.includes("promlčení")
          ? [czechId, slovakId, projectedId].filter((id) => query.includes(id))
          : [];
        return Result.ok({
          term_coverage: {
            buckets: ids.toSorted().map((key) => ({ key, doc_count: 1 })),
            sum_other_doc_count: 0,
            doc_count_error_upper_bound: 0,
          },
        });
      }
      const answered: Record<string, unknown> = {};
      for (const name of Object.keys(aggs)) {
        // A per-word count: "promlčení" is the common word here.
        if (name === "decisions") {
          answered[name] = { value: query.includes("promlčení") ? 40 : 3 };
          continue;
        }
        answered[name] =
          name === "total"
            ? { value: 1 }
            : {
                buckets: [
                  {
                    key: name === "year" ? "2024" : `${name}-value`,
                    doc_count: 1,
                    decisions: { value: 1 },
                  },
                ],
              };
      }
      return await Promise.resolve(Result.ok(answered));
    },
  });
  resetPublicCaseLawConfigForTesting(caseLawDb);
  const search = async (strict: boolean, query = "promlčení nároku") => {
    scans = 0;
    wordQueries.length = 0;
    const result = await searchCorpusIndexDecisions({
      body: {
        country: "CZE",
        query,
        limit: 5,
        strict,
        // This page reads its description and its word counts.
        facets: [...DEFAULT_CASE_LAW_SEARCH_FACETS],
        termDecisionCounts: true,
      },
      caseLawDb,
      observer: "unobserved",
      dependencies: {
        configuredVariant: "off",
        loadCourtWeights: async () => await Promise.resolve(courtWeights),
        readSourceRegistry: async () =>
          await Promise.resolve(
            Result.ok({ excludedSourceIds: [], nameById: new Map() }),
          ),
        readServingTarget: async () =>
          await Promise.resolve(
            Result.ok({
              ...resolution.target,
              manifest,
              serving: {
                family: "case_law",
                generation: manifest.generation,
                cluster: manifest.cluster,
              },
            }),
          ),
      },
    });
    if (!("hits" in result)) {
      panic("Expected a successful indexed search page");
    }
    return { result, scans };
  };
  try {
    const strictOnly = await search(true);
    expect(strictOnly.scans).toBe(1);
    const relaxed = await search(false);
    expect(relaxed.scans).toBe(2);
    expect(
      relaxed.result.hits.map(({ decisionId, match }) => ({
        decisionId,
        match,
      })),
    ).toEqual([
      { decisionId: String(czechId), match: "all_terms" },
      { decisionId: String(projectedId), match: "some_terms" },
    ]);
    // Each hit says exactly which words its decision holds: the strict hit
    // all of them, the partial one only the word its coverage found.
    expect(
      relaxed.result.hits.map(({ matchedTerms, missingTerms }) => ({
        matchedTerms,
        missingTerms,
      })),
    ).toEqual([
      { matchedTerms: ["promlčení", "nároku"], missingTerms: [] },
      { matchedTerms: ["promlčení"], missingTerms: ["nároku"] },
    ]);
    // Fewer decisions than the page holds contain both words, so each word
    // is counted on its own, beside the exact count of the strict set.
    expect(relaxed.result.termDecisionCounts).toEqual({
      allTerms: 1,
      terms: [
        { term: "promlčení", count: 40 },
        { term: "nároku", count: 3 },
      ],
      countType: "estimate",
    });
    // The total and facets stay the strict set's.
    expect(relaxed.result.total).toEqual(strictOnly.result.total);
    expect(relaxed.result.facets).toEqual(strictOnly.result.facets);
    expect(relaxed.result.paginationOutcome).toEqual({ type: "complete" });
    expect(searchPageEnd(relaxedPageAnswer(relaxed.result))).toBe(
      SEARCH_PAGE_END.COMPLETE,
    );
    // `strict` asks for no partial matches, so none are owed: complete.
    expect(searchPageEnd(relaxedPageAnswer(strictOnly.result))).toBe(
      SEARCH_PAGE_END.COMPLETE,
    );

    // A word typed in letters is one word of the page, asked for as the word
    // and as its letters together.
    const spaced = await search(false, "promlčení  x y z q");
    expect(
      spaced.result.hits.map(({ matchedTerms, missingTerms }) => ({
        matchedTerms,
        missingTerms,
      })),
    ).toEqual([
      { matchedTerms: ["promlčení", "xyzq"], missingTerms: [] },
      { matchedTerms: ["promlčení"], missingTerms: ["xyzq"] },
    ]);
    const letters = wordQueries.filter((query) => query.includes("xyzq"));
    expect(letters.length).toBeGreaterThan(0);
    for (const query of letters) {
      // `z` is a Czech preposition, which no query asks for.
      for (const letter of "xyq") {
        expect(query).toContain(`"${letter}"`);
      }
    }

    // A top-up that cannot finish keeps the strict page and never calls it
    // complete, however the strict scan ended.
    coverageRefuses = true;
    const unread = await search(false);
    expect(unread.result.hits.map(({ decisionId }) => decisionId)).toEqual([
      String(czechId),
    ]);
    expect(unread.result.relaxedHitCount).toBe(0);
    expect(unread.result.paginationOutcome).toEqual({
      type: "truncated",
      reason: "partial_matches_budget",
    });
    expect(searchPageEnd(relaxedPageAnswer(unread.result))).toBe(
      SEARCH_PAGE_END.STOPPED,
    );
    // The page cannot say nothing else matched.
    expect(unread.result.warnings.map(({ code }) => code)).not.toContain(
      "no_hits",
    );
  } finally {
    fakeEngine.restore();
    resetPublicCaseLawConfigForTesting();
    await db.delete(corpusIndexProjectionStates).where(
      and(
        inArray(
          corpusIndexProjectionStates.entityId,
          held.map(({ state }) => state.entityId),
        ),
        eq(corpusIndexProjectionStates.generation, manifest.generation),
      ),
    );
    await db.delete(corpusIndexProjectionIntents).where(
      inArray(
        corpusIndexProjectionIntents.id,
        held.map(({ intent }) => intent.id),
      ),
    );
  }
});

test.each([
  {
    strictHitCount: 0,
    configuredVariant: "off" as const,
    snippetMode: "full" as const,
  },
  {
    strictHitCount: 1,
    configuredVariant: "off" as const,
    snippetMode: "full" as const,
  },
  {
    strictHitCount: 0,
    configuredVariant: "core-stems-first" as const,
    snippetMode: "full" as const,
  },
  {
    strictHitCount: 1,
    configuredVariant: "core-stems-first" as const,
    snippetMode: "full" as const,
  },
  {
    strictHitCount: 0,
    configuredVariant: "off" as const,
    snippetMode: "missing" as const,
  },
  {
    strictHitCount: 0,
    configuredVariant: "off" as const,
    snippetMode: "truncated" as const,
  },
])(
  "a six-word question with $strictHitCount full matches reports its matching mode ($configuredVariant, $snippetMode snippets)",
  async ({ strictHitCount, configuredVariant, snippetMode }) => {
    const db = drizzle({ client });
    const manifest = CORPUS_INDEX_MANIFESTS.case_law_v7;
    const indexId = corpusIndexId(manifest.generation, "CZE");
    const query = "promlčení nároku náhrada škody smlouva odpovědnost";
    expect(query.split(" ")).toHaveLength(6);
    const held = [czechId, projectedId].map((entityId) =>
      heldProjection({
        entityId,
        generation: manifest.generation,
        indexId,
        intentId: createSafeId<"corpusIndexProjectionIntent">(),
      }),
    );
    await db
      .insert(corpusIndexGenerations)
      .values({
        family: "case_law",
        generation: manifest.generation,
        cluster: manifest.cluster,
        manifestDigest: corpusIndexManifestDigest(manifest),
        status: "building",
      })
      .onConflictDoNothing();
    await db
      .insert(corpusIndexProjectionIntents)
      .values(held.map(({ intent }) => intent));
    await db
      .insert(corpusIndexProjectionStates)
      .values(held.map(({ state }) => state));
    const resolution = corpusIndexReadTarget({
      manifest,
      jurisdiction: "CZE",
      attestedGroups: new Set(),
      enrolledGroups: new Set(),
    });
    if (resolution.type !== "ready") {
      panic("Expected the Czech corpus group to be ready");
    }
    let scans = 0;
    const engine = getCorpusIndexClient(manifest.cluster);
    const snippets = new Map([
      [czechId, strictHitCount === 0 ? "promlčení" : query],
      [projectedId, "promlčení nároku náhrada škody"],
    ]);
    const fakeEngine = installFakeCorpusEngine(engine, {
      scoredSearch: async () => {
        scans += 1;
        const strictIds = strictHitCount === 0 ? [] : [czechId];
        const ids = scans === 1 ? strictIds : [czechId, projectedId];
        return await Promise.resolve(
          Result.ok({
            numHits: ids.length,
            hits: ids.map((id, index) => ({
              fields: { document_id: id, anchor_id: `${id}-p` },
              score: 10 - index,
            })),
          }),
        );
      },
      search: async (options) => {
        const ids = [czechId, projectedId].filter((id) =>
          options.query.includes(id),
        );
        return await Promise.resolve(
          Result.ok({
            numHits: ids.length,
            hits: ids.map((id) => ({ document_id: id, anchor_id: `${id}-p` })),
            snippets:
              snippetMode === "missing"
                ? ids.map(() => ({}))
                : ids.map((id) => ({
                    text: [
                      snippetMode === "truncated" && id === projectedId
                        ? "promlčení"
                        : (snippets.get(id) ??
                          panic("Expected a fixture excerpt")),
                    ],
                  })),
          }),
        );
      },
      aggregate: async ({ aggs, query: aggregateQuery }) => {
        if ("term_coverage" in aggs) {
          // Whole-document coverage is independent of the optional excerpt:
          // the lower-scored decision matches four terms, the other only one.
          const projectedTerms = query.split(" ").slice(0, 4);
          let candidates: SafeId<"caseLawDecision">[] = [];
          if (aggregateQuery.includes("promlčení")) {
            candidates = [czechId, projectedId];
          } else if (
            projectedTerms.some((term) => aggregateQuery.includes(term))
          ) {
            candidates = [projectedId];
          }
          return Result.ok({
            term_coverage: {
              buckets: candidates
                .filter((id) => aggregateQuery.includes(id))
                .toSorted()
                .map((key) => ({ key, doc_count: 1 })),
              sum_other_doc_count: 0,
              doc_count_error_upper_bound: 0,
            },
          });
        }
        const answered: Record<string, unknown> = {};
        for (const name of Object.keys(aggs)) {
          answered[name] =
            name === "total" ? { value: strictHitCount } : { buckets: [] };
        }
        return await Promise.resolve(Result.ok(answered));
      },
    });
    resetPublicCaseLawConfigForTesting(caseLawDb);
    try {
      const result = await searchCorpusIndexDecisions({
        body: { country: "CZE", query, limit: strictHitCount === 0 ? 2 : 1 },
        caseLawDb,
        observer: "unobserved",
        dependencies: {
          configuredVariant,
          loadCourtWeights: async () => await Promise.resolve(courtWeights),
          readSourceRegistry: async () =>
            await Promise.resolve(
              Result.ok({ excludedSourceIds: [], nameById: new Map() }),
            ),
          readServingTarget: async () =>
            await Promise.resolve(
              Result.ok({
                ...resolution.target,
                manifest,
                serving: {
                  family: "case_law",
                  generation: manifest.generation,
                  cluster: manifest.cluster,
                },
              }),
            ),
        },
      });
      if (!("hits" in result)) {
        panic("Expected a successful indexed search page");
      }
      const warningCodes = result.warnings.map(({ code }) => code);
      expect(warningCodes.includes("partial_matches_appended")).toBe(
        strictHitCount === 0,
      );
      expect(warningCodes).not.toContain("no_hits");
      expect(warningCodes).not.toContain("no_hits_filtered");
      // The strict engine deliberately returns no candidate in the zero case;
      // the lower-scored partial hit covers four terms and must rank first,
      // even when its excerpt omits those terms or is absent.
      expect(scans).toBe(strictHitCount === 0 ? 2 : 1);
      expect(
        result.hits.map(({ decisionId, match }) => ({ decisionId, match })),
      ).toEqual(
        strictHitCount === 0
          ? [
              { decisionId: String(projectedId), match: "some_terms" },
              { decisionId: String(czechId), match: "some_terms" },
            ]
          : [{ decisionId: String(czechId), match: "all_terms" }],
      );
    } finally {
      fakeEngine.restore();
      resetPublicCaseLawConfigForTesting();
      await db.delete(corpusIndexProjectionStates).where(
        and(
          inArray(
            corpusIndexProjectionStates.entityId,
            held.map(({ state }) => state.entityId),
          ),
          eq(corpusIndexProjectionStates.generation, manifest.generation),
        ),
      );
      await db.delete(corpusIndexProjectionIntents).where(
        inArray(
          corpusIndexProjectionIntents.id,
          held.map(({ intent }) => intent.id),
        ),
      );
    }
  },
);

/**
 * Decisions that each hold the first of two query words and not the second:
 * partial matches only, so the strict search finds none and the partial
 * phase answers alone. Each is stored for both providers, as Postgres search
 * text and as a copy the index serves.
 */
const PARTIAL_QUERY = "qzvprvni qzvdruhe";
const PARTIAL_WORD = "qzvprvni";

const withIndexedDecisions = async (
  count: number,
  run: (ids: readonly SafeId<"caseLawDecision">[]) => Promise<void>,
) => {
  const db = drizzle({ client });
  const manifest = CORPUS_INDEX_MANIFESTS.case_law_v7;
  const indexId = corpusIndexId(manifest.generation, "CZE");
  const ids = Array.from({ length: count }, () =>
    createSafeId<"caseLawDecision">(),
  );
  const held = ids.map((entityId) =>
    heldProjection({
      entityId,
      generation: manifest.generation,
      indexId,
      intentId: createSafeId<"corpusIndexProjectionIntent">(),
    }),
  );
  await db
    .insert(corpusIndexGenerations)
    .values({
      family: "case_law",
      generation: manifest.generation,
      cluster: manifest.cluster,
      manifestDigest: corpusIndexManifestDigest(manifest),
      status: "building",
    })
    .onConflictDoNothing();
  try {
    if (count > 0) {
      await db.insert(caseLawDecisions).values(
        ids.map((id, index) => ({
          id,
          sourceId,
          caseNumber: `partial/${String(index)}`,
          court: "Nejvyšší soud",
          country: "CZE",
          language: "cs",
          contentHash: `hash-partial-${String(id)}`,
          fulltext: PARTIAL_WORD,
        })),
      );
      await db.insert(caseLawSearchDocuments).values(
        ids.map((id) => ({
          decisionId: id,
          language: "cs",
          regconfig: "simple",
          searchableText: PARTIAL_WORD,
          tsv: sql`to_tsvector('simple', unaccent(${PARTIAL_WORD}))`,
        })),
      );
      await db
        .insert(corpusIndexProjectionIntents)
        .values(held.map(({ intent }) => intent));
      await db
        .insert(corpusIndexProjectionStates)
        .values(held.map(({ state }) => state));
    }
    await run(ids);
  } finally {
    if (count > 0) {
      await db
        .delete(corpusIndexProjectionStates)
        .where(inArray(corpusIndexProjectionStates.entityId, ids));
      await db.delete(corpusIndexProjectionIntents).where(
        inArray(
          corpusIndexProjectionIntents.id,
          held.map(({ intent }) => intent.id),
        ),
      );
      await db
        .delete(caseLawSearchDocuments)
        .where(inArray(caseLawSearchDocuments.decisionId, ids));
      await db
        .delete(caseLawDecisions)
        .where(inArray(caseLawDecisions.id, ids));
    }
  }
};

/**
 * The engine returns the supplied text matches in stable order. For the
 * partial query only, they hold just the first word and miss the strict scan.
 */
const indexFixtureSearch = async (
  ids: readonly SafeId<"caseLawDecision">[],
  limit: number,
  searchQuery = PARTIAL_QUERY,
) => {
  const manifest = CORPUS_INDEX_MANIFESTS.case_law_v7;
  const resolution = corpusIndexReadTarget({
    manifest,
    jurisdiction: "CZE",
    attestedGroups: new Set(),
    enrolledGroups: new Set(),
  });
  if (resolution.type !== "ready") {
    return panic("Expected the Czech corpus group to be ready");
  }
  const ordered = ids.map(String).toSorted();
  let scans = 0;
  const engine = getCorpusIndexClient(manifest.cluster);
  const scoredSpy = spyOn(engine, "scoredSearch").mockImplementation(
    async ({ from, size }) => {
      scans += 1;
      const strictMiss = searchQuery === PARTIAL_QUERY && scans === 1;
      const window = strictMiss ? [] : ordered.slice(from, from + size);
      return await Promise.resolve(
        Result.ok({
          numHits: strictMiss ? 0 : ordered.length,
          hits: window.map((id) => ({
            fields: { document_id: id, anchor_id: `${id}-p` },
            score: ordered.length - ordered.indexOf(id),
          })),
        }),
      );
    },
  );
  const searchSpy = spyOn(engine, "search").mockImplementation(
    async (options) => {
      const named = ordered.filter((id) => options.query.includes(id));
      return await Promise.resolve(
        Result.ok({
          numHits: named.length,
          hits: named.map((id) => ({ document_id: id, anchor_id: `${id}-p` })),
          snippets: named.map(() => ({ text: [`<b>${PARTIAL_WORD}</b>`] })),
        }),
      );
    },
  );
  const answerAggregation = ({
    aggs,
    query,
  }: CorpusIndexBatchedAggregation) => {
    if ("term_coverage" in aggs) {
      const holders = query.includes(PARTIAL_WORD)
        ? ordered.filter((id) => query.includes(id))
        : [];
      return Result.ok({
        term_coverage: {
          buckets: holders.map((key) => ({ key, doc_count: 1 })),
          sum_other_doc_count: 0,
          doc_count_error_upper_bound: 0,
        },
      });
    }
    const answered: Record<string, unknown> = {};
    for (const name of Object.keys(aggs)) {
      answered[name] =
        name === "total" || name === "decisions"
          ? { value: 0 }
          : { buckets: [] };
    }
    return Result.ok(answered);
  };
  const aggregateSpy = spyOn(engine, "aggregate").mockImplementation(
    async (input) => await Promise.resolve(answerAggregation(input)),
  );
  const aggregateBatchSpy = spyOn(engine, "aggregateBatch").mockImplementation(
    async ({ aggregations }) =>
      await Promise.resolve(
        aggregations.map((aggregation) => ({
          aggregation,
          answer: answerAggregation(aggregation),
        })),
      ),
  );
  try {
    const result = await searchCorpusIndexDecisions({
      body: { country: "CZE", query: searchQuery, limit },
      caseLawDb,
      observer: "unobserved",
      dependencies: {
        configuredVariant: "off",
        loadCourtWeights: async () => await Promise.resolve(courtWeights),
        readSourceRegistry: async () =>
          await Promise.resolve(
            Result.ok({ excludedSourceIds: [], nameById: new Map() }),
          ),
        readServingTarget: async () =>
          await Promise.resolve(
            Result.ok({
              ...resolution.target,
              manifest,
              serving: {
                family: "case_law",
                generation: manifest.generation,
                cluster: manifest.cluster,
              },
            }),
          ),
      },
    });
    return "hits" in result
      ? result
      : panic("Expected a successful indexed search page");
  } finally {
    scoredSpy.mockRestore();
    searchSpy.mockRestore();
    aggregateSpy.mockRestore();
    aggregateBatchSpy.mockRestore();
  }
};

test("a limit-one pin leaves the other judgment on the same docket in the text results", async () => {
  resetPublicCaseLawConfigForTesting(caseLawDb);
  try {
    await withIndexedDecisions(2, async (ids) => {
      const [pin, match] = ids;
      if (pin === undefined || match === undefined) {
        panic("Expected two docket decisions");
      }
      const db = drizzle({ client });
      const docket = "25 Cdo 1234/2019";
      await db
        .update(caseLawDecisions)
        .set({
          caseNumber: docket,
          citationKey: citationKeyOf(docket),
          languageGroupKey: "pin-docket",
        })
        .where(inArray(caseLawDecisions.id, ids));
      await db
        .update(caseLawDecisions)
        .set({ citationAuthority: 100 })
        .where(eq(caseLawDecisions.id, pin));
      const page = await indexFixtureSearch(
        [match],
        1,
        `${PARTIAL_WORD} ${docket} hypoteka`,
      );
      expect(page.hits.map(({ decisionId }) => decisionId)).toEqual([
        pin,
        match,
      ]);
      expect(page.nextCursor).toBeNull();
    });
  } finally {
    resetPublicCaseLawConfigForTesting(caseLawDb);
  }
});

test("both search paths end the partial phase the same way for every set of matches", async () => {
  resetPublicCaseLawConfigForTesting(caseLawDb);
  try {
    await assertProperty(
      "both search paths end the partial phase the same way for every set of matches",
      fc.property(
        fc.integer({ min: 0, max: 8 }),
        fc.integer({ min: 1, max: 3 }),
        async (count, limit) => {
          await withIndexedDecisions(count, async (ids) => {
            const postgres = await searchPostgresDecisions(
              { country: "CZE", query: PARTIAL_QUERY, limit },
              caseLawDb,
            );
            if (!("hits" in postgres)) {
              panic("Expected a successful Postgres search");
            }
            const index = await indexFixtureSearch(ids, limit);
            const read = (page: typeof postgres) => ({
              outcome: page.paginationOutcome,
              shown: page.hits.length,
              partial: page.hits.every(
                ({ decisionId, match }) =>
                  match === "some_terms" &&
                  ids.some((id) => String(id) === decisionId),
              ),
            });
            expect(read(index)).toEqual(read(postgres));
            // Partial matches past the slots are ones no cursor reaches.
            expect(read(postgres)).toEqual({
              outcome:
                count > limit
                  ? SEARCH_PAGINATION_TRUNCATED_SCAN_BUDGET
                  : SEARCH_PAGINATION_COMPLETE,
              shown: Math.min(count, limit),
              partial: true,
            });
          });
        },
      ),
      { numRuns: 12 },
    );
  } finally {
    resetPublicCaseLawConfigForTesting();
  }
});

test("Postgres relaxes an empty six-term question using whole-document term coverage", async () => {
  const db = drizzle({ client });
  const query = "promlčení nároku náhrada škody smlouva odpovědnost";
  const fixtures = [
    { id: czechId, text: "promlčení" },
    { id: projectedId, text: "promlčení nároku náhrada škody" },
  ];
  const prior = await db
    .select()
    .from(caseLawSearchDocuments)
    .where(
      inArray(
        caseLawSearchDocuments.decisionId,
        fixtures.map(({ id }) => id),
      ),
    );
  resetPublicCaseLawConfigForTesting(caseLawDb);
  try {
    await db.delete(caseLawSearchDocuments).where(
      inArray(
        caseLawSearchDocuments.decisionId,
        fixtures.map(({ id }) => id),
      ),
    );
    await db.insert(caseLawSearchDocuments).values(
      fixtures.map(({ id, text }) => ({
        decisionId: id,
        language: "cs",
        regconfig: "simple",
        searchableText: text,
        tsv: sql`to_tsvector('simple', unaccent(${text}))`,
      })),
    );
    const body = { country: "CZE", query, limit: 2 };
    const strict = await searchPostgresDecisions(
      { ...body, strict: true },
      caseLawDb,
    );
    if (!("hits" in strict)) {
      panic("Expected a successful strict Postgres search");
    }
    expect(strict.hits).toEqual([]);
    const relaxed = await searchPostgresDecisions(body, caseLawDb);
    if (!("hits" in relaxed)) {
      panic("Expected a successful relaxed Postgres search");
    }
    expect(
      relaxed.hits.map(({ decisionId, match }) => ({ decisionId, match })),
    ).toEqual([
      { decisionId: String(projectedId), match: "some_terms" },
      { decisionId: String(czechId), match: "some_terms" },
    ]);
    expect(relaxed.total).toEqual(strict.total);
    expect(relaxed.facets).toEqual(strict.facets);
    expect(relaxed.nextCursor).toBeNull();
    expect(relaxed.warnings.map(({ code }) => code)).toContain(
      "partial_matches_appended",
    );
    expect(relaxed.warnings.map(({ code }) => code)).not.toContain("no_hits");
    expect(relaxed.warnings.map(({ code }) => code)).not.toContain(
      "no_hits_filtered",
    );
    await db
      .update(caseLawSearchDocuments)
      .set({
        searchableText: query,
        tsv: sql`to_tsvector('simple', unaccent(${query}))`,
      })
      .where(eq(caseLawSearchDocuments.decisionId, czechId));
    const full = await searchPostgresDecisions(body, caseLawDb);
    if (!("hits" in full)) {
      panic("Expected a successful full-match Postgres search");
    }
    expect(
      full.hits.map(({ decisionId, match }) => ({ decisionId, match })),
    ).toEqual([{ decisionId: String(czechId), match: "all_terms" }]);
    expect(full.warnings.map(({ code }) => code)).not.toContain(
      "partial_matches_appended",
    );
  } finally {
    resetPublicCaseLawConfigForTesting();
    await db.delete(caseLawSearchDocuments).where(
      inArray(
        caseLawSearchDocuments.decisionId,
        fixtures.map(({ id }) => id),
      ),
    );
    if (prior.length > 0) {
      await db.insert(caseLawSearchDocuments).values(prior);
    }
  }
});

test("a Postgres description alone reads its counts and no page", async () => {
  resetPublicCaseLawConfigForTesting(caseLawDb);
  try {
    const body = {
      country: "CZE",
      query: "promlčení nároku",
      limit: 2,
      facets: ["court" as const],
    };
    const ranHits = () =>
      executedStatements.some((statement) => statement.includes("ts_headline"));

    executedStatements.length = 0;
    const page = await searchPostgresDecisions(body, caseLawDb);
    if (!("hits" in page)) {
      panic("Expected a successful Postgres search");
    }
    // The page reads its hits, which alone draw a headline.
    expect(ranHits()).toBe(true);

    executedStatements.length = 0;
    const description = await searchPostgresDecisions(
      { ...body, describeOnly: true },
      caseLawDb,
    );
    if (!("hits" in description)) {
      panic("Expected a successful Postgres description");
    }
    expect(ranHits()).toBe(false);
    expect(description.hits).toEqual([]);
    expect(description.total).toEqual(page.total);
    expect(description.facets).toEqual(page.facets);
  } finally {
    executedStatements.length = 0;
    resetPublicCaseLawConfigForTesting();
  }
});

test("Postgres folds the versions of one work and counts one docket's same-language decisions apart", async () => {
  const db = drizzle({ client });
  const word = "docketfoldword";
  const row = (language: string, languageGroupKey: string) => ({
    id: createSafeId<"caseLawDecision">(),
    sourceId,
    caseNumber: "31 Cdo 5/2026",
    court: "Nejvyšší soud",
    country: "CZE",
    language,
    languageGroupKey,
    contentHash: `hash-${language}-${languageGroupKey}`,
    fulltext: word,
    metadata: {},
  });
  // One docket's two Czech decisions; one judgment in Czech and Slovak.
  const docket = [row("cs", "pg-docket"), row("cs", "pg-docket")];
  const work = [row("cs", "pg-work"), row("sk", "pg-work")];
  const fixtures = [...docket, ...work];
  const ids = fixtures.map(({ id }) => id);
  await db.insert(caseLawDecisions).values(fixtures);
  await db.insert(caseLawSearchDocuments).values(
    fixtures.map(({ id, language }) => ({
      decisionId: id,
      language,
      regconfig: "simple",
      searchableText: word,
      tsv: sql`to_tsvector('simple', ${word})`,
    })),
  );
  resetPublicCaseLawConfigForTesting(caseLawDb);
  try {
    const body = {
      country: "CZE",
      query: word,
      facets: ["court" as const],
    };
    // One result a page, by cursor, to the end.
    const shown: string[] = [];
    let cursor: string | null | undefined;
    for (const _page of fixtures) {
      if (cursor === null) {
        break;
      }
      const answered = await searchPostgresDecisions(
        { ...body, limit: 1, ...(cursor === undefined ? {} : { cursor }) },
        caseLawDb,
      );
      if (!("hits" in answered)) {
        panic("Expected a successful Postgres search");
      }
      shown.push(...answered.hits.map(({ decisionId }) => decisionId));
      cursor = answered.nextCursor;
    }
    expect(cursor).toBeNull();
    const whole = await searchPostgresDecisions(
      { ...body, limit: 10 },
      caseLawDb,
    );
    if (!("hits" in whole)) {
      panic("Expected a successful Postgres search");
    }

    // Both docket decisions, and one version of the work.
    expect(shown.toSorted()).toEqual(
      whole.hits.map(({ decisionId }) => decisionId).toSorted(),
    );
    expect(shown.filter((id) => docket.some((d) => d.id === id))).toHaveLength(
      2,
    );
    expect(shown.filter((id) => work.some((w) => w.id === id))).toHaveLength(1);
    expect(whole.total).toEqual({ type: "exact", count: 3 });
  } finally {
    resetPublicCaseLawConfigForTesting();
    await db
      .delete(caseLawSearchDocuments)
      .where(inArray(caseLawSearchDocuments.decisionId, ids));
    await db.delete(caseLawDecisions).where(inArray(caseLawDecisions.id, ids));
  }
});

test("a generation admits every decision it holds an applied copy of", async () => {
  const scoped = {
    body: SEARCH_BODY,
    caseLawDb,
    courtWeights,
    generation: OTHER_GENERATION,
  };

  const ranking = await rehydrateCaseLawCandidates({
    ...scoped,
    candidates: candidatesOf(projectedId, queuedId, czechId, erasingId),
  });
  // Applied equals desired for the first decision. The second owes the index
  // a content change, so its applied copy answers until that lands. The third
  // has no state row in this generation, and the fourth is queued for erasure.
  expect(ranking.ranked.map((hit) => hit.id).toSorted()).toEqual(
    [projectedId, queuedId].toSorted(),
  );

  const rows = await readCaseLawPageDecisionRows({
    body: scoped.body,
    caseLawDb,
    generation: OTHER_GENERATION,
    ids: [projectedId, queuedId, czechId, erasingId],
  });
  expect([...rows.keys()].toSorted()).toEqual(
    [projectedId, queuedId].toSorted(),
  );
});

test("a decision an identifier names answers from its published row, whatever the index holds", async () => {
  const scoped = {
    body: SEARCH_BODY,
    caseLawDb,
    courtWeights,
    generation: OTHER_GENERATION,
  };
  const named = [projectedId, queuedId, czechId, closedId];

  // The reader opens the first three, so a docket or ECLI must find them: a
  // queued mutation or a missing state row means the index lags, not that the
  // decision is absent. A source that may not be redistributed stays out.
  const ranking = await rehydrateNamedCaseLawDecisions({
    ...scoped,
    candidates: candidatesOf(...named),
  });
  expect(ranking.ranked.map((hit) => hit.id).toSorted()).toEqual(
    [projectedId, queuedId, czechId].toSorted(),
  );

  const rows = await readNamedCaseLawPageDecisionRows({
    body: scoped.body,
    caseLawDb,
    generation: OTHER_GENERATION,
    ids: named,
  });
  expect([...rows.keys()].toSorted()).toEqual(
    [projectedId, queuedId, czechId].toSorted(),
  );

  // The same ids as search hits stand only on a copy the index holds.
  const hits = await rehydrateCaseLawCandidates({
    ...scoped,
    candidates: candidatesOf(...named),
  });
  expect(hits.ranked.map((hit) => hit.id).toSorted()).toEqual(
    [projectedId, queuedId].toSorted(),
  );
});

test("a generation admits nothing another generation holds", async () => {
  const ranking = await rehydrateCaseLawCandidates({
    body: SEARCH_BODY,
    candidates: candidatesOf(projectedId, czechId),
    caseLawDb,
    courtWeights,
    generation: GENERATION,
  });

  expect(ranking.ranked.map((hit) => hit.id)).toEqual([czechId]);
});

test("both reads reapply the request filters and the redistribution boundary", async () => {
  const scoped = {
    body: { country: "CZE", query: "promlčení" },
    caseLawDb,
    courtWeights,
    generation: GENERATION,
  };

  const ranking = await rehydrateCaseLawCandidates({
    ...scoped,
    candidates: candidatesOf(czechId, foreignId, closedId),
  });
  // The foreign decision no longer matches the country filter, and the closed
  // source is not redistributable, so neither can stand for the judgment.
  expect(ranking.ranked.map((hit) => hit.id)).toEqual([czechId]);

  const rows = await readCaseLawPageDecisionRows({
    ...scoped,
    ids: [czechId, foreignId, closedId],
  });
  expect([...rows.keys()]).toEqual([czechId]);
});

test.each([
  { category: "A", hasLegalSentence: true, expectedIds: [czechId] },
  { category: "B", hasLegalSentence: false, expectedIds: [slovakId] },
  { category: "A", hasLegalSentence: false, expectedIds: [] },
  { category: "B", hasLegalSentence: true, expectedIds: [] },
])(
  "both indexed reads apply category $category and sentence presence $hasLegalSentence",
  async ({ category, hasLegalSentence, expectedIds }) => {
    const body = { ...SEARCH_BODY, category, hasLegalSentence };
    const ranking = await rehydrateCaseLawCandidates({
      body,
      candidates: candidatesOf(czechId, slovakId),
      caseLawDb,
      courtWeights,
      generation: GENERATION,
    });
    expect(ranking.ranked.map(({ id }) => id)).toEqual([...expectedIds]);
    const rows = await readCaseLawPageDecisionRows({
      body,
      caseLawDb,
      generation: GENERATION,
      ids: [czechId, slovakId],
    });
    expect([...rows.keys()]).toEqual([...expectedIds]);
  },
);

test.each([
  {
    name: "a section matches a link to one of its subsections",
    provision: { work: "262/2006 Sb.", anchor: "par_316" },
    expectedIds: [czechId],
  },
  {
    name: "a subsection matches its own links",
    provision: { work: "262/2006 Sb.", anchor: "par_316-odst_2" },
    expectedIds: [czechId],
  },
  {
    name: "a sibling subsection matches nothing",
    provision: { work: "262/2006 Sb.", anchor: "par_316-odst_1" },
    expectedIds: [],
  },
  {
    name: "a shorter section number is not a prefix of a longer one",
    provision: { work: "262/2006 Sb.", anchor: "par_31" },
    expectedIds: [slovakId],
  },
  {
    name: "the work is part of the provision",
    provision: { work: "89/2012 Sb.", anchor: "par_316" },
    expectedIds: [slovakId],
  },
  {
    name: "a section suffix the link lacks matches nothing",
    provision: { work: "262/2006 Sb.", anchor: "par_316a" },
    expectedIds: [],
  },
] as const)(
  "both indexed reads apply the provision filter: $name",
  async ({ provision, expectedIds }) => {
    const body = { ...SEARCH_BODY, provision };
    const ranking = await rehydrateCaseLawCandidates({
      body,
      candidates: candidatesOf(czechId, slovakId),
      caseLawDb,
      courtWeights,
      generation: GENERATION,
    });
    expect(ranking.ranked.map(({ id }) => id)).toEqual([...expectedIds]);
    const rows = await readCaseLawPageDecisionRows({
      body,
      caseLawDb,
      generation: GENERATION,
      ids: [czechId, slovakId],
    });
    expect([...rows.keys()]).toEqual([...expectedIds]);
  },
);

test("a provision-only list returns citing decisions and sentences without counting the full set", async () => {
  const listed = await listCaseLawProvisionDecisions({
    body: {
      ...SEARCH_BODY,
      provision: { work: "262/2006 Sb.", anchor: "par_316" },
    },
    caseLawDb,
    dependencies: {
      servingGeneration: GENERATION,
      provider: "corpus-index",
      loadCourtWeights: async () => await Promise.resolve(courtWeights),
    },
  });
  if (!("hits" in listed)) {
    throw new Error("expected a page");
  }
  // § 316 of the labour code: the Czech decision cites odst. 2; the Slovak
  // one cites § 31 of it and § 316 of another act, so it is not listed.
  expect(listed.hits.map(({ decisionId }) => decisionId)).toEqual([
    String(czechId),
  ]);
  expect(listed.total).toEqual({ type: "not_counted" });
  expect(listed.nextCursor).toBeNull();
  expect(listed.hits.at(0)?.headline).toBe("sentence par_316-odst_2");

  const none = await listCaseLawProvisionDecisions({
    body: {
      ...SEARCH_BODY,
      provision: { work: "262/2006 Sb.", anchor: "par_317" },
    },
    caseLawDb,
    dependencies: {
      servingGeneration: GENERATION,
      provider: "corpus-index",
      loadCourtWeights: async () => await Promise.resolve(courtWeights),
    },
  });
  expect("hits" in none ? none.total : null).toEqual({ type: "not_counted" });
});

test("a provision-only list escapes the citing sentence it shows as markup", async () => {
  const db = drizzle({ client });
  // An earlier citing sentence of the same provision, holding markup.
  const [marked] = await db
    .insert(caseLawProvisionCitations)
    .values({
      anchor: "par_316-odst_2",
      confidence: 0.9,
      decisionDate: "2024-01-01",
      decisionId: czechId,
      jurisdiction: "CZE",
      section: 316,
      subsection: "2",
      sentenceText: `<b>text</b> "a" & 'b'`,
      spanEnd: 2,
      spanStart: 1,
      unit: "section",
      workCollection: "Sb.",
      workIdentifier: "262/2006 Sb.",
      workNumber: 262,
      workYear: 2006,
    })
    .returning({ id: caseLawProvisionCitations.id });
  try {
    const listed = await listCaseLawProvisionDecisions({
      body: {
        ...SEARCH_BODY,
        provision: { work: "262/2006 Sb.", anchor: "par_316" },
      },
      caseLawDb,
      dependencies: {
        servingGeneration: GENERATION,
        provider: "corpus-index",
        loadCourtWeights: async () => await Promise.resolve(courtWeights),
      },
    });
    if (!("hits" in listed)) {
      throw new Error("expected a page");
    }
    expect(listed.hits.at(0)?.headline).toBe(
      "&lt;b&gt;text&lt;/b&gt; &quot;a&quot; &amp; &#x27;b&#x27;",
    );
  } finally {
    if (marked !== undefined) {
      await db
        .delete(caseLawProvisionCitations)
        .where(eq(caseLawProvisionCitations.id, marked.id));
    }
  }
});

test("a provision-only list under the Postgres provider says it needs corpus-index search", async () => {
  const refused = await listCaseLawProvisionDecisions({
    body: {
      ...SEARCH_BODY,
      provision: { work: "262/2006 Sb.", anchor: "par_316" },
    },
    caseLawDb,
    dependencies: { provider: "pg-fts" },
  });
  expect(refused).toMatchObject({
    code: 400,
    response: { message: expect.stringContaining("corpus-index") },
  });
});

test("a provision-only list reads its page and excerpts in one snapshot", async () => {
  const before = reads;
  await listCaseLawProvisionDecisions({
    body: {
      ...SEARCH_BODY,
      provision: { work: "262/2006 Sb.", anchor: "par_316" },
    },
    caseLawDb,
    dependencies: {
      servingGeneration: GENERATION,
      provider: "corpus-index",
      loadCourtWeights: async () => await Promise.resolve(courtWeights),
    },
  });
  // One read for the provision's scope, which only chooses the path; one for
  // ids, citing sentences and rows (one repeatable-read transaction); one for
  // the language alternates.
  expect(reads - before).toBe(3);
});

test("a provision-only list cursor resumes only the request it was issued for", async () => {
  const db = drizzle({ client });
  // A second decision citing § 316 of the labour code, so the first page of
  // one has a continuation.
  const [extra] = await db
    .insert(caseLawProvisionCitations)
    .values({
      anchor: "par_316-odst_1",
      confidence: 0.9,
      decisionDate: "2024-01-01",
      decisionId: slovakId,
      jurisdiction: "CZE",
      section: 316,
      subsection: "1",
      sentenceText: "sentence par_316-odst_1",
      spanEnd: 60,
      spanStart: 50,
      unit: "section",
      workCollection: "Sb.",
      workIdentifier: "262/2006 Sb.",
      workNumber: 262,
      workYear: 2006,
    })
    .returning({ id: caseLawProvisionCitations.id });
  try {
    const request = {
      ...SEARCH_BODY,
      provision: { work: "262/2006 Sb.", anchor: "par_316" },
      limit: 1,
    } as const;
    const list = async (
      body: Parameters<typeof listCaseLawProvisionDecisions>[0]["body"],
    ) =>
      await listCaseLawProvisionDecisions({
        body,
        caseLawDb,
        dependencies: {
          servingGeneration: GENERATION,
          provider: "corpus-index",
          loadCourtWeights: async () => await Promise.resolve(courtWeights),
        },
      });
    const first = await list(request);
    if (!("hits" in first) || first.nextCursor === null) {
      throw new Error("expected a first page with a continuation");
    }
    expect(first.total).toEqual({ type: "not_counted" });
    const cursor = first.nextCursor;

    // The same request continues, to the other decision and the end.
    const second = await list({ ...request, cursor });
    if (!("hits" in second)) {
      throw new Error("expected the second page");
    }
    expect(second.nextCursor).toBeNull();
    expect(
      [...first.hits, ...second.hits]
        .map(({ decisionId }) => decisionId)
        .toSorted(),
    ).toEqual([String(czechId), String(slovakId)].toSorted());

    // Every changed filter, and a foreign string, is refused.
    for (const change of [
      { category: "B" },
      { hasLegalSentence: false },
      { court: "Nejvyšší správní soud" },
      { language: "sk" },
      { sort: "newest" as const },
      { provision: { work: "262/2006 Sb.", anchor: "par_317" } },
      { cursor: "not-a-list-cursor" },
    ]) {
      expect("hits" in (await list({ ...request, cursor, ...change }))).toBe(
        false,
      );
    }

    // A cursor of this very request whose key no longer fits the order's
    // column is refused as a cursor, never sent to the comparison.
    const [cursorContext, , cursorId] = decodePaginationCursor(cursor) ?? [];
    if (typeof cursorContext !== "string" || typeof cursorId !== "string") {
      throw new TypeError("expected a context and an id in the cursor");
    }
    for (const key of ["not-an-authority", Number.POSITIVE_INFINITY, null]) {
      const tampered = encodePaginationCursor([cursorContext, key, cursorId]);
      expect("hits" in (await list({ ...request, cursor: tampered }))).toBe(
        false,
      );
    }
    // Both decisions are undated, and `newest` lists them, in its last band.
    const newest = await list({ ...request, sort: "newest" });
    if (!("hits" in newest) || newest.nextCursor === null) {
      throw new Error("expected a newest first page with a continuation");
    }
    const [newestContext, newestDate, newestId] =
      decodePaginationCursor(newest.nextCursor) ?? [];
    expect(newestDate).toBeNull();
    const newestRest = await list({
      ...request,
      sort: "newest",
      cursor: newest.nextCursor,
    });
    if (!("hits" in newestRest)) {
      throw new Error("expected the newest second page");
    }
    expect(
      [...newest.hits, ...newestRest.hits]
        .map(({ decisionId }) => decisionId)
        .toSorted(),
    ).toEqual([String(czechId), String(slovakId)].toSorted());
    if (typeof newestContext !== "string" || typeof newestId !== "string") {
      throw new TypeError("expected a context and an id in the cursor");
    }
    for (const key of [7, "2024-13-45", "yesterday"]) {
      const tampered = encodePaginationCursor([newestContext, key, newestId]);
      expect(
        "hits" in
          (await list({ ...request, sort: "newest", cursor: tampered })),
      ).toBe(false);
    }
  } finally {
    if (extra !== undefined) {
      await db
        .delete(caseLawProvisionCitations)
        .where(eq(caseLawProvisionCitations.id, extra.id));
    }
  }
});

test("a citation removed after the scope read leaves the provision-only page", async () => {
  const db = drizzle({ client });
  const [extra] = await db
    .insert(caseLawProvisionCitations)
    .values({
      anchor: "par_316-odst_1",
      confidence: 0.9,
      decisionDate: "2024-01-01",
      decisionId: slovakId,
      jurisdiction: "CZE",
      section: 316,
      subsection: "1",
      sentenceText: "sentence par_316-odst_1",
      spanEnd: 60,
      spanStart: 50,
      unit: "section",
      workCollection: "Sb.",
      workIdentifier: "262/2006 Sb.",
      workNumber: 262,
      workYear: 2006,
    })
    .returning({ id: caseLawProvisionCitations.id });
  if (extra === undefined) {
    throw new Error("expected the inserted citation");
  }
  try {
    let scopeRead = false;
    const removingAfterScopeRead = asTestRaw<CaseLawPublicReadDb>(
      async (
        fn: Parameters<CaseLawPublicReadDb>[0],
        options: Parameters<CaseLawPublicReadDb>[1],
      ) => {
        const answer = await caseLawDb(fn, options);
        if (!scopeRead) {
          scopeRead = true;
          await db
            .delete(caseLawProvisionCitations)
            .where(eq(caseLawProvisionCitations.id, extra.id));
        }
        return answer;
      },
    );
    const listed = await listCaseLawProvisionDecisions({
      body: {
        ...SEARCH_BODY,
        provision: { work: "262/2006 Sb.", anchor: "par_316" },
      },
      caseLawDb: removingAfterScopeRead,
      dependencies: {
        servingGeneration: GENERATION,
        provider: "corpus-index",
        loadCourtWeights: async () => await Promise.resolve(courtWeights),
      },
    });
    if (!("hits" in listed)) {
      throw new Error("expected a page");
    }
    expect(listed.hits.map(({ decisionId }) => decisionId)).toEqual([
      String(czechId),
    ]);
  } finally {
    await db
      .delete(caseLawProvisionCitations)
      .where(eq(caseLawProvisionCitations.id, extra.id));
  }
});

test("a sparse broad provision walk resumes from its bounded examined candidates", async () => {
  const db = drizzle({ client });
  await db
    .update(caseLawDecisions)
    .set({ citationAuthority: 3 })
    .where(eq(caseLawDecisions.id, slovakId));
  const request = {
    ...SEARCH_BODY,
    provision: { work: "262/2006 Sb.", anchor: "par_316" },
    limit: 1,
  } as const;
  const list = async (cursor?: string) =>
    await listCaseLawProvisionDecisions({
      body: { ...request, ...(cursor === undefined ? {} : { cursor }) },
      caseLawDb,
      dependencies: {
        candidateBudget: 1,
        provisionIdSetMax: 0,
        servingGeneration: GENERATION,
        provider: "corpus-index",
        loadCourtWeights: async () => await Promise.resolve(courtWeights),
      },
    });
  try {
    // The first candidate does not cite the provision and spends the whole
    // budget: an empty page that continues after it.
    const first = await list();
    if (!("hits" in first) || first.nextCursor === null) {
      throw new Error("expected an empty bounded page with a continuation");
    }
    expect(first.hits).toEqual([]);
    expect(first.paginationOutcome).toEqual(
      SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE,
    );
    const second = await list(first.nextCursor);
    if (!("hits" in second)) {
      throw new Error("expected the resumed page");
    }
    expect(second.hits.map(({ decisionId }) => decisionId)).toEqual([
      String(czechId),
    ]);
    // The budget ran out on the hit itself, so the list still continues.
    expect(second.nextCursor).not.toBeNull();
  } finally {
    await db
      .update(caseLawDecisions)
      .set({ citationAuthority: 1 })
      .where(eq(caseLawDecisions.id, slovakId));
  }
});

/**
 * A provision whose anchor every link below shares, with its letter skipped
 * in the anchor: links that miss the letter still sit inside the subtree the
 * probe reads, so they spend its row budget. The work is cited nowhere else.
 */
const GAPPED_PROVISION = {
  work: "77/2001 Sb.",
  anchor: "par_5",
  letter: "z",
} as const;
/** Two whole probe budgets of misses, then a few more before the match. */
const GAPPED_MISSES = LIMITS.caseLawProvisionLinkProbeMax * 2 + 5;

const gappedLink = (
  decisionId: SafeId<"caseLawDecision">,
  spanStart: number,
  letter: string,
): typeof caseLawProvisionCitations.$inferInsert => ({
  anchor: GAPPED_PROVISION.anchor,
  confidence: 0.9,
  decisionDate: "2024-01-01",
  decisionId,
  jurisdiction: "CZE",
  section: 5,
  letter,
  sentenceText: `sentence par_5 písm. ${letter}`,
  spanEnd: spanStart + 1,
  spanStart,
  unit: "section",
  workCollection: "Sb.",
  workIdentifier: GAPPED_PROVISION.work,
  workNumber: 77,
  workYear: 2001,
});

const gappedMisses = (decisionId: SafeId<"caseLawDecision">) =>
  Array.from({ length: GAPPED_MISSES }, (_, index) =>
    gappedLink(decisionId, index + 1, "a"),
  );

/**
 * The Czech decision cites the provision only after more links than two
 * probes read; the Slovak one cites it at once. `missesOnly` decisions carry
 * the same misses and no citing link.
 */
const withGappedLinks = async (
  { missesOnly = [] }: { missesOnly?: SafeId<"caseLawDecision">[] },
  run: () => Promise<void>,
) => {
  const db = drizzle({ client });
  await db
    .insert(caseLawProvisionCitations)
    .values([
      ...gappedMisses(czechId),
      gappedLink(czechId, GAPPED_MISSES + 1, "z"),
      gappedLink(slovakId, 1, "z"),
      ...missesOnly.flatMap(gappedMisses),
    ]);
  try {
    await run();
  } finally {
    await db
      .delete(caseLawProvisionCitations)
      .where(
        eq(caseLawProvisionCitations.workIdentifier, GAPPED_PROVISION.work),
      );
  }
};

const listGapped = async (
  sort: "relevance" | "newest",
  cursor: string | undefined,
  limit = 1,
) => {
  const listed = await listCaseLawProvisionDecisions({
    body: {
      ...SEARCH_BODY,
      provision: GAPPED_PROVISION,
      sort,
      limit,
      ...(cursor === undefined ? {} : { cursor }),
    },
    caseLawDb,
    dependencies: {
      provisionIdSetMax: 0,
      servingGeneration: GENERATION,
      provider: "corpus-index",
      loadCourtWeights: async () => await Promise.resolve(courtWeights),
    },
  });
  if (!("hits" in listed)) {
    throw new Error("expected a provision list page");
  }
  return listed;
};

const resumedProbeCases: {
  sort: "relevance" | "newest";
  pages: SafeId<"caseLawDecision">[][];
}[] = [
  // The Czech decision ranks first by authority: two pages resume its probe
  // before it is emitted, and the list then reads on to the Slovak one.
  { sort: "relevance", pages: [[], [], [czechId], [slovakId]] },
  // Undated, newest reads by id: the Slovak hit fills the first page before
  // the Czech probe stops, and the resumed probe emits it on the last.
  { sort: "newest", pages: [[slovakId], [], [czechId]] },
];

test.each(resumedProbeCases)(
  "a $sort provision list resumes a probe past its link budget, emits the decision and reads on",
  async ({ sort, pages }) => {
    await withGappedLinks({}, async () => {
      const read: string[][] = [];
      const cursors: string[] = [];
      let cursor: string | undefined;
      while (read.length < pages.length) {
        // db-await-in-loop: each page resumes from the cursor the previous page issued.
        const page = await listGapped(sort, cursor);
        read.push(page.hits.map(({ decisionId }) => decisionId));
        if (page.nextCursor === null) {
          break;
        }
        cursors.push(page.nextCursor);
        cursor = page.nextCursor;
      }
      expect(read).toEqual(pages.map((ids) => ids.map(String)));
      // The last page ends the list: no cursor after it.
      expect(cursors).toHaveLength(pages.length - 1);
      // Every cursor moves on, including the two that resume one probe.
      expect(new Set(cursors).size).toBe(cursors.length);
    });
  },
);

test("a provision list whose resumed decision left the list reads on from its position", async () => {
  const db = drizzle({ client });
  await withGappedLinks({}, async () => {
    const first = await listGapped("relevance", undefined);
    expect(first.hits).toEqual([]);
    const cursor =
      first.nextCursor ?? panic("expected a cursor resuming the probe");
    // Moved out of the listed country between the pages: the resumed probe
    // finds no decision to resume.
    await db
      .update(caseLawDecisions)
      .set({ country: "SVK" })
      .where(eq(caseLawDecisions.id, czechId));
    try {
      const second = await listGapped("relevance", cursor);
      expect(second.hits.map(({ decisionId }) => decisionId)).toEqual([
        String(slovakId),
      ]);
      expect(second.nextCursor).toBeNull();
    } finally {
      await db
        .update(caseLawDecisions)
        .set({ country: "CZE" })
        .where(eq(caseLawDecisions.id, czechId));
    }
  });
});

test("a resumed probe's match and the walk after it fill one page together", async () => {
  await withGappedLinks({}, async () => {
    // A third decision citing the provision at once, ranked below the others.
    await drizzle({ client })
      .insert(caseLawProvisionCitations)
      .values(gappedLink(withheldId, 1, "z"));
    const pages: string[][] = [];
    let cursor: string | undefined;
    do {
      // db-await-in-loop: each page resumes from the cursor the previous page issued.
      const page = await listGapped("relevance", cursor, 2);
      pages.push(page.hits.map(({ decisionId }) => decisionId));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined && pages.length < 6);
    // The third page holds the resumed match and the walk's first match; a
    // walk stopped one row short would end the list there and lose the last.
    expect(pages).toEqual([
      [],
      [],
      [String(czechId), String(slovakId)],
      [String(withheldId)],
    ]);
  });
});

const walkRanks = {
  relevance: {
    key: publishedCaseLawDecisions.citationAuthority,
    direction: desc,
  },
  newest: {
    key: decisionDateRankSql("newest", publishedCaseLawDecisions.decisionDate),
    direction: desc,
  },
} as const satisfies Record<"relevance" | "newest", ProvisionRank>;

/** The plan nodes from `root` down to the first node `match` accepts. */
const planPathTo = (
  root: Record<string, unknown>,
  match: (node: Record<string, unknown>) => boolean,
): Record<string, unknown>[] | null => {
  if (match(root)) {
    return [root];
  }
  const children = root["Plans"];
  if (!isUnknownArray(children)) {
    return null;
  }
  for (const child of children) {
    if (!isRecord(child)) {
      return panic("The walk plan has a malformed child");
    }
    const below = planPathTo(child, match);
    if (below !== null) {
      return [root, ...below];
    }
  }
  return null;
};

test.each([
  { sort: "relevance", first: () => czechId },
  { sort: "newest", first: () => slovakId },
] as const)(
  "the $sort walk orders its rows in SQL and pulls candidates only until it stops",
  async ({ sort, first }) => {
    await withGappedLinks({}, async () => {
      await caseLawDb(async (tx) => {
        const walk = { budget: 10, stopAfter: 1 };
        const query = provisionDecisionWalkQuery(tx, {
          body: { ...SEARCH_BODY, provision: GAPPED_PROVISION },
          generation: GENERATION,
          after: undefined,
          rank: walkRanks[sort],
          ...walk,
        });
        // The rank order is the outer query's own ORDER BY, not the plan's.
        expect(query.toSQL().sql).toMatch(
          /order by "ranked"\."rank_key" desc, "ranked"\."id" desc limit \$\d+$/u,
        );
        const rows = assertProvisionWalkOrder(await query, walk);
        expect(rows.map(({ id }) => id)).toEqual([first()]);
        const plan = explainRoot(
          await tx.execute(
            sql`EXPLAIN (ANALYZE, FORMAT JSON) ${query.getSQL()}`,
          ),
        );
        // The candidates are numbered by the one window over the rank.
        const path =
          planPathTo(plan, (node) => node["Node Type"] === "WindowAgg") ??
          panic("The walk plan numbers no ranked candidates");
        // No sort above the candidates: the ORDER BY is met by the order
        // they stream in, so the walk stops pulling at its first stop.
        expect(
          path.slice(0, -1).map((node) => node["Node Type"]),
        ).not.toContain("Sort");
        const ranked = path.at(-1) ?? panic("The walk plan path is empty");
        expect(ranked["Actual Rows"]).toBe(rows.at(-1)?.ordinal);
      });
    });
  },
);

test("the walk order check refuses rows out of rank order, past the budget or past the stop", () => {
  const walk = { budget: 5, stopAfter: 3 };
  const rows = (...ordinals: number[]) =>
    ordinals.map((ordinal) => ({ ordinal }));
  expect(assertProvisionWalkOrder(rows(1, 3, 5), walk)).toEqual(rows(1, 3, 5));
  expect(assertProvisionWalkOrder([], walk)).toEqual([]);
  for (const refused of [
    rows(2, 1),
    rows(2, 2),
    rows(0),
    rows(1, 6),
    rows(1, 2, 3, 4),
    rows(1.5),
  ]) {
    expect(() => assertProvisionWalkOrder(refused, walk)).toThrow(
      /^The provision walk returned /u,
    );
  }
});

/** A provision only the sparse corpus below cites. */
const SPARSE_PROVISION = { work: "55/1999 Sb.", anchor: "par_9" } as const;
const SPARSE_CORPUS_SIZE = 36;
const SPARSE_COURT = "Ústavní soud";
/** Together these admit one decision in four of the sparse corpus. */
const SPARSE_FILTERS = {
  courts: [SPARSE_COURT],
  dateFrom: "2024-01-01",
  dateTo: "2024-12-31",
};

type SparseDecision = {
  id: SafeId<"caseLawDecision">;
  index: number;
  cites: boolean;
  admitted: boolean;
};

/**
 * Czech decisions ranked above every other one, by `100 + index`. Every
 * third cites {@link SPARSE_PROVISION}; the court and the date alternate so
 * {@link SPARSE_FILTERS} admit only `index % 4 === 0`, each filter rejecting
 * rows the other admits. Three decisions both cite and pass.
 */
const withSparseFilteredCorpus = async (
  run: (decisions: readonly SparseDecision[]) => Promise<void>,
) => {
  const db = drizzle({ client });
  const decisions = Array.from({ length: SPARSE_CORPUS_SIZE }, (_, index) => ({
    id: createSafeId<"caseLawDecision">(),
    index,
    court: index % 2 === 0 ? SPARSE_COURT : "Nejvyšší soud",
    decisionDate: index % 4 < 2 ? "2024-03-15" : "2021-06-01",
    cites: index % 3 === 0,
    admitted: index % 4 === 0,
  }));
  const ids = decisions.map(({ id }) => id);
  const held = decisions.map(({ id }) =>
    heldProjection({
      entityId: id,
      generation: GENERATION,
      indexId: INDEX_ID,
      intentId: createSafeId<"corpusIndexProjectionIntent">(),
    }),
  );
  await db.insert(caseLawDecisions).values(
    decisions.map(({ id, index, court, decisionDate }) => ({
      id,
      sourceId,
      caseNumber: `sparse/${String(index)}`,
      court,
      country: "CZE",
      language: "cs",
      decisionDate,
      citationAuthority: 100 + index,
      fulltext: "Synthetic decision text.",
    })),
  );
  await db
    .insert(corpusIndexProjectionIntents)
    .values(held.map(({ intent }) => intent));
  await db
    .insert(corpusIndexProjectionStates)
    .values(held.map(({ state }) => state));
  await db.insert(caseLawProvisionCitations).values(
    decisions
      .filter(({ cites }) => cites)
      .map(({ id, decisionDate }) => ({
        anchor: SPARSE_PROVISION.anchor,
        confidence: 0.9,
        decisionDate,
        decisionId: id,
        jurisdiction: "CZE",
        section: 9,
        sentenceText: "sentence par_9",
        spanEnd: 20,
        spanStart: 10,
        unit: "section" as const,
        workCollection: "Sb.",
        workIdentifier: SPARSE_PROVISION.work,
        workNumber: 55,
        workYear: 1999,
      })),
  );
  try {
    await run(decisions);
  } finally {
    await db
      .delete(caseLawProvisionCitations)
      .where(
        eq(caseLawProvisionCitations.workIdentifier, SPARSE_PROVISION.work),
      );
    await db
      .delete(corpusIndexProjectionStates)
      .where(inArray(corpusIndexProjectionStates.entityId, ids));
    await db
      .delete(corpusIndexProjectionIntents)
      .where(inArray(corpusIndexProjectionIntents.entityId, ids));
    await db.delete(caseLawDecisions).where(inArray(caseLawDecisions.id, ids));
  }
};

test("a filtered broad provision list spends its budget on examined rank rows and lists every match once", async () => {
  await withSparseFilteredCorpus(async (decisions) => {
    const budget = 5;
    const [ranked] = await drizzle({ client })
      .select({ count: sql<number>`count(*)::int` })
      .from(publishedCaseLawDecisions)
      .where(eq(publishedCaseLawDecisions.country, "CZE"));
    const czechDecisions = ranked?.count ?? panic("expected a Czech count");
    const pages: { hits: string[]; nextCursor: string | null }[] = [];
    let cursor: string | undefined;
    // Each page examines at most `budget` rank rows, so the country is
    // walked within this many pages; a page per examined row would not fit.
    const maxPages = Math.ceil(czechDecisions / budget) + 1;
    do {
      // db-await-in-loop: each page resumes from the cursor the previous page issued.
      const page = await listCaseLawProvisionDecisions({
        body: {
          ...SEARCH_BODY,
          ...SPARSE_FILTERS,
          provision: SPARSE_PROVISION,
          limit: 1,
          ...(cursor === undefined ? {} : { cursor }),
        },
        caseLawDb,
        dependencies: {
          candidateBudget: budget,
          provisionIdSetMax: 0,
          servingGeneration: GENERATION,
          provider: "corpus-index",
          loadCourtWeights: async () => await Promise.resolve(courtWeights),
        },
      });
      if (!("hits" in page)) {
        throw new Error("expected a filtered provision page");
      }
      // An empty page that continues says so; every other page is whole.
      expect(page.paginationOutcome).toEqual(
        page.hits.length === 0 && page.nextCursor !== null
          ? SEARCH_PAGINATION_TRUNCATED_EMPTY_PAGE
          : SEARCH_PAGINATION_COMPLETE,
      );
      pages.push({
        hits: page.hits.map(({ decisionId }) => decisionId),
        nextCursor: page.nextCursor,
      });
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined && pages.length <= maxPages);
    expect(cursor).toBeUndefined();
    expect(pages.length).toBeLessThanOrEqual(maxPages);
    // Every decision that cites the provision and passes the filters, once,
    // in rank order.
    expect(pages.flatMap(({ hits }) => hits)).toEqual(
      decisions
        .filter(({ cites, admitted }) => cites && admitted)
        .toSorted((left, right) => right.index - left.index)
        .map(({ id }) => String(id)),
    );
    // A page whose examined rows held no match still continues.
    expect(
      pages.some(
        ({ hits, nextCursor }) => hits.length === 0 && nextCursor !== null,
      ),
    ).toBe(true);
    const cursors = pages.flatMap(({ nextCursor }) =>
      nextCursor === null ? [] : [nextCursor],
    );
    expect(new Set(cursors).size).toBe(cursors.length);
  });
});

test("a filtered walk reads at most its budget of rank rows and probes only the rows its filters admit", async () => {
  await withSparseFilteredCorpus(async (decisions) => {
    await caseLawDb(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      // The seven top-ranked rows: indexes 35 down to 29. The filters admit
      // only 32, which does not cite the provision; 29, the last examined
      // row, is not admitted.
      const walk = { budget: 7, stopAfter: 2 };
      const query = provisionDecisionWalkQuery(tx, {
        body: {
          ...SEARCH_BODY,
          ...SPARSE_FILTERS,
          provision: SPARSE_PROVISION,
        },
        generation: GENERATION,
        after: undefined,
        rank: walkRanks.relevance,
        ...walk,
      });
      const boundary =
        decisions.find(({ index }) => index === 29) ??
        panic("expected the boundary decision");
      // The walk hands back only the position it stopped at, with no outcome.
      expect(assertProvisionWalkOrder(await query, walk)).toEqual([
        expect.objectContaining({
          id: boundary.id,
          ordinal: walk.budget,
          provisionOutcome: null,
        }),
      ]);
      const plan = explainRoot(
        await tx.execute(sql`EXPLAIN (ANALYZE, FORMAT JSON) ${query.getSQL()}`),
      );
      const path =
        planPathTo(plan, (node) => node["Node Type"] === "WindowAgg") ??
        panic("The walk plan numbers no ranked rows");
      // No sort above the ranked rows, so the stop is the read's stop.
      expect(path.slice(0, -1).map((node) => node["Node Type"])).not.toContain(
        "Sort",
      );
      const nodes: Record<string, unknown>[] = [plan];
      for (let index = 0; index < nodes.length; index += 1) {
        const children = nodes.at(index)?.["Plans"];
        if (isUnknownArray(children)) {
          nodes.push(...children.filter(isRecord));
        }
      }
      const rankScans = nodes.filter(
        (node) => node["Index Name"] === CASE_LAW_PROVISION_SEARCH_INDEX.name,
      );
      expect(rankScans.length).toBeGreaterThan(0);
      // The filters are not checked inside the rank scan, so they cannot
      // stretch it: it reads the budget and stops.
      for (const scan of rankScans) {
        expect(Number(scan["Actual Rows"])).toBeLessThanOrEqual(
          walk.budget + 1,
        );
        expect(scan["Rows Removed by Filter"] ?? 0).toBe(0);
      }
      // One link probe: the one examined row the filters admit.
      const probes = nodes.filter(
        (node) => node["Relation Name"] === "case_law_provision_citations",
      );
      expect(
        probes.reduce((loops, node) => loops + Number(node["Actual Loops"]), 0),
      ).toBe(1);
    });
  });
});

test("the unresolved row statements leave provision membership to their query forms", async () => {
  await caseLawDb(async (tx) => {
    // The Czech decision cites § 316 of the labour code; the Slovak one cites
    // § 31 of it and § 316 of another act.
    const options = {
      admission: "indexed" as const,
      courtWeights,
      body: {
        ...SEARCH_BODY,
        provision: { work: "262/2006 Sb.", anchor: "par_316" },
      },
      generation: GENERATION,
      ids: [czechId, slovakId],
    };
    for (const statement of [
      unresolvedCandidateDecisionRowsStatement(tx, options),
      unresolvedPageDecisionRowsStatement(tx, options),
      servableCandidateRevisionsStatement(tx, options),
    ]) {
      const outcomes = new Map(
        (await statement).map(({ id, row }) => [
          id,
          row?.provisionOutcome?.type,
        ]),
      );
      expect(outcomes).toEqual(
        new Map([
          [String(czechId), "match"],
          [String(slovakId), "noMatch"],
        ]),
      );
    }
    for (const read of [
      await candidateDecisionRowsQuery(tx, options),
      await pageDecisionRowsQuery(tx, options),
      // The keyed read an index-ranked search admits its candidates by.
      await servableCandidateRevisionsQuery(tx, options),
    ]) {
      expect(read.rows.map(({ id }) => String(id))).toEqual([String(czechId)]);
      expect(read.dispositions).toEqual([{ id: slovakId, type: "excluded" }]);
    }
  });
});

/**
 * Takes the rank index away the way a deploy finds it before the online
 * build: absent under its name, or left invalid by a build that has not
 * finished. Neither rebuilds it, so the table's planner statistics, which
 * later tests' plans read, stay as they were.
 */
const withoutRankIndex = async (
  state: "missing" | "invalid",
  run: () => Promise<void>,
) => {
  const name = CASE_LAW_PROVISION_SEARCH_INDEX.name;
  const away = `${name}_away`;
  const set = (valid: boolean) =>
    `UPDATE pg_catalog.pg_index SET indisvalid = ${String(valid)} WHERE indexrelid = 'public."${name}"'::regclass`;
  await client.exec(
    state === "missing"
      ? `ALTER INDEX public."${name}" RENAME TO "${away}"`
      : set(false),
  );
  try {
    await run();
  } finally {
    await client.exec(
      state === "missing"
        ? `ALTER INDEX public."${away}" RENAME TO "${name}"`
        : set(true),
    );
  }
};

test.each(["missing", "invalid"] as const)(
  "a broad relevance list waits for its rank index while it is %s; other lists read on",
  async (state) => {
    await withGappedLinks({}, async () => {
      const broadRelevance = async () =>
        await listCaseLawProvisionDecisions({
          body: { ...SEARCH_BODY, provision: GAPPED_PROVISION, limit: 1 },
          caseLawDb,
          dependencies: {
            provisionIdSetMax: 0,
            servingGeneration: GENERATION,
            provider: "corpus-index",
            loadCourtWeights: async () => await Promise.resolve(courtWeights),
          },
        });
      await withoutRankIndex(state, async () => {
        expect(await broadRelevance()).toMatchObject({
          code: 503,
          response: { code: SEARCH_INDEX_UNAVAILABLE_CODE, retryable: true },
        });
        // The newest walk reads the date index, built long before.
        const newest = await listGapped("newest", undefined);
        expect(newest.hits.map(({ decisionId }) => decisionId)).toEqual([
          String(slovakId),
        ]);
        // A small citing set is read by id, never walked.
        const idSet = await listCaseLawProvisionDecisions({
          body: {
            ...SEARCH_BODY,
            provision: { work: "262/2006 Sb.", anchor: "par_316" },
          },
          caseLawDb,
          dependencies: {
            servingGeneration: GENERATION,
            provider: "corpus-index",
            loadCourtWeights: async () => await Promise.resolve(courtWeights),
          },
        });
        expect(
          "hits" in idSet ? idSet.hits.map(({ decisionId }) => decisionId) : [],
        ).toEqual([String(czechId)]);
      });
      // Once the index is valid, the same list walks.
      const ready = await broadRelevance();
      if (!("hits" in ready)) {
        throw new Error("expected a page once the rank index is built");
      }
      expect(ready.nextCursor).not.toBeNull();
    });
  },
);

test("a broad newest list pages through plain position cursors", async () => {
  const db = drizzle({ client });
  // A second decision citing § 316 of the labour code at once, so a broad
  // newest list has two hits and no probe to resume.
  const [extra] = await db
    .insert(caseLawProvisionCitations)
    .values({
      anchor: "par_316-odst_1",
      confidence: 0.9,
      decisionDate: "2024-01-01",
      decisionId: slovakId,
      jurisdiction: "CZE",
      section: 316,
      subsection: "1",
      sentenceText: "sentence par_316-odst_1",
      spanEnd: 60,
      spanStart: 50,
      unit: "section",
      workCollection: "Sb.",
      workIdentifier: "262/2006 Sb.",
      workNumber: 262,
      workYear: 2006,
    })
    .returning({ id: caseLawProvisionCitations.id });
  try {
    const list = async (cursor: string | undefined) => {
      const listed = await listCaseLawProvisionDecisions({
        body: {
          ...SEARCH_BODY,
          provision: { work: "262/2006 Sb.", anchor: "par_316" },
          sort: "newest",
          limit: 1,
          ...(cursor === undefined ? {} : { cursor }),
        },
        caseLawDb,
        dependencies: {
          provisionIdSetMax: 0,
          servingGeneration: GENERATION,
          provider: "corpus-index",
          loadCourtWeights: async () => await Promise.resolve(courtWeights),
        },
      });
      if (!("hits" in listed)) {
        throw new Error("expected a newest provision page");
      }
      return listed;
    };
    const first = await list(undefined);
    const cursor = first.nextCursor ?? panic("expected a second page");
    // A plain cursor is the position's own: request digest, date band, id.
    const parts = decodePaginationCursor(cursor) ?? [];
    expect(parts).toHaveLength(3);
    expect(parts.at(1)).toBeNull();
    const second = await list(cursor);
    expect(second.nextCursor).toBeNull();
    expect(
      [...first.hits, ...second.hits].map(({ decisionId }) => decisionId),
    ).toEqual([String(slovakId), String(czechId)]);
  } finally {
    if (extra !== undefined) {
      await db
        .delete(caseLawProvisionCitations)
        .where(eq(caseLawProvisionCitations.id, extra.id));
    }
  }
});

test("a probe cursor whose resume position an integer column cannot hold is an invalid cursor", async () => {
  await withGappedLinks({}, async () => {
    const first = await listGapped("relevance", undefined);
    const cursor =
      first.nextCursor ?? panic("expected a cursor resuming the probe");
    const [tag, positionCursor, probe] = decodePaginationCursor(cursor) ?? [];
    if (
      typeof tag !== "string" ||
      typeof positionCursor !== "string" ||
      !isRecord(probe) ||
      typeof probe["anchor"] !== "string"
    ) {
      throw new TypeError("expected a probe position in the cursor");
    }
    const anchor = probe["anchor"];
    // The issued cursor resumes.
    expect((await listGapped("relevance", cursor)).hits).toEqual([]);
    for (const spanStart of [2 ** 31, -1, 1.5, Number.MAX_SAFE_INTEGER]) {
      const tampered = encodePaginationCursor([
        tag,
        positionCursor,
        { anchor, spanStart },
      ]);
      expect(
        // db-await-in-loop: one refusal per out-of-range position.
        await listCaseLawProvisionDecisions({
          body: {
            ...SEARCH_BODY,
            provision: GAPPED_PROVISION,
            limit: 1,
            cursor: tampered,
          },
          caseLawDb,
          dependencies: {
            provisionIdSetMax: 0,
            servingGeneration: GENERATION,
            provider: "corpus-index",
            loadCourtWeights: async () => await Promise.resolve(courtWeights),
          },
        }),
      ).toMatchObject({ code: 400, response: { message: "Invalid cursor" } });
    }
  });
});

test("the provision cursor codec tells a probe cursor from a plain one by its tag, not its length", () => {
  type Position = { key: string };
  // A position codec whose own cursors have two parts, the length a probe
  // cursor once had.
  const codec = provisionListCursorCodec<Position>({
    encode: ({ key }) => encodePaginationCursor(["scope", key]),
    decode: (cursor) => {
      const [scope, key] = decodePaginationCursor(cursor) ?? [];
      return scope === "scope" && typeof key === "string" ? { key } : null;
    },
  });
  const position = { key: "a" };
  const probe = { anchor: "par_5", spanStart: 7 };
  expect(codec.decode(codec.encode({ position }))).toEqual({ position });
  expect(codec.decode(codec.encode({ position, probe }))).toEqual({
    position,
    probe,
  });
  const probed =
    decodePaginationCursor(codec.encode({ position, probe })) ?? [];
  const [tag] = probed;
  if (typeof tag !== "string") {
    throw new TypeError("expected a tag opening the probe cursor");
  }
  for (const refused of [
    encodePaginationCursor([tag, codec.encode({ position })]),
    encodePaginationCursor([tag, codec.encode({ position }), probe, "extra"]),
    encodePaginationCursor([
      tag,
      codec.encode({ position }),
      { ...probe, spanStart: 2 ** 31 },
    ]),
    encodePaginationCursor(["scope", 1]),
  ]) {
    expect(codec.decode(refused)).toBeNull();
  }
});

test("the Postgres relaxed statement says which query words each decision holds", async () => {
  // Executed under the reader role, as the handler runs it: the per-word
  // array must line up with the query's distinct words in order.
  const plan = caseLawSearchPlan({
    body: { country: "CZE", query: "chybějící sampleword chybějící" },
    configs: [
      {
        languages: ["cs"],
        regconfig: "simple",
        includeDefault: false,
        useUnaccent: false,
      },
    ],
    courtWeights,
    excerpt: DEFAULT_SEARCH_EXCERPT,
    limit: 10,
    parsedCursor: null,
    queryUsed: "chybějící sampleword chybějící",
    sort: DEFAULT_SEARCH_SORT,
    match: "any",
  });
  const result = await withPublicLawReaderRole(
    drizzle({ client }),
    async (tx) => await tx.execute(plan.hits),
  );
  expect(result.rows.length).toBeGreaterThan(0);
  for (const row of result.rows) {
    expect(row["term_matches"]).toEqual([false, true]);
  }
});

test("the Postgres search plan and the engine page read agree on a citation past the probe budget", async () => {
  await withGappedLinks({ missesOnly: [withheldId] }, async () => {
    const planIds = async (provision?: typeof GAPPED_PROVISION) => {
      const plan = caseLawSearchPlan({
        body: {
          country: "CZE",
          query: "sampleword",
          ...(provision === undefined ? {} : { provision }),
        },
        configs: [
          {
            languages: ["cs"],
            regconfig: "simple",
            includeDefault: false,
            useUnaccent: false,
          },
        ],
        courtWeights,
        excerpt: DEFAULT_SEARCH_EXCERPT,
        limit: 10,
        parsedCursor: null,
        queryUsed: "sampleword",
        sort: DEFAULT_SEARCH_SORT,
      });
      const result = await withPublicLawReaderRole(
        drizzle({ client }),
        async (tx) => await tx.execute(plan.hits),
      );
      return result.rows.map((row) => String(row["decision_id"])).toSorted();
    };
    const engineIds = async (provision?: typeof GAPPED_PROVISION) =>
      await caseLawDb(async (tx) => {
        const options = {
          admission: "indexed" as const,
          courtWeights,
          body: {
            ...SEARCH_BODY,
            ...(provision === undefined ? {} : { provision }),
          },
          generation: GENERATION,
          ids: [czechId, withheldId],
        };
        const candidates = await candidateDecisionRowsQuery(tx, options);
        const page = await pageDecisionRowsQuery(tx, options);
        const servable = await servableCandidateRevisionsQuery(tx, options);
        const candidateIds = candidates.rows.map(({ id }) => String(id));
        for (const read of [page, servable]) {
          expect(read.rows.map(({ id }) => String(id)).toSorted()).toEqual(
            candidateIds.toSorted(),
          );
        }
        return candidateIds.toSorted();
      });
    // Both decisions are in both reads before the provision narrows them.
    const both = [czechId, withheldId].map(String).toSorted();
    expect(await planIds()).toEqual(both);
    expect(await engineIds()).toEqual(both);
    // Each has more misses than one probe reads; only the Czech one cites
    // the provision after them. Both providers keep it and drop the other.
    expect(await planIds(GAPPED_PROVISION)).toEqual([String(czechId)]);
    expect(await engineIds(GAPPED_PROVISION)).toEqual([String(czechId)]);
  });
});

// The probe reads the provision's own links through the decision's
// work-subtree index. It never scans the table, and never walks every link
// of the act, which for a civil code is millions of rows.
test("the provision filter reads links through an index, never by scanning them", async () => {
  await caseLawDb(async (tx) => {
    await tx.execute(sql`SET LOCAL enable_seqscan = off`);
    const options = {
      admission: "indexed" as const,
      courtWeights,
      body: {
        ...SEARCH_BODY,
        provision: {
          work: "262/2006 Sb.",
          anchor: "par_316-odst_2",
          subsection: "2",
        },
      },
      generation: GENERATION,
      ids: [czechId, slovakId],
    };
    for (const query of [
      unresolvedCandidateDecisionRowsStatement(tx, options),
      unresolvedPageDecisionRowsStatement(tx, options),
    ]) {
      const plan = JSON.stringify(
        await tx.execute(sql`EXPLAIN (COSTS OFF) ${query.getSQL()}`),
      );
      expect(plan).toMatch(
        /Index (?:Only )?Scan using case_law_provision_citations_decision_work_subtree_idx/u,
      );
      expect(plan).not.toContain("Seq Scan on case_law_provision_citations");
    }
  });
});

test("every decision citing a provision is read from the provision's own anchor range, not the whole act", async () => {
  await caseLawDb(async (tx) => {
    await tx.execute(sql`SET LOCAL enable_seqscan = off`);
    const plan = JSON.stringify(
      await tx.execute(
        sql`EXPLAIN (COSTS OFF) ${provisionScopeLinksQuery(tx, {
          jurisdiction: "CZE",
          // § 2910 písm. a): a level below a gap is compared within the
          // seek, never in place of it.
          provision: { work: "89/2012 Sb.", anchor: "par_2910", letter: "a" },
        }).getSQL()}`,
      ),
    );
    expect(plan).toMatch(
      /Index (?:Only )?Scan using case_law_provision_citations_work_citing_idx/u,
    );
    // The anchor bounds are the seek, not a filter over the act's links.
    // One plan row per object: `[^}]` keeps the match inside the row.
    expect(plan).toMatch(/Index Cond: [^}]*anchor[^}]*>=/u);
    expect(plan).not.toContain("case_law_provision_citations_work_idx");
  });
});

test.each([true, false])(
  "metadata filters keep the decision-id access path (%s)",
  async (hasLegalSentence) => {
    await caseLawDb(async (tx) => {
      await tx.execute(sql`SET LOCAL enable_seqscan = off`);
      const options = {
        admission: "indexed" as const,
        courtWeights,
        body: { ...SEARCH_BODY, category: "A", hasLegalSentence },
        generation: GENERATION,
        ids: [czechId, slovakId],
      };
      for (const query of [
        unresolvedCandidateDecisionRowsStatement(tx, options),
        unresolvedPageDecisionRowsStatement(tx, options),
      ]) {
        const plan = JSON.stringify(
          await tx.execute(sql`EXPLAIN (COSTS OFF) ${query.getSQL()}`),
        );
        expect(plan).toMatch(
          /(?:Index(?: Only)? Scan using|Bitmap Index Scan on) case_law_decisions_(?:pkey|search_candidate(?:_published)?_idx)/u,
        );
        expect(plan).toContain("Index Cond:");
        expect(plan).toContain("id = ANY");
        expect(plan).not.toContain("Seq Scan on case_law_decisions");
      }
    });
  },
);

test("corpus hydration and page reads apply the same case-insensitive type filter", async () => {
  for (const country of ["CZE", "SVK"]) {
    const expected = country === "CZE" ? [czechId, slovakId] : [foreignId];
    for (const decisionType of ["nález", "Nález", "NÁLEZ"]) {
      const hydrated: HydratedRows = new Map();
      const scoped = {
        body: { ...SEARCH_BODY, country, decisionType },
        caseLawDb,
        courtWeights,
        generation: GENERATION,
      };
      await rehydrateCaseLawCandidates({
        ...scoped,
        candidates: candidatesOf(czechId, slovakId, foreignId, closedId),
        hydrated,
      });
      // Rejected candidates stay cached as null so later rounds do not reread them.
      const matchedIds = [...hydrated]
        .filter(([, row]) => row !== null)
        .map(([id]) => id);
      expect(matchedIds.toSorted()).toEqual(expected.toSorted());
      for (const id of [czechId, slovakId, foreignId, closedId]) {
        if (!expected.includes(id)) {
          expect(hydrated.get(id)).toBeNull();
        }
      }
      const rows = await readCaseLawPageDecisionRows({
        ...scoped,
        ids: [czechId, slovakId, foreignId, closedId],
      });
      expect([...rows.keys()].toSorted()).toEqual(expected.toSorted());
    }
  }
});

test("rehydration counts ids absent from the published surface as exclusions in one read", async () => {
  const hitDispositions = createCorpusHitDispositionCounter();
  const missingId = createSafeId<"caseLawDecision">();
  const hydrated: HydratedRows = new Map();
  const options = {
    body: SEARCH_BODY,
    caseLawDb,
    courtWeights,
    generation: GENERATION,
    hydrated,
    hitDispositions,
    carryGroups: false,
    candidates: candidatesOf(czechId, foreignId, closedId, queuedId, missingId),
  };
  const result = await rehydrateCaseLawCandidates(options);
  expect(result.ranked.map((hit) => hit.id)).toEqual([czechId]);
  expect(hitDispositions.snapshot()).toEqual({
    malformed: 0,
    excluded: 4,
    drift: 0,
  });
  await rehydrateCaseLawCandidates(options);
  expect(hitDispositions.snapshot()).toEqual({
    malformed: 0,
    excluded: 4,
    drift: 0,
  });
  expect(reads).toBe(1);
});

test("the shared provider accounts for canonical eligibility with its existing batch", async () => {
  const hitDispositions = createCorpusHitDispositionCounter();
  const missingId = createSafeId<"caseLawDecision">();
  const result = await rankCorpusIndexProviderCandidates({
    generation: GENERATION,
    caseLawDb,
    hitDispositions,
    candidates: candidatesOf(czechId, closedId, queuedId, missingId),
    excludedGroups: new Set(),
  });
  expect(result.ranked.map((row) => row.id)).toEqual([czechId]);
  expect([...result.context.displayById.keys()]).toEqual([czechId]);
  expect(hitDispositions.snapshot()).toEqual({
    malformed: 0,
    excluded: 3,
    drift: 0,
  });
  expect(reads).toBe(1);
});

test("the final page read accounts for canonical exclusions before presentation", async () => {
  const hitDispositions = createCorpusHitDispositionCounter();
  const missingId = createSafeId<"caseLawDecision">();
  const rows = await readCaseLawPageDecisionRows({
    body: SEARCH_BODY,
    generation: GENERATION,
    caseLawDb,
    hitDispositions,
    ids: [czechId, foreignId, closedId, missingId],
  });
  expect([...rows.keys()]).toEqual([czechId]);
  expect(hitDispositions.snapshot()).toEqual({
    malformed: 0,
    excluded: 3,
    drift: 0,
  });
  expect(reads).toBe(1);
});

test("canonical reads return content only for eligible rows and separate id-only dispositions", async () => {
  const missingId = createSafeId<"caseLawDecision">();
  const ids = [czechId, closedId, queuedId, missingId];
  await caseLawDb(async (tx) => {
    const options = {
      admission: "indexed" as const,
      courtWeights,
      generation: GENERATION,
      ids,
      body: SEARCH_BODY,
    };
    const partitions = [
      await candidateDecisionRowsQuery(tx, options),
      await pageDecisionRowsQuery(tx, options),
      await rehydrateCorpusIndexProviderCandidatesQuery(tx, options),
    ];
    // The published view exposes neither hidden nor absent decisions.
    // Both produce explicit null rows and an id-only exclusion.
    for (const read of partitions) {
      expect(read.rows.map((row) => row.id)).toEqual([czechId]);
      expect(read.dispositions).toEqual(
        expect.arrayContaining([
          { id: closedId, type: "excluded" },
          { id: queuedId, type: "excluded" },
          { id: missingId, type: "excluded" },
        ]),
      );
      expect(read.dispositions).toHaveLength(3);
      expect(JSON.stringify(read)).not.toContain("1 Afs 2/2026");
    }
  });
});

test("the database returns no content columns for excluded canonical ids", async () => {
  await caseLawDb(async (tx) => {
    const options = {
      admission: "indexed" as const,
      courtWeights,
      body: SEARCH_BODY,
      generation: GENERATION,
      ids: [closedId, queuedId],
    };
    const statements = [
      unresolvedCandidateDecisionRowsStatement(tx, options),
      unresolvedPageDecisionRowsStatement(tx, options),
      rehydrateCorpusIndexProviderCandidatesStatement(tx, options),
    ];
    for (const statement of statements) {
      const records = await statement;
      expect(records).toEqual(
        expect.arrayContaining([
          { id: closedId, row: null },
          { id: queuedId, row: null },
        ]),
      );
      expect(records).toHaveLength(2);
      const result = await tx.execute(
        sql`EXPLAIN (ANALYZE, COSTS OFF, FORMAT JSON) ${statement.getSQL()}`,
      );
      const nodes = [explainRoot(result)];
      let identifiers = 0;
      for (let index = 0; index < nodes.length; index += 1) {
        const node = nodes.at(index) ?? panic("Missing EXPLAIN node");
        if (node["Relation Name"] === "case_law_decision_identifiers") {
          identifiers += 1;
          expect(node["Actual Loops"]).toBe(0);
        }
        const children = node["Plans"];
        if (children !== undefined) {
          if (!isUnknownArray(children) || !children.every(isRecord)) {
            panic("Malformed EXPLAIN children");
          }
          nodes.push(...children);
        }
      }
      if (statement === statements.at(0)) {
        expect(identifiers).toBe(0);
      } else {
        expect(identifiers).toBeGreaterThan(0);
      }
    }
  });
});

test("provider scan counts retained omissions once as eligible candidates grow", async () => {
  const hitDispositions = createCorpusHitDispositionCounter();
  const missingId = createSafeId<"caseLawDecision">();
  const restoreFetch = installCorpusDispositionScan([
    { id: closedId, revision: closedIntentId },
    { id: missingId, revision: createSafeId<"corpusIndexProjectionIntent">() },
    { id: czechId, revision: czechIntentId },
    { id: slovakId, revision: slovakIntentId },
  ]);
  const candidateCounts: number[] = [];
  const eligibleCounts: number[] = [];
  try {
    const page = await readCorpusIndexSearchPage({
      scanTransport: NATIVE_SCAN_TRANSPORT,
      observer: "unobserved",
      cluster: "q09",
      indexId: INDEX_ID,
      query: "text:fixture",
      limit: 40,
      order: RELEVANCE_ORDER,
      parsedCursor: null,
      hitDispositions,
      rankingMode: "off",
      snippetFields: ["text"],
      projectionRevisionField: "projection_revision",
      hitSplitFields: null,
      extractId: (hit) =>
        typeof hit["document_id"] === "string" ? hit["document_id"] : null,
      extractSnippet: () => null,
      unseenScoreUpperBound: () => 0,
      rankCandidates: async (candidates, { selectAppliedCandidates }) => {
        candidateCounts.push(candidates.length);
        const result = await rankCorpusIndexProviderCandidates({
          generation: GENERATION,
          caseLawDb,
          hitDispositions,
          candidates,
          excludedGroups: new Set(),
          selectAppliedCandidates,
        });
        eligibleCounts.push(result.ranked.length);
        return result;
      },
    });
    expect(page.scan.rounds).toBe(3);
    expect(candidateCounts).toEqual([2, 3, 4]);
    expect(eligibleCounts).toEqual([0, 1, 2]);
    expect(hitDispositions.snapshot()).toEqual({
      malformed: 0,
      excluded: 2,
      drift: 0,
    });
    expect(reads).toBe(3);
  } finally {
    restoreFetch();
  }
});

test("index search hits carry source text disposition and retain human excerpts", async () => {
  const byId = await readCaseLawPageDecisionRows({
    body: SEARCH_BODY,
    caseLawDb,
    generation: GENERATION,
    ids: [czechId, withheldId],
  });
  const page = decisionHitsPage({
    alternatesByGroupKey: { alternatesFor: () => [] },
    anchorIdById: new Map(),
    byId,
    courtWeights,
    facets: null,
    headnotePresentation: undefined,
    nextCursor: null,
    pageRanked: [czechId, withheldId].map((id) => ({
      id,
      score: 1,
      lexicalScore: 1,
      citationAuthority: 0,
    })),
    passageCountById: new Map(),
    snippetById: new Map([[withheldId, "sampleword excerpt"]]),
    // The excerpt was read from the revision the row holds, so it is current.
    snippetRevisionById: new Map(
      [...byId].flatMap(([id, row]) =>
        row.appliedRevision === null
          ? []
          : [[id, row.appliedRevision] as const],
      ),
    ),
    total: SEARCH_TOTAL_NOT_COUNTED,
    match: "all_terms",
    termsOf: () => NO_HIT_TERMS,
  });
  expect(
    page.hits.map(({ decisionId, textWithheldReason }) => ({
      decisionId,
      textWithheldReason,
    })),
  ).toEqual([
    { decisionId: czechId, textWithheldReason: null },
    { decisionId: withheldId, textWithheldReason: "source_licence" },
  ]);
  expect(page.hits.find((hit) => hit.decisionId === withheldId)?.headline).toBe(
    "sampleword excerpt",
  );
});

test("full text search reads the source permission beside human excerpts", async () => {
  const plan = caseLawSearchPlan({
    body: { country: "CZE", query: "sampleword" },
    configs: [
      {
        languages: ["cs"],
        regconfig: "simple",
        includeDefault: false,
        useUnaccent: false,
      },
    ],
    courtWeights,
    excerpt: DEFAULT_SEARCH_EXCERPT,
    limit: 10,
    parsedCursor: null,
    queryUsed: "sampleword",
    sort: DEFAULT_SEARCH_SORT,
  });
  const result = await withPublicLawReaderRole(
    drizzle({ client }),
    async (tx) => await tx.execute(plan.hits),
  );
  const rows = result.rows;
  const dispositions = new Map(
    rows.map((row) => [row["decision_id"], row["allows_derived_ai"]]),
  );
  expect(dispositions.get(czechId)).toBe(true);
  expect(dispositions.get(withheldId)).toBe(false);
  expect(
    rows.find((row) => row["decision_id"] === withheldId)?.["headline"],
  ).toContain("sampleword");
});

test.each(["off", "bm25-ratio"] as const)(
  "applied revision alone supplies query matches and candidate scores in %s scans",
  async (rankingMode) => {
    const oldRevision = createSafeId<"corpusIndexProjectionIntent">();
    const oldText = "obsolete common common common common";
    const currentText = "current common";
    expect(oldRevision).not.toBe(czechIntentId);
    expect(oldText).not.toBe(currentText);
    expect(currentText).not.toContain("obsolete");
    const restoreFetch = installCorpusRevisionScan([
      { id: czechId, revision: oldRevision, text: oldText },
      { id: czechId, revision: czechIntentId, text: currentText },
      { id: withheldId, revision: withheldIntentId, text: "common common" },
    ]);
    try {
      const search = async (query: string) =>
        await readCorpusIndexSearchPage({
          observer: "unobserved",
          cluster: "q09",
          indexId: INDEX_ID,
          query: `text:${query}`,
          limit: 40,
          order: RELEVANCE_ORDER,
          parsedCursor: null,
          rankingMode,
          scanTransport:
            rankingMode === "bm25-ratio"
              ? { type: "scored" }
              : { type: "native" },
          snippetFields: ["text"],
          projectionRevisionField: "projection_revision",
          hitSplitFields: null,
          extractId: (hit) =>
            typeof hit["document_id"] === "string" ? hit["document_id"] : null,
          extractSnippet: () => null,
          unseenScoreUpperBound: () => 0,
          rankCandidates: async (candidates, scope) =>
            await rehydrateCaseLawCandidates({
              body: { country: "CZE", query, sort: "newest" },
              caseLawDb,
              courtWeights,
              generation: GENERATION,
              candidates,
              carryGroups: scope.carryGroups,
              selectAppliedCandidates: scope.selectAppliedCandidates,
            }),
        });
      const obsolete = await search("obsolete");
      expect(obsolete.scan.passagesScanned).toBe(1);
      expect(reads).toBe(1);
      expect(obsolete.pageRanked).toEqual([]);
      const common = await search("common");
      expect(common.scan.passagesScanned).toBe(3);
      expect(reads).toBe(2);
      expect(common.pageRanked.map(({ id }) => id)).toEqual([
        withheldId,
        czechId,
      ]);
      const applied = common.pageRanked.find(({ id }) => id === czechId);
      expect(applied?.lexicalScore).toBeCloseTo(
        rankingMode === "off"
          ? corpusIndexLexicalScore(2)
          : (1 / 4) ** CORPUS_BM25_RATIO_POWER,
        10,
      );
      expect(common.passageCountById.get(czechId)).toBe(1);
      expect(common.passageClauseById.get(czechId)).toContain("passage-1");
    } finally {
      restoreFetch();
    }
  },
);

test.each([
  {
    name: "publisher summary alone",
    payload: {
      fulltext: null,
      textS3Key: null,
      normalizedS3Key: null,
      astS3Key: null,
    },
    expected: "metadata_only",
  },
  {
    name: "empty document",
    payload: {
      fulltext: "",
      textS3Key: null,
      normalizedS3Key: null,
      astS3Key: null,
    },
    expected: "metadata_only",
  },
  {
    name: "stored text",
    payload: {
      fulltext: "sampleword decision text",
      textS3Key: null,
      normalizedS3Key: null,
      astS3Key: null,
    },
    expected: "available",
  },
  {
    name: "completed object-storage document",
    payload: {
      fulltext: null,
      textS3Key: "text-key",
      normalizedS3Key: "normalized-key",
      astS3Key: "ast-key",
    },
    expected: "available",
  },
] as const)(
  "search reports text availability for $name on both providers",
  async ({ payload, expected }) => {
    const db = drizzle({ client });
    await db
      .update(caseLawDecisions)
      .set({
        ...payload,
        metadata: { legalSentence: "sampleword publisher summary" },
      })
      .where(eq(caseLawDecisions.id, czechId));
    const byId = await readCaseLawPageDecisionRows({
      body: SEARCH_BODY,
      caseLawDb,
      generation: GENERATION,
      ids: [czechId],
    });
    const page = decisionHitsPage({
      alternatesByGroupKey: { alternatesFor: () => [] },
      anchorIdById: new Map(),
      byId,
      courtWeights,
      facets: null,
      headnotePresentation: undefined,
      nextCursor: null,
      pageRanked: [
        { id: czechId, score: 1, lexicalScore: 1, citationAuthority: 0 },
      ],
      passageCountById: new Map(),
      snippetById: new Map(),
      snippetRevisionById: new Map(),
      total: SEARCH_TOTAL_NOT_COUNTED,
      match: "all_terms",
      termsOf: () => NO_HIT_TERMS,
    });
    expect(page.hits.map((hit) => hit.textAvailability)).toEqual([expected]);
    expect(page.hits.at(0)?.headnote.type).toBe("present");
    resetPublicCaseLawConfigForTesting(caseLawDb);
    try {
      const postgres = await searchPostgresDecisions(
        { country: "CZE", query: "sampleword" },
        caseLawDb,
      );
      if (!("hits" in postgres)) {
        panic("Expected a successful Postgres search");
      }
      expect(
        postgres.hits.find((hit) => hit.decisionId === czechId)
          ?.textAvailability,
      ).toBe(expected);
    } finally {
      await db
        .update(caseLawDecisions)
        .set(originalPayload)
        .where(eq(caseLawDecisions.id, czechId));
      resetPublicCaseLawConfigForTesting();
    }
  },
);

test("Postgres reports the matching spacing reading for strict and relaxed hits", async () => {
  const db = drizzle({ client });
  const decision = eq(caseLawSearchDocuments.decisionId, czechId);
  const [prior] = await db
    .select()
    .from(caseLawSearchDocuments)
    .where(decision);
  if (!prior) {
    panic("Expected an indexed decision");
  }
  resetPublicCaseLawConfigForTesting(caseLawDb);
  try {
    await db
      .update(caseLawSearchDocuments)
      .set({
        searchableText: "x, y, z, q",
        tsv: sql`to_tsvector('simple', 'x, y, z, q')`,
      })
      .where(decision);
    const search = async (query: string) => {
      const result = await searchPostgresDecisions(
        { country: "CZE", query, limit: 2 },
        caseLawDb,
      );
      if (!("hits" in result)) {
        panic("Expected a successful search");
      }
      return result.hits.find(
        ({ decisionId }) => decisionId === String(czechId),
      );
    };
    const strict = await search("x y z q");
    const relaxed = await search("chybějící  x y z q");
    expect([strict, relaxed]).toMatchObject([
      { matchedTerms: ["x", "y", "z", "q"], missingTerms: [] },
      { matchedTerms: ["x", "y", "z", "q"], missingTerms: ["chybějící"] },
    ]);
  } finally {
    resetPublicCaseLawConfigForTesting();
    await db.update(caseLawSearchDocuments).set(prior).where(decision);
  }
});

test("a named decision stands beside a query typed in spaced letters", async () => {
  resetPublicCaseLawConfigForTesting(caseLawDb);
  try {
    await withIndexedDecisions(2, async (ids) => {
      const [named, printed] = ids;
      if (named === undefined || printed === undefined) {
        panic("Expected two decisions");
      }
      const db = drizzle({ client });
      const docket = "25 Cdo 4321/2019";
      const citing = `r o z s u d e k ${docket}`;
      await db
        .update(caseLawDecisions)
        .set({ caseNumber: docket, citationKey: citationKeyOf(docket) })
        .where(eq(caseLawDecisions.id, named));
      await db
        .update(caseLawSearchDocuments)
        .set({
          searchableText: citing,
          tsv: sql`to_tsvector('simple', ${`${citing} rozsudek`})`,
        })
        .where(eq(caseLawSearchDocuments.decisionId, printed));
      const page = await searchPostgresDecisions(
        { country: "CZE", query: `${docket} r o z s u d e k`, limit: 5 },
        caseLawDb,
      );
      if (!("hits" in page)) {
        panic("Expected a successful search");
      }
      expect(page.hits.map(({ decisionId }) => decisionId)).toEqual([
        named,
        printed,
      ]);
    });
  } finally {
    resetPublicCaseLawConfigForTesting();
  }
});
