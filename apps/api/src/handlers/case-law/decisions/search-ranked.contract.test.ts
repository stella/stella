import type { PGlite } from "@electric-sql/pglite";
import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";

import {
  SEARCH_PAGE_END,
  SEARCH_TOTAL_NOT_COUNTED,
  searchPageEnd,
} from "@stll/api-contract/search";
import { chunk } from "@stll/concurrency/chunk";

import {
  caseLawDecisions,
  caseLawProvisionCitations,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import { envBase } from "@/api/env-base";
import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import {
  searchCorpusIndexDecisions,
  servedProvisionIndexFilter,
} from "@/api/handlers/case-law/decisions/search";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  PROVISION_KEYS_CAPPED,
  PROVISION_KEYS_MAX_COUNT,
  PROVISION_LINK_READ_MAX_ROWS,
  provisionKey,
} from "@/api/lib/case-law/provision-keys";
import { resetPublicCaseLawConfigForTesting } from "@/api/lib/case-law/public-case-law-config";
import {
  CORPUS_INDEX_ENGINE_INGEST_MAX_BYTES,
  getCorpusIndexClient,
} from "@/api/lib/legal-search/corpus-index-client";
import { PROVISION_KEYS_FIELD } from "@/api/lib/legal-search/corpus-index-config";
import {
  corpusIndexGroupConfig,
  type CorpusIndexGroupContract,
  corpusIndexGroupContractForJurisdiction,
  corpusIndexReadTarget,
} from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexConfigFromManifest,
  corpusIndexDecisionTerms,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { CORPUS_INDEX_PAGE_WINDOW_CAP } from "@/api/lib/legal-search/corpus-index-pagination";
import { buildCaseLawProjectionDocuments } from "@/api/lib/legal-search/corpus-index-projection-builder";
import { readCaseLawProvisionKeys } from "@/api/lib/legal-search/corpus-index-projection-provision-keys";
import { readCaseLawRankingSignals } from "@/api/lib/legal-search/corpus-index-projection-ranking-signals";
import type { DecisionRankingArm } from "@/api/lib/legal-search/corpus-ranked-decision-query";
import { corpusIndexId } from "@/api/lib/legal-search/index-naming";
import { LIMITS } from "@/api/lib/limits";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

/**
 * The decision-level search end to end: a v11 index in the engine, its
 * applied copies in Postgres, and the search handler between them.
 *
 * The case it exists for: a long question whose words no single passage
 * holds together. Required in one passage, as the passage generations require
 * them, nothing matches; ranked over the whole decision, the decision that
 * holds ten of the eleven words, spread over its passages, comes first, and
 * says which word it lacks.
 *
 * Opt-in: set STELLA_RUN_CORPUS_ENGINE_TESTS=true with the engine the q09
 * manifest pins serving the endpoints the test environment configures. The
 * suite creates and deletes its own index; Postgres is PGlite.
 */
const runEngineTests = process.env["STELLA_RUN_CORPUS_ENGINE_TESTS"] === "true";

const MANIFEST = CORPUS_INDEX_MANIFESTS.case_law_v11;
const GENERATION = MANIFEST.generation;
const INDEX_ID = `case_law_v11_ranked_${createSafeId<"corpusIndexProjectionIntent">().replaceAll("-", "")}`;
const ENGINE_TIMEOUT_MS = 120_000;
const FINGERPRINT = "a".repeat(64);
const engine = getCorpusIndexClient("q09");
const sourceId = createSafeId<"caseLawSource">();

/** The question as a lawyer typed it. */
const QUESTION =
  "odklonil obchody jiné společnosti člen statutárního orgánu loajalita škoda ušlý zisk";

/** Filler that keeps each sentence in a passage of its own. */
const FILLER = "Soud se dále zabýval procesními otázkami řízení. ".repeat(40);

type Fixture = {
  id: SafeId<"caseLawDecision">;
  caseNumber: string;
  revision: SafeId<"corpusIndexProjectionIntent">;
  text: string;
  jurisdiction: "CZE" | "EU";
  language: "cs" | "en";
  court: string;
};

const CZECH_ORIGIN = {
  jurisdiction: "CZE",
  language: "cs",
  court: "Nejvyšší soud",
} as const satisfies Pick<Fixture, "jurisdiction" | "language" | "court">;

const fixture = (
  caseNumber: string,
  sentences: readonly string[],
  origin: Pick<Fixture, "jurisdiction" | "language" | "court"> = CZECH_ORIGIN,
): Fixture => ({
  id: createSafeId<"caseLawDecision">(),
  caseNumber,
  revision: createSafeId<"corpusIndexProjectionIntent">(),
  text: sentences.map((sentence) => `${sentence} ${FILLER}`).join("\n\n"),
  ...origin,
});

const FIXTURES = {
  /** Ten of the eleven words, never more than three in one passage. */
  tenOfEleven: fixture("27 Cdo 1/2026", [
    "Člen statutárního orgánu porušil povinnost.",
    "Uzavíral obchody pro jiné společnosti.",
    "Loajalita byla porušena a vznikla škoda.",
    "Společnosti ušlý zisk nebyl nahrazen.",
  ]),
  /** Three of the words. */
  threeWords: fixture("27 Cdo 2/2026", [
    "Škoda a ušlý zisk se posuzují samostatně.",
  ]),
  /** None of the words. */
  unrelated: fixture("27 Cdo 3/2026", ["Nájemní vztah skončil výpovědí."]),
  /**
   * A decision whose decision field the projection cut to its opening
   * passage: "zástava" stands in the kept prefix, "hypotéka" only in the cut
   * tail, which its passages still hold.
   */
  cut: fixture("27 Cdo 4/2026", [
    "Zástava nemovitosti byla zřízena.",
    "Hypotéka byla splacena včas.",
  ]),
  /**
   * An English judgment of the European index: the inflected word a reader
   * types ("abandoning") is held only as its stem, and only in the body.
   */
  abandoned: fixture(
    "C-1/26",
    ["The applicant abandoned the action before the hearing."],
    { jurisdiction: "EU", language: "en", court: "Court of Justice" },
  ),
} as const satisfies Record<string, Fixture>;

let client: PGlite;
let caseLawDb: CaseLawPublicReadDb;

const search = async (
  strict: boolean,
  {
    country = "CZE",
    query = QUESTION,
    language,
    arm,
  }: {
    country?: "CZE" | "EU";
    query?: string;
    language?: string;
    /** The unstrict arm; unset ranks with the default. */
    arm?: DecisionRankingArm;
  } = {},
) => {
  const groups = new Set(
    (["CZE", "EU"] as const).map(
      (jurisdiction) =>
        corpusIndexGroupContractForJurisdiction(MANIFEST, jurisdiction)
          .indexGroup,
    ),
  );
  const resolution = corpusIndexReadTarget({
    manifest: MANIFEST,
    jurisdiction: country,
    attestedGroups: groups,
    enrolledGroups: groups,
  });
  if (resolution.type !== "ready") {
    return panic("Expected the corpus groups to be ready");
  }
  const result = await searchCorpusIndexDecisions({
    body: {
      country,
      ...(language === undefined ? {} : { language }),
      query,
      strict,
      limit: 10,
      // The suite checks the word counts a short page reads.
      termDecisionCounts: true,
    },
    caseLawDb,
    observer: "unobserved",
    dependencies: {
      configuredVariant: "off",
      ...(arm === undefined ? {} : { rankingArm: arm }),
      loadCourtWeights: async () => courtWeightMapFromSeed(),
      readSourceRegistry: async () =>
        Result.ok({ excludedSourceIds: [], nameById: new Map() }),
      readServingTarget: async () =>
        Result.ok({
          ...resolution.target,
          route: { ...resolution.target.route, indexId: INDEX_ID },
          manifest: MANIFEST,
          serving: {
            family: "case_law",
            generation: GENERATION,
            cluster: MANIFEST.cluster,
          },
        }),
    },
  });
  if (!("hits" in result)) {
    return panic("Expected a successful indexed search page");
  }
  return result;
};

const pageEnd = (result: Awaited<ReturnType<typeof search>>) =>
  searchPageEnd({
    nextCursor: result.nextCursor,
    reach: result.pageReach,
    paginationOutcome: result.paginationOutcome,
  });

describe.skipIf(!runEngineTests)(
  "the decision-level search against the engine",
  () => {
    // timeout: builds the PGlite schema, then creates and fills the index.
    beforeAll(async () => {
      client = await createTestPglite();
      const db = drizzle({ client });
      const readDb = async <T>(
        fn: (tx: CaseLawPublicReadTransaction) => Promise<T>,
      ) =>
        await withPublicLawReaderRole(db, async (roleTx) => {
          const adaptedTx = {
            select: roleTx.select.bind(roleTx),
            query: roleTx.query,
            execute: async (
              statement: Parameters<typeof roleTx.execute>[0],
            ) => {
              const executed = await roleTx.execute(statement);
              return Object.assign(executed.rows, { rows: executed.rows });
            },
          };
          return await fn(asTestRaw<CaseLawPublicReadTransaction>(adaptedTx));
        });
      caseLawDb = asTestRaw<CaseLawPublicReadDb>(readDb);
      await client.exec(
        "CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)",
      );

      const fixtures = Object.values(FIXTURES);
      await db
        .insert(caseLawSources)
        .values([
          caseLawSourceRow({ adapterKey: "open", id: sourceId, name: "open" }),
        ]);
      await db.insert(caseLawDecisions).values(
        fixtures.map((entry) => ({
          id: entry.id,
          sourceId,
          caseNumber: entry.caseNumber,
          court: entry.court,
          country: entry.jurisdiction,
          language: entry.language,
          contentHash: "ranked",
        })),
      );
      await db.insert(corpusIndexGenerations).values({
        family: "case_law",
        generation: GENERATION,
        cluster: MANIFEST.cluster,
        manifestDigest: corpusIndexManifestDigest(MANIFEST),
        status: "building",
      });
      const signals = await db.transaction(
        async (tx) =>
          await readCaseLawRankingSignals(
            testTransaction(tx),
            fixtures.map(({ id }) => id),
          ),
      );
      const documents = fixtures.flatMap((entry) => {
        const built = buildCaseLawProjectionDocuments({
          manifest: MANIFEST,
          input: {
            family: "case_law",
            documentId: entry.id,
            sourceId,
            jurisdiction: entry.jurisdiction,
            language: entry.language,
            documentType: null,
            contentHash: "ranked",
            redistributionEligible: true,
            redacted: false,
            listingOnly: false,
            retired: false,
            courtSentences: [],
            provisionKeys: [],
            rankingSignals:
              signals.get(entry.id) ?? panic("No signals for a fixture"),
            vacatedFrom: null,
            caseNumber: entry.caseNumber,
            identifiersOmitted: 0,
            identifiers: [],
            court: entry.court,
            courtId: null,
            decisionDate: null,
            ecli: null,
            metadata: null,
          },
          payload: { text: entry.text, ast: null },
          revision: entry.revision,
          projectionEpoch: 1n,
        });
        if (entry.id !== FIXTURES.cut.id) {
          return built;
        }
        // What the projection writes when a decision's terms do not fit the
        // opening passage: a prefix of them, marked partial. Here the prefix
        // is the opening passage's own stems.
        const decisionTerms =
          corpusIndexDecisionTerms(MANIFEST) ??
          panic("v11 maps decision terms");
        return built.map((document) =>
          document.is_opening
            ? {
                ...document,
                [decisionTerms.field]: String(document.text_stem),
                [decisionTerms.partialField]: true,
              }
            : document,
        );
      });
      expect(
        documents.filter(({ document_id }) => document_id === FIXTURES.cut.id)
          .length,
      ).toBeGreaterThan(1);
      // The case the search exists for: the words are spread over passages.
      expect(
        documents.filter(
          ({ document_id }) => document_id === FIXTURES.tenOfEleven.id,
        ).length,
      ).toBeGreaterThan(1);
      const appliedAt = new Date("2026-11-01T00:00:00.000Z");
      await db.insert(corpusIndexProjectionIntents).values(
        fixtures.map((entry) => ({
          id: entry.revision,
          family: "case_law" as const,
          generation: GENERATION,
          entityId: entry.id,
          epoch: 1n,
          fingerprint: FINGERPRINT,
          indexId: corpusIndexId(GENERATION, entry.jurisdiction),
          appendStartedAt: appliedAt,
          appendCommittedAt: appliedAt,
          expectedDocumentCount: documents.filter(
            ({ document_id }) => document_id === entry.id,
          ).length,
          appliedAt,
          status: "applied" as const,
        })),
      );
      await db.insert(corpusIndexProjectionStates).values(
        fixtures.map((entry) => ({
          family: "case_law" as const,
          generation: GENERATION,
          entityId: entry.id,
          desiredAction: "upsert" as const,
          desiredEpoch: 1n,
          desiredFingerprint: FINGERPRINT,
          desiredIndexId: corpusIndexId(GENERATION, entry.jurisdiction),
          appliedAction: "upsert" as const,
          appliedEpoch: 1n,
          appliedRevision: entry.revision,
          appliedFingerprint: FINGERPRINT,
          appliedIndexId: corpusIndexId(GENERATION, entry.jurisdiction),
          appliedAt,
        })),
      );
      resetPublicCaseLawConfigForTesting(caseLawDb);

      const created = await engine.createIndex(
        corpusIndexConfigFromManifest(MANIFEST, INDEX_ID),
        "unobserved",
      );
      if (created.isErr()) {
        throw created.error;
      }
      const mutationBase =
        envBase.CORPUS_INDEX_Q09_ENDPOINT ??
        envBase.CORPUS_INDEX_Q09_SEARCH_ENDPOINT;
      const response = await fetch(
        `${String(mutationBase)}/api/v1/${INDEX_ID}/ingest?commit=force`,
        {
          method: "POST",
          headers: { "content-type": "application/x-ndjson" },
          body: `${documents.map((document) => JSON.stringify(document)).join("\n")}\n`,
          signal: AbortSignal.timeout(ENGINE_TIMEOUT_MS),
        },
      );
      if (!response.ok) {
        throw new Error(`ingest ${String(response.status)}`);
      }
    }, ENGINE_TIMEOUT_MS);

    // timeout: deletes the index the engine holds.
    afterAll(async () => {
      const deleted = await engine.deleteIndex(INDEX_ID, "unobserved");
      await client.close();
      if (deleted.isErr()) {
        throw deleted.error;
      }
    }, ENGINE_TIMEOUT_MS);

    // timeout: one search is real engine round trips plus PGlite reads.
    test(
      "under the any arm, the decision holding ten of eleven words comes first and names the one it lacks",
      async () => {
        const result = await search(false, { arm: "any" });
        const first = result.hits.at(0);
        expect(first?.decisionId).toBe(FIXTURES.tenOfEleven.id);
        expect(first?.missingTerms).toEqual(["odklonil"]);
        expect(result.queryUsed).toBe(QUESTION);
        expect(first?.matchedTerms).toHaveLength(10);
        expect(first?.match).toBe("some_terms");
        // Fewer words, ranked lower; no word, not ranked at all.
        expect(result.hits.map(({ decisionId }) => decisionId)).toEqual([
          FIXTURES.tenOfEleven.id,
          FIXTURES.threeWords.id,
        ]);
        expect(result.hits.at(1)?.matchedTerms).toEqual([
          "škoda",
          "ušlý",
          "zisk",
        ]);
        // One ranked query: no second pass, and nothing it could leave unread.
        expect(result.paginationOutcome).toEqual({ type: "complete" });
        expect(pageEnd(result)).toBe(SEARCH_PAGE_END.COMPLETE);
        // No decision holds every word: the counts say which word is rare.
        expect(result.termDecisionCounts?.allTerms).toBe(0);
        expect(
          result.termDecisionCounts?.terms.find(
            ({ term }) => term === "odklonil",
          )?.count,
        ).toBe(0);
        expect(
          result.termDecisionCounts?.terms.find(({ term }) => term === "zisk")
            ?.count,
        ).toBe(2);
      },
      ENGINE_TIMEOUT_MS,
    );

    // timeout: one search is real engine round trips plus PGlite reads.
    test(
      "by default a decision must hold at least half the words",
      async () => {
        const result = await search(false);
        // Ten of eleven qualifies; three of eleven does not.
        expect(result.hits.map(({ decisionId }) => decisionId)).toEqual([
          FIXTURES.tenOfEleven.id,
        ]);
        expect(result.hits.at(0)?.missingTerms).toEqual(["odklonil"]);
      },
      ENGINE_TIMEOUT_MS,
    );

    // timeout: one search is real engine round trips plus PGlite reads.
    test(
      "strict asks for every word anywhere in the decision",
      async () => {
        const result = await search(true);
        expect(result.hits).toEqual([]);
        expect(pageEnd(result)).toBe(SEARCH_PAGE_END.COMPLETE);
        expect(result.warnings.map(({ code }) => code)).toContain("no_hits");
      },
      ENGINE_TIMEOUT_MS,
    );

    // A word the body holds only inflected, asked with and without a language
    // filter. The decision field holds each document's stems in its own
    // language, so a European read with no language asks for the stems of
    // every language its documents were written in.
    // timeout: each case is two real engine searches plus PGlite reads.
    test.each([
      ["a Czech search", "CZE", undefined, "loajality", "tenOfEleven"],
      ["a European search", "EU", undefined, "abandoning", "abandoned"],
      ["a European English search", "EU", "en", "abandoning", "abandoned"],
    ] as const)(
      "%s (%s, language %s) finds the body-only inflection %s",
      async (_name, country, language, query, expected) => {
        for (const strict of [false, true]) {
          const result = await search(strict, {
            country,
            query,
            ...(language === undefined ? {} : { language }),
          });
          const hit = result.hits.find(
            ({ decisionId }) => decisionId === FIXTURES[expected].id,
          );
          expect(hit?.matchedTerms).toEqual([query]);
          expect(hit?.missingTerms).toEqual([]);
          expect(hit?.match).toBe("all_terms");
        }
      },
      ENGINE_TIMEOUT_MS,
    );

    // timeout: one search is real engine round trips plus PGlite reads.
    test(
      "a cut decision is never reported missing a word its cut tail holds",
      async () => {
        const result = await search(false, {
          query: "zástava hypotéka leasing",
          arm: "any",
        });
        const hit = result.hits.find(
          ({ decisionId }) => decisionId === FIXTURES.cut.id,
        );
        // Found by the word its kept prefix holds; the tail's word is read
        // off its passages; a word no passage holds stays missing.
        expect(hit?.matchedTerms).toEqual(["zástava", "hypotéka"]);
        expect(hit?.missingTerms).toEqual(["leasing"]);
        expect(hit?.match).toBe("some_terms");
      },
      ENGINE_TIMEOUT_MS,
    );

    // timeout: one search is real engine round trips plus PGlite reads.
    test(
      "by default a cut decision ranks only by the words its kept prefix holds",
      async () => {
        const result = await search(false, {
          query: "zástava hypotéka leasing",
        });
        // Its prefix holds one of three words, under the half the default
        // asks of the decision field; the tail's word does not count there.
        expect(
          result.hits.some(({ decisionId }) => decisionId === FIXTURES.cut.id),
        ).toBe(false);
      },
      ENGINE_TIMEOUT_MS,
    );
  },
);

/** The most candidates one scan window checks against a provision's links. */
const PROVISION_CANDIDATE_WINDOW =
  LIMITS.corpusIndexSearchCandidateLimit * LIMITS.corpusIndexSearchMaxRounds;
/**
 * The most candidates one page checks: a window whose every candidate the
 * links refuse reads on into the next one, up to the page's window cap.
 */
const PROVISION_PAGE_REACH =
  CORPUS_INDEX_PAGE_WINDOW_CAP * PROVISION_CANDIDATE_WINDOW;
/** Rows per fixture insert: a few dozen binds each, well within the limit. */
const FIXTURE_INSERT_ROWS = 500;
const PROVISION_INDEX_ID = `case_law_v11_provision_${createSafeId<"corpusIndexProjectionIntent">().replaceAll("-", "")}`;
const PROVISION_TOPIC = "odpovědnost lékaře újma zdraví";
const CITED_WORK = "89/2012 Sb.";
const CITED = { work: CITED_WORK, anchor: "par_2910" } as const;
const CITED_SUBSECTION = {
  work: CITED_WORK,
  anchor: "par_2910-odst_1",
  subsection: "1",
} as const;

/** One stored link of a fixture, in text order. */
type CitedLink = {
  workIdentifier: string;
  workNumber: number;
  workYear: number;
  anchor: string;
  section: number;
  subsection: string | null;
};

/** A section of an act whose keys sort before § 2910's. */
const earlierAct = (section: number, subsection: string | null): CitedLink => ({
  workIdentifier: "1/2000 Sb.",
  workNumber: 1,
  workYear: 2000,
  anchor:
    subsection === null
      ? `par_${String(section)}`
      : `par_${String(section)}-odst_${subsection}`,
  section,
  subsection,
});

const cited2910 = (subsection: string | null): CitedLink => ({
  workIdentifier: CITED_WORK,
  workNumber: 89,
  workYear: 2012,
  anchor: subsection === null ? CITED.anchor : CITED_SUBSECTION.anchor,
  section: 2910,
  subsection,
});

/**
 * The links each fixture stores, which the projection's own loader
 * (`readCaseLawProvisionKeys`) writes its keys from:
 *
 * - `none`, and § 2910 alone (`section`);
 * - `capped`: 130 sections of an earlier act, each at a subsection, and
 *   § 2910 odst. 1. The key cap cuts the subsection's key and keeps the
 *   section's;
 * - `rowCapped`: § 2910 after the read's row bound, so no key of it is
 *   written;
 * - `sectionCapped`: § 2910 after as many earlier sections as the key cap
 *   keeps, so its section key is the one cut;
 * - `cappedUncited`: as many earlier sections, and no § 2910, so only the
 *   capped marker brings it to the links, which reject it.
 *
 * Every capped set writes the capped marker in place of the keys it lost.
 */
const CITATIONS = {
  none: [],
  section: [cited2910(null)],
  capped: [
    ...Array.from({ length: 130 }, (_, n) => earlierAct(n + 1, "1")),
    cited2910("1"),
  ],
  rowCapped: [
    ...Array.from({ length: PROVISION_LINK_READ_MAX_ROWS }, () =>
      earlierAct(1, null),
    ),
    cited2910(null),
  ],
  sectionCapped: [
    ...Array.from({ length: PROVISION_KEYS_MAX_COUNT }, (_, n) =>
      earlierAct(n + 1, null),
    ),
    cited2910(null),
  ],
  cappedUncited: Array.from({ length: PROVISION_KEYS_MAX_COUNT + 1 }, (_, n) =>
    earlierAct(n + 1, null),
  ),
} as const satisfies Record<string, readonly CitedLink[]>;

type ProvisionFixture = Fixture & { cites: keyof typeof CITATIONS };

const provisionFixture = (
  caseNumber: string,
  text: string,
  cites: keyof typeof CITATIONS,
): ProvisionFixture => ({
  id: createSafeId<"caseLawDecision">(),
  caseNumber,
  revision: createSafeId<"corpusIndexProjectionIntent">(),
  text,
  cites,
  ...CZECH_ORIGIN,
});

/**
 * More decisions than one page checks that hold every topic word, densely,
 * and cite nothing; one that holds each word once in a long decision and
 * cites § 2910, so it ranks past all of them; one whose key set was capped,
 * citing § 2910 odst. 1, ranked as low; two ranked as low whose bounds cut
 * § 2910 whole; one ranked as low whose capped set cites no § 2910; one that
 * cites § 2910 and holds no topic word.
 */
const PROVISION_FIXTURES = {
  outranking: Array.from({ length: PROVISION_PAGE_REACH + 20 }, (_, n) =>
    provisionFixture(
      `25 Cdo ${String(n + 1)}/2026`,
      "Odpovědnost lékaře, újma, zdraví. Odpovědnost lékaře za újma zdraví.",
      "none",
    ),
  ),
  citing: provisionFixture(
    "25 Cdo 9001/2026",
    `${FILLER}Odpovědnost lékaře podle § 2910 a újma na zdraví. ${FILLER}`,
    "section",
  ),
  capped: provisionFixture(
    "25 Cdo 9003/2026",
    `${FILLER}Odpovědnost lékaře podle § 2910 odst. 1 a újma na zdraví. ${FILLER}`,
    "capped",
  ),
  rowCapped: provisionFixture(
    "25 Cdo 9004/2026",
    `${FILLER}Odpovědnost lékaře podle § 2910 a újma na zdraví. ${FILLER}`,
    "rowCapped",
  ),
  sectionCapped: provisionFixture(
    "25 Cdo 9005/2026",
    `${FILLER}Odpovědnost lékaře podle § 2910 a újma na zdraví. ${FILLER}`,
    "sectionCapped",
  ),
  cappedUncited: provisionFixture(
    "25 Cdo 9006/2026",
    `${FILLER}Odpovědnost lékaře podle § 1 a újma na zdraví. ${FILLER}`,
    "cappedUncited",
  ),
  citingOffTopic: provisionFixture(
    "25 Cdo 9002/2026",
    `Nájemní vztah skončil podle § 2910. ${FILLER}`,
    "section",
  ),
} as const;

/**
 * The stored links of a fixture, in text order: the row probe reads them, and
 * the projection's loader writes the keys from them.
 */
const provisionLinkRows = ({
  id,
  cites,
}: ProvisionFixture): (typeof caseLawProvisionCitations.$inferInsert)[] =>
  CITATIONS[cites].map((link, index) => ({
    anchor: link.anchor,
    confidence: 0.9,
    decisionDate: "2026-01-01",
    decisionId: id,
    jurisdiction: "CZE",
    section: link.section,
    subsection: link.subsection,
    sentenceText: `podle § ${String(link.section)}`,
    spanEnd: index * 10 + 8,
    spanStart: index * 10,
    unit: "section",
    workCollection: "Sb.",
    workIdentifier: link.workIdentifier,
    workNumber: link.workNumber,
    workYear: link.workYear,
  }));

describe.skipIf(!runEngineTests)(
  "a widely cited provision against the engine",
  () => {
    let provisionClient: PGlite;
    let provisionDb: CaseLawPublicReadDb;
    let provisionKeysByDecision: ReadonlyMap<string, readonly string[]> =
      new Map();
    const keysOf = ({ id }: ProvisionFixture) =>
      provisionKeysByDecision.get(id) ?? panic("No keys read for a fixture");
    const czeContract = corpusIndexGroupContractForJurisdiction(
      MANIFEST,
      "CZE",
    );
    const resolution = corpusIndexReadTarget({
      manifest: MANIFEST,
      jurisdiction: "CZE",
      attestedGroups: new Set([czeContract.indexGroup]),
      enrolledGroups: new Set([czeContract.indexGroup]),
    });
    if (resolution.type !== "ready") {
      throw new TypeError("Expected the Czech group to be ready");
    }
    const target = Result.ok({
      ...resolution.target,
      route: { ...resolution.target.route, indexId: PROVISION_INDEX_ID },
      manifest: MANIFEST,
      serving: {
        family: "case_law" as const,
        generation: GENERATION,
        cluster: MANIFEST.cluster,
      },
    });
    // The same index read under a contract that maps no key field, as a
    // generation without the field serves it: the links check the window.
    const { manifest, indexGroup, indexId, indexConfig } = czeContract;
    const withoutKeys = Result.ok({
      ...target.value,
      contract: {
        type: "base",
        manifest,
        indexGroup,
        indexId,
        indexConfig,
      } satisfies CorpusIndexGroupContract,
    });
    const indexFilterOf = (provision: typeof CITED | typeof CITED_SUBSECTION) =>
      servedProvisionIndexFilter(target, { jurisdiction: "CZE", provision });

    const searchCiting = async (
      served: typeof target | typeof withoutKeys,
      provision: typeof CITED | typeof CITED_SUBSECTION = CITED,
    ) => {
      const result = await searchCorpusIndexDecisions({
        // A search cited too widely for a set: no citing set is attached.
        body: {
          country: "CZE",
          query: PROVISION_TOPIC,
          strict: true,
          limit: 10,
          facets: ["source"],
          provision,
        },
        caseLawDb: provisionDb,
        observer: "unobserved",
        dependencies: {
          configuredVariant: "off",
          loadCourtWeights: async () => courtWeightMapFromSeed(),
          readSourceRegistry: async () =>
            Result.ok({ excludedSourceIds: [], nameById: new Map() }),
          readServingTarget: async () => served,
        },
      });
      if (!("hits" in result)) {
        return panic("Expected a successful indexed search page");
      }
      return result;
    };

    /**
     * Where each decision first appears in the engine's order for a query a
     * scan sent, read in the scan's own rounds down to `depth`.
     */
    const engineRanksOf = async (
      scanInput: Parameters<typeof engine.scoredSearch>[0],
      depth: number,
    ): Promise<ReadonlyMap<string, number>> => {
      const ranks = new Map<string, number>();
      const size = LIMITS.corpusIndexSearchCandidateLimit;
      for (let from = 0; from < depth; from += size) {
        const round = await engine.scoredSearch({
          ...scanInput,
          signal: undefined,
          from,
          size,
        });
        if (round.isErr()) {
          throw round.error;
        }
        for (const [index, { fields }] of round.value.hits.entries()) {
          const id = fields["document_id"];
          if (typeof id === "string" && !ranks.has(id)) {
            ranks.set(id, from + index);
          }
        }
        if (round.value.hits.length < size) {
          break;
        }
      }
      return ranks;
    };

    // timeout: builds the PGlite schema, then creates and fills the index.
    beforeAll(async () => {
      provisionClient = await createTestPglite();
      const db = drizzle({ client: provisionClient });
      provisionDb = asTestRaw<CaseLawPublicReadDb>(
        async <T>(fn: (tx: CaseLawPublicReadTransaction) => Promise<T>) =>
          await withPublicLawReaderRole(db, async (roleTx) => {
            const adaptedTx = {
              select: roleTx.select.bind(roleTx),
              query: roleTx.query,
              execute: async (
                statement: Parameters<typeof roleTx.execute>[0],
              ) => {
                const executed = await roleTx.execute(statement);
                return Object.assign(executed.rows, { rows: executed.rows });
              },
            };
            return await fn(asTestRaw<CaseLawPublicReadTransaction>(adaptedTx));
          }),
      );
      await provisionClient.exec(
        "CREATE TEXT SEARCH CONFIGURATION public.stella_unaccent (COPY = pg_catalog.simple)",
      );
      const fixtures = [
        ...PROVISION_FIXTURES.outranking,
        PROVISION_FIXTURES.citing,
        PROVISION_FIXTURES.capped,
        PROVISION_FIXTURES.rowCapped,
        PROVISION_FIXTURES.sectionCapped,
        PROVISION_FIXTURES.cappedUncited,
        PROVISION_FIXTURES.citingOffTopic,
      ];
      await db
        .insert(caseLawSources)
        .values([
          caseLawSourceRow({ adapterKey: "open", id: sourceId, name: "open" }),
        ]);
      // Statements of a bounded number of rows keep each within the bind limit.
      const fixtureChunks = chunk(fixtures, FIXTURE_INSERT_ROWS);
      for (const entries of fixtureChunks) {
        await db.insert(caseLawDecisions).values(
          entries.map((entry) => ({
            id: entry.id,
            sourceId,
            caseNumber: entry.caseNumber,
            court: entry.court,
            country: entry.jurisdiction,
            language: entry.language,
            contentHash: "provision",
          })),
        );
      }
      // One statement per fixture keeps each insert within the bind limit.
      for (const entry of fixtures) {
        const rows = provisionLinkRows(entry);
        if (rows.length > 0) {
          await db.insert(caseLawProvisionCitations).values(rows);
        }
      }
      provisionKeysByDecision = await db.transaction(
        async (tx) =>
          await readCaseLawProvisionKeys(
            testTransaction(tx),
            fixtures.map(({ id, jurisdiction }) => ({ id, jurisdiction })),
          ),
      );
      await db.insert(corpusIndexGenerations).values({
        family: "case_law",
        generation: GENERATION,
        cluster: MANIFEST.cluster,
        manifestDigest: corpusIndexManifestDigest(MANIFEST),
        status: "building",
      });
      const signals = await db.transaction(
        async (tx) =>
          await readCaseLawRankingSignals(
            testTransaction(tx),
            fixtures.map(({ id }) => id),
          ),
      );
      const documents = fixtures.flatMap((entry) =>
        buildCaseLawProjectionDocuments({
          manifest: MANIFEST,
          input: {
            family: "case_law",
            documentId: entry.id,
            sourceId,
            jurisdiction: entry.jurisdiction,
            language: entry.language,
            documentType: null,
            contentHash: "provision",
            redistributionEligible: true,
            redacted: false,
            listingOnly: false,
            retired: false,
            // The keys the projection's loader wrote from the stored links,
            // capped where they are.
            provisionKeys: keysOf(entry),
            courtSentences: [],
            rankingSignals:
              signals.get(entry.id) ?? panic("No signals for a fixture"),
            vacatedFrom: null,
            caseNumber: entry.caseNumber,
            identifiersOmitted: 0,
            identifiers: [],
            court: entry.court,
            courtId: null,
            decisionDate: null,
            ecli: null,
            metadata: null,
          },
          payload: { text: entry.text, ast: null },
          revision: entry.revision,
          projectionEpoch: 1n,
        }),
      );
      const appliedAt = new Date("2026-11-01T00:00:00.000Z");
      const documentCounts = Map.groupBy(
        documents,
        ({ document_id }) => document_id,
      );
      for (const entries of fixtureChunks) {
        await db.insert(corpusIndexProjectionIntents).values(
          entries.map((entry) => ({
            id: entry.revision,
            family: "case_law" as const,
            generation: GENERATION,
            entityId: entry.id,
            epoch: 1n,
            fingerprint: FINGERPRINT,
            indexId: corpusIndexId(GENERATION, entry.jurisdiction),
            appendStartedAt: appliedAt,
            appendCommittedAt: appliedAt,
            expectedDocumentCount: documentCounts.get(entry.id)?.length ?? 0,
            appliedAt,
            status: "applied" as const,
          })),
        );
        await db.insert(corpusIndexProjectionStates).values(
          entries.map((entry) => ({
            family: "case_law" as const,
            generation: GENERATION,
            entityId: entry.id,
            desiredAction: "upsert" as const,
            desiredEpoch: 1n,
            desiredFingerprint: FINGERPRINT,
            desiredIndexId: corpusIndexId(GENERATION, entry.jurisdiction),
            appliedAction: "upsert" as const,
            appliedEpoch: 1n,
            appliedRevision: entry.revision,
            appliedFingerprint: FINGERPRINT,
            appliedIndexId: corpusIndexId(GENERATION, entry.jurisdiction),
            appliedAt,
          })),
        );
      }
      resetPublicCaseLawConfigForTesting(provisionDb);

      const created = await engine.createIndex(
        corpusIndexGroupConfig({ ...czeContract, indexId: PROVISION_INDEX_ID }),
        "unobserved",
      );
      if (created.isErr()) {
        throw created.error;
      }
      const mutationBase =
        envBase.CORPUS_INDEX_Q09_ENDPOINT ??
        envBase.CORPUS_INDEX_Q09_SEARCH_ENDPOINT;
      // One request, so one split: every identical passage scores alike.
      const ndjson = `${documents.map((document) => JSON.stringify(document)).join("\n")}\n`;
      expect(Buffer.byteLength(ndjson, "utf-8")).toBeLessThanOrEqual(
        CORPUS_INDEX_ENGINE_INGEST_MAX_BYTES,
      );
      const response = await fetch(
        `${String(mutationBase)}/api/v1/${PROVISION_INDEX_ID}/ingest?commit=force`,
        {
          method: "POST",
          headers: { "content-type": "application/x-ndjson" },
          body: ndjson,
          signal: AbortSignal.timeout(ENGINE_TIMEOUT_MS),
        },
      );
      if (!response.ok) {
        throw new Error(`ingest ${String(response.status)}`);
      }
    }, ENGINE_TIMEOUT_MS);

    // timeout: deletes the index the engine holds.
    afterAll(async () => {
      const deleted = await engine.deleteIndex(
        PROVISION_INDEX_ID,
        "unobserved",
      );
      await provisionClient.close();
      if (deleted.isErr()) {
        throw deleted.error;
      }
    }, ENGINE_TIMEOUT_MS);

    test("the served Czech group filters § 2910 by its key, which decides membership, and odst. 1 by the same key, which narrows", () => {
      expect(indexFilterOf(CITED)).toEqual({
        field: PROVISION_KEYS_FIELD,
        key: provisionKey(CITED_WORK, CITED.anchor),
        type: "section",
      });
      expect(indexFilterOf(CITED_SUBSECTION)).toEqual({
        field: PROVISION_KEYS_FIELD,
        key: provisionKey(CITED_WORK, CITED.anchor),
        type: "narrowing",
      });
      // A group that maps no field filters by no key.
      expect(
        servedProvisionIndexFilter(withoutKeys, {
          jurisdiction: "CZE",
          provision: CITED,
        }),
      ).toBeNull();
    });

    // timeout: one search is real engine round trips plus PGlite reads.
    test(
      "a citing decision holding every word but ranked past the scan's window is found, and counted",
      async () => {
        // The links checked only within what one page reads never reach it.
        const scan = spyOn(engine, "scoredSearch");
        let scanInputs: Parameters<typeof engine.scoredSearch>[0][] = [];
        let windowed: Awaited<ReturnType<typeof searchCiting>>;
        try {
          windowed = await searchCiting(withoutKeys);
          scanInputs = scan.mock.calls.map(([input]) => input);
        } finally {
          scan.mockRestore();
        }
        // Precondition, in the order the scan read: the query it sent from
        // the top, read again past the page's reach, ranks every citer that
        // holds the words after that reach.
        const firstRounds = scanInputs.filter(
          (input) => input.indexId === PROVISION_INDEX_ID && input.from === 0,
        );
        expect(
          new Set(firstRounds.map(({ query }) => JSON.stringify(query))).size,
        ).toBe(1);
        const scanInput =
          firstRounds.at(0) ?? panic("The windowed search read no scan round");
        const ranks = await engineRanksOf(
          scanInput,
          PROVISION_PAGE_REACH + PROVISION_CANDIDATE_WINDOW,
        );
        expect(
          [
            PROVISION_FIXTURES.citing,
            PROVISION_FIXTURES.capped,
            PROVISION_FIXTURES.rowCapped,
            PROVISION_FIXTURES.sectionCapped,
          ]
            .map(({ caseNumber, id }) => ({
              caseNumber,
              rank: ranks.get(id) ?? null,
            }))
            .filter(({ rank }) => rank === null || rank < PROVISION_PAGE_REACH),
        ).toEqual([]);
        // Every candidate the page read is a non-citer the links reject: the
        // page is empty.
        expect(windowed.hits).toEqual([]);

        const filtered = await searchCiting(target);
        // The capped decision cites § 2910 at odst. 1, so it answers § 2910;
        // the two whose bounds cut § 2910 whole come through the capped
        // marker, and so does the capped one citing no § 2910, which the
        // links reject.
        expect(
          filtered.hits.map(({ decisionId }) => decisionId).toSorted(),
        ).toEqual(
          [
            PROVISION_FIXTURES.citing.id,
            PROVISION_FIXTURES.capped.id,
            PROVISION_FIXTURES.rowCapped.id,
            PROVISION_FIXTURES.sectionCapped.id,
          ].toSorted(),
        );
        expect(filtered.paginationOutcome).toEqual({ type: "complete" });
        // The count and the facet run over the key or the marker among the
        // decisions that hold every word: no capped decision is left out of
        // them, so the capped one the links reject is counted too. The
        // off-topic citing decision and the window are not in them.
        expect(filtered.total).toMatchObject({ count: 5 });
        expect(
          filtered.facets?.source.map(({ value, count }) => ({ value, count })),
        ).toEqual([{ value: sourceId, count: 5 }]);
      },
      ENGINE_TIMEOUT_MS,
    );

    // timeout: one search is real engine round trips plus PGlite reads.
    test(
      "a decision whose capped keys lost § 2910 odst. 1 is found by that filter, ranked past the window, and left uncounted",
      async () => {
        const filtered = await searchCiting(target, CITED_SUBSECTION);
        // The section's key and the capped marker bring every citer of
        // § 2910 and every capped decision into the scan; the links keep the
        // one citing odst. 1.
        expect(filtered.hits.map(({ decisionId }) => decisionId)).toEqual([
          PROVISION_FIXTURES.capped.id,
        ]);
        expect(filtered.paginationOutcome).toEqual({ type: "complete" });
        // A count over the section's key would count the § 2910 citer too.
        expect(filtered.total).toEqual(SEARCH_TOTAL_NOT_COUNTED);
        expect(filtered.facets).toBeNull();
      },
      ENGINE_TIMEOUT_MS,
    );

    // timeout: one search is real engine round trips plus PGlite reads.
    test(
      "a decision whose bounds cut § 2910 whole carries the capped marker in its place, and the section filter finds it through its links",
      async () => {
        const sectionKey = provisionKey(CITED_WORK, CITED.anchor);
        // The loader's two bounds: the link rows read, and the keys kept.
        expect(keysOf(PROVISION_FIXTURES.rowCapped)).toEqual(
          [
            provisionKey("1/2000 Sb.", "par_1"),
            PROVISION_KEYS_CAPPED,
          ].toSorted(),
        );
        expect(keysOf(PROVISION_FIXTURES.sectionCapped)).toHaveLength(
          PROVISION_KEYS_MAX_COUNT,
        );
        expect(keysOf(PROVISION_FIXTURES.sectionCapped)).not.toContain(
          sectionKey,
        );
        expect(keysOf(PROVISION_FIXTURES.sectionCapped)).toContain(
          PROVISION_KEYS_CAPPED,
        );
        expect(keysOf(PROVISION_FIXTURES.cappedUncited)).toContain(
          PROVISION_KEYS_CAPPED,
        );
        // A set within the bounds carries no marker.
        expect(keysOf(PROVISION_FIXTURES.citing)).not.toContain(
          PROVISION_KEYS_CAPPED,
        );
        // Both rank with the found citers and carry the marker, so the links
        // decide them, and they cite § 2910; the capped one citing no § 2910
        // reaches the links too and is not shown.
        const filtered = await searchCiting(target);
        const shown = filtered.hits.map(({ decisionId }) => decisionId);
        expect(shown).toContain(PROVISION_FIXTURES.rowCapped.id);
        expect(shown).toContain(PROVISION_FIXTURES.sectionCapped.id);
        expect(shown).not.toContain(PROVISION_FIXTURES.cappedUncited.id);
      },
      ENGINE_TIMEOUT_MS,
    );
  },
);
