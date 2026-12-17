import type { PGlite } from "@electric-sql/pglite";
import { panic, Result } from "better-result";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { drizzle, type PgliteDatabase } from "drizzle-orm/pglite";
import fc from "fast-check";

import {
  SEARCH_PAGINATION_COMPLETE,
  SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
} from "@stll/api-contract/search";
import { assertProperty } from "@stll/property-testing";
import { sha256Hex } from "@stll/sha256/bun";

import {
  caseLawDecisions,
  caseLawSources,
  corpusIndexGenerations,
  corpusIndexProjectionIntents,
  corpusIndexProjectionStates,
} from "@/api/db/schema";
import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import { searchCorpusIndexDecisions } from "@/api/handlers/case-law/decisions/search";
import { createCaseLawSearchCallScope } from "@/api/handlers/case-law/decisions/search-call-scope";
import { citationKeyOf } from "@/api/handlers/case-law/ingestion/citation-extractor";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import { resetPublicCaseLawConfigForTesting } from "@/api/lib/case-law/public-case-law-config";
import { CASE_LAW_RANKING_SIGNAL_FIELDS } from "@/api/lib/legal-search/case-law-ranking-signals";
import {
  type CorpusIndexHit,
  type CorpusIndexQueryDsl,
  getCorpusIndexClient,
} from "@/api/lib/legal-search/corpus-index-client";
import { corpusIndexReadTarget } from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexDecisionTerms,
  corpusIndexManifestDigest,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { buildCaseLawProjectionDocuments } from "@/api/lib/legal-search/corpus-index-projection-builder";
import { readCaseLawRankingSignals } from "@/api/lib/legal-search/corpus-index-projection-ranking-signals";
import {
  decodeCorpusSearchCursor,
  encodeCorpusSearchCursor,
} from "@/api/lib/legal-search/corpus-search-cursor";
import { corpusIndexId } from "@/api/lib/legal-search/index-naming";
import { LEGAL_SEARCH_PROJECTION } from "@/api/lib/legal-search/search-projection";
import { LIMITS } from "@/api/lib/limits";
import { caseLawSourceRow } from "@/api/tests/helpers/case-law-source-row";
import { installFakeCorpusEngine } from "@/api/tests/helpers/fake-corpus-engine";
import { fakeCorpusQueryEngine } from "@/api/tests/helpers/fake-corpus-query";
import { installRecordingLogger } from "@/api/tests/helpers/recording-telemetry";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { testTransaction } from "@/api/tests/helpers/test-transaction";
import {
  createTestPglite,
  withPublicLawReaderRole,
} from "@/api/tests/pglite-test-db";

import { RANKED_PARTIAL_START } from "./search-telemetry";

/**
 * A ranked search pages every decision holding all its words before any
 * holding only some, even when the engine scores a partial match higher: the
 * two phases are separate scans under one cursor. The fake engine answers
 * each scan by evaluating its filter against the planted decisions, so a
 * filter built wrong answers wrong. Each run plants which words a decision
 * holds, its score, its language and its language group. A group's rows in
 * distinct languages are versions of one judgment, and the search shows one
 * of them, in whichever phase holds its best; two rows of one language in a
 * group (one docket's distinct decisions) are judgments of their own.
 */
const MANIFEST = CORPUS_INDEX_MANIFESTS.case_law_v11;
const GENERATION = MANIFEST.generation;
const FINGERPRINT = "b".repeat(64);
const WORDS = ["zastava", "hypoteka"] as const;
const QUERY = WORDS.join(" ");
const POOL = 10;
/** The engine every scan and aggregation is answered by, under the index's mapping. */
const ENGINE = fakeCorpusQueryEngine(MANIFEST.engine.indexConfig);
/** A fixed instant: nothing here compares it with the clock. */
const APPLIED_AT = new Date("2026-01-15T00:00:00Z");
/** The languages a planted decision is in. */
const LANGUAGES = ["cs", "en", "de"] as const;

type Language = (typeof LANGUAGES)[number];

/** Which of the query's words a planted decision holds. */
const HELD = {
  both: WORDS,
  first: [WORDS[0]],
  second: [WORDS[1]],
  none: [],
} as const satisfies Record<string, readonly string[]>;

type Held = keyof typeof HELD;

type Planted = {
  id: SafeId<"caseLawDecision">;
  held: Held;
  score: number;
  language: Language;
  /** The language group the decision is stored under; null for none. */
  group: number | null;
};

const poolIds: SafeId<"caseLawDecision">[] = Array.from({ length: POOL }, () =>
  createSafeId<"caseLawDecision">(),
);

const groupKeyOf = ({ group }: Planted) =>
  group === null ? null : `judgment-${String(group)}`;

/** Which word a partial match holds, alternating. */
const partialHeld = (index: number): Held =>
  index % 2 === 0 ? "first" : "second";

/**
 * Past the exclusion ceiling: one more judgment holding every word than a
 * cursor carries the groups of, each with a second version no scan returns
 * (so the search must leave its group out of what follows), under partial
 * matches the engine scores above them all.
 */
const CEILING_FULL = LIMITS.corpusIndexSearchMaxExcludedGroups + 1;
const CEILING_PARTIAL = 3;
/** Group numbers past any the pool's models plant. */
const CEILING_GROUP_START = 100;
const ceilingModel: readonly Planted[] = Array.from(
  { length: CEILING_FULL + CEILING_PARTIAL },
  (_, index): Planted =>
    index < CEILING_FULL
      ? {
          id: createSafeId<"caseLawDecision">(),
          held: "both",
          score: CEILING_FULL - index,
          language: "cs",
          group: CEILING_GROUP_START + index,
        }
      : {
          id: createSafeId<"caseLawDecision">(),
          held: partialHeld(index),
          score: CEILING_FULL + index,
          language: "cs",
          group: null,
        },
);
const ceilingIds = ceilingModel.map(({ id }) => id);
/** The groups whose other version is in the database alone. */
const siblingGroups: ReadonlySet<string> = new Set(
  ceilingModel.flatMap((decision) => {
    const key = groupKeyOf(decision);
    return key === null ? [] : [key];
  }),
);
const openingOf = new Map<string, CorpusIndexHit>();
let client: PGlite;
let db: PgliteDatabase;
let caseLawDb: CaseLawPublicReadDb;
let termsField = "";

// timeout: builds the PGlite schema, then projects every fixture decision.
beforeAll(async () => {
  client = await createTestPglite();
  db = drizzle({ client });
  caseLawDb = asTestRaw<CaseLawPublicReadDb>(
    async <T>(fn: (tx: CaseLawPublicReadTransaction) => Promise<T>) =>
      await withPublicLawReaderRole(
        db,
        async (roleTx) =>
          await fn(asTestRaw<CaseLawPublicReadTransaction>(roleTx)),
      ),
  );
  const sourceId = createSafeId<"caseLawSource">();
  await db
    .insert(caseLawSources)
    .values(
      caseLawSourceRow({ adapterKey: "open", id: sourceId, name: "open" }),
    );
  const projected = [...poolIds, ...ceilingIds];
  const caseNumberOf = (index: number) => `${String(index + 1)} Cdo 9/2026`;
  const ceilingGroupOf = new Map(
    ceilingModel.map((decision) => [decision.id, groupKeyOf(decision)]),
  );
  // One court and one authority: the blend keeps each scan's score order.
  await db.insert(caseLawDecisions).values([
    ...projected.map((id, index) => ({
      id,
      sourceId,
      caseNumber: caseNumberOf(index),
      citationAuthority: 1,
      court: "Nejvyšší soud",
      country: "CZE",
      language: "cs",
      languageGroupKey: ceilingGroupOf.get(id) ?? null,
      contentHash: "ranked-phases",
      metadata: {},
    })),
    // The other version of each ceiling judgment, which no scan returns.
    ...[...siblingGroups].map((languageGroupKey, index) => ({
      id: createSafeId<"caseLawDecision">(),
      sourceId,
      caseNumber: caseNumberOf(projected.length + index),
      citationAuthority: 1,
      court: "Nejvyšší soud",
      country: "CZE",
      language: "en",
      languageGroupKey,
      contentHash: "ranked-phases",
      metadata: {},
    })),
  ]);
  await db.insert(corpusIndexGenerations).values({
    family: "case_law",
    generation: GENERATION,
    cluster: MANIFEST.cluster,
    manifestDigest: corpusIndexManifestDigest(MANIFEST),
    status: "building",
  });
  const signals = await db.transaction(
    async (tx) =>
      await readCaseLawRankingSignals(testTransaction(tx), projected),
  );
  const terms = (
    corpusIndexDecisionTerms(MANIFEST) ??
    panic("A ranked generation carries decision terms")
  ).field;
  termsField = terms;
  const indexId = corpusIndexId(GENERATION, "CZE");
  const projections = projected.map((id, index) => {
    const revision = createSafeId<"corpusIndexProjectionIntent">();
    const documents = buildCaseLawProjectionDocuments({
      manifest: MANIFEST,
      input: {
        family: "case_law",
        documentId: id,
        sourceId,
        jurisdiction: "CZE",
        language: "cs",
        documentType: null,
        contentHash: "ranked-phases",
        redistributionEligible: true,
        redacted: false,
        listingOnly: false,
        retired: false,
        provisionKeys: [],
        rankingSignals: signals.get(id) ?? panic("No signals for a fixture"),
        vacatedFrom: null,
        caseNumber: caseNumberOf(index),
        identifiersOmitted: 0,
        identifiers: [],
        court: "Nejvyšší soud",
        courtId: null,
        decisionDate: null,
        ecli: null,
        metadata: null,
      },
      payload: { text: "Krátký text", ast: null },
      revision,
      projectionEpoch: 1n,
    });
    // The ranked scans read each decision's opening passage, which carries
    // its terms.
    openingOf.set(
      id,
      documents.find((document) => terms in document) ??
        panic("No opening passage"),
    );
    return { id, revision, documentCount: documents.length };
  });
  await db.insert(corpusIndexProjectionIntents).values(
    projections.map(({ id, revision, documentCount }) => ({
      id: revision,
      family: "case_law" as const,
      generation: GENERATION,
      entityId: id,
      epoch: 1n,
      fingerprint: FINGERPRINT,
      indexId,
      status: "applied" as const,
      appendStartedAt: APPLIED_AT,
      appendCommittedAt: APPLIED_AT,
      expectedDocumentCount: documentCount,
      appliedAt: APPLIED_AT,
    })),
  );
  await db.insert(corpusIndexProjectionStates).values(
    projections.map(({ id, revision }) => ({
      family: "case_law" as const,
      generation: GENERATION,
      entityId: id,
      desiredAction: "upsert" as const,
      desiredEpoch: 1n,
      desiredFingerprint: FINGERPRINT,
      desiredIndexId: indexId,
      appliedAction: "upsert" as const,
      appliedEpoch: 1n,
      appliedRevision: revision,
      appliedFingerprint: FINGERPRINT,
      appliedIndexId: indexId,
      appliedAt: APPLIED_AT,
    })),
  );
}, 120_000);

afterAll(async () => {
  await client.close();
});

const resolution = corpusIndexReadTarget({
  manifest: MANIFEST,
  jurisdiction: "CZE",
  attestedGroups: new Set(["cze"]),
  enrolledGroups: new Set(),
});

const SCAN = {
  allWords: "allWords",
  partials: "partials",
} as const;

type Scan = (typeof SCAN)[keyof typeof SCAN];

/** Which phase a scan reads, for the cost a page reports; not how it is answered. */
const scanOf = (query: unknown): Scan =>
  JSON.stringify(query).includes(" AND NOT ") ? SCAN.partials : SCAN.allWords;

const plantedId = (index: number) =>
  poolIds.at(index) ?? panic(`The pool holds no decision ${String(index)}`);

let planted: readonly Planted[] = [];

/**
 * Plants a model: each pool decision it names holds its words, scores and
 * is stored in its language and group, in the database and on its opening
 * passage alike; every other pool decision is in no group and the engine
 * never returns it.
 */
const plant = async (model: readonly Planted[]) => {
  const byId = new Map(model.map((decision) => [decision.id, decision]));
  for (const id of poolIds) {
    const decision = byId.get(id);
    // db-await-in-loop: one fixture row each, with its own group and language.
    await db
      .update(caseLawDecisions)
      .set({
        languageGroupKey: decision === undefined ? null : groupKeyOf(decision),
        language: decision?.language ?? "cs",
      })
      .where(eq(caseLawDecisions.id, id));
  }
  planted = model;
};

/** The opening passage the engine holds for a planted decision. */
const openingPassageOf = (decision: Planted): CorpusIndexHit => {
  const key = groupKeyOf(decision);
  return {
    ...(openingOf.get(decision.id) ?? panic("No planted passage")),
    [termsField]: [...HELD[decision.held]],
    [CASE_LAW_RANKING_SIGNAL_FIELDS.languageGroupKey]: key,
    [CASE_LAW_RANKING_SIGNAL_FIELDS.languageGroupShared]:
      key !== null &&
      (siblingGroups.has(key) ||
        planted.some(
          (other) => other.id !== decision.id && groupKeyOf(other) === key,
        )),
  };
};

/** Every query string in a DSL query, rewritten. */
const rewriteQueryStrings = (
  node: unknown,
  rewrite: (text: string) => string,
): unknown => {
  if (Array.isArray(node)) {
    return node.map((element) => rewriteQueryStrings(element, rewrite));
  }
  if (typeof node !== "object" || node === null) {
    return node;
  }
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => [
      key,
      key === "query" && typeof value === "string"
        ? rewrite(value)
        : rewriteQueryStrings(value, rewrite),
    ]),
  );
};

type Engine = {
  /** Rewrites every filter the engine reads, to plant a malformed query. */
  rewrite?: ((text: string) => string) | undefined;
};

/** The query the engine evaluates: the one sent, or its rewrite. */
const evaluatedQuery = (
  query: string | CorpusIndexQueryDsl,
  { rewrite }: Engine,
): string | CorpusIndexQueryDsl => {
  if (rewrite === undefined) {
    return query;
  }
  if (typeof query === "string") {
    return rewrite(query);
  }
  const rewritten = rewriteQueryStrings(query.query, rewrite);
  if (typeof rewritten !== "object" || rewritten === null) {
    return panic("A rewritten DSL query is an object");
  }
  return { type: "dsl", query: Object.fromEntries(Object.entries(rewritten)) };
};

type Page = {
  limit: number;
  strict?: boolean | undefined;
  cursor?: string | undefined;
  offset?: number | undefined;
  query?: string | undefined;
};

/** One handler call: its answer, and the scans and statements it cost. */
const answer = async (page: Page, engine: Engine = {}) => {
  const scans: Scan[] = [];
  let highlightRounds = 0;
  let aggregations = 0;
  const { restore } = installFakeCorpusEngine(
    getCorpusIndexClient(MANIFEST.cluster),
    {
      scoredSearch: async ({ query, from, size }) => {
        scans.push(scanOf(query));
        const read = evaluatedQuery(query, engine);
        const order = planted
          .filter((decision) =>
            ENGINE.matches(read, openingPassageOf(decision)),
          )
          .toSorted((left, right) => right.score - left.score);
        return await Promise.resolve(
          Result.ok({
            numHits: order.length,
            hits: order.slice(from, from + size).map((decision) => ({
              fields: openingPassageOf(decision),
              score: decision.score,
            })),
          }),
        );
      },
      search: async () => {
        highlightRounds += 1;
        return await Promise.resolve(
          Result.ok({ numHits: 0, hits: [], snippets: [] }),
        );
      },
      aggregate: async ({ query, filter, aggs }) => {
        aggregations += 1;
        return await Promise.resolve(
          Result.ok(
            ENGINE.aggregate(
              { query: engine.rewrite?.(query) ?? query, filter, aggs },
              planted.map(openingPassageOf),
            ),
          ),
        );
      },
    },
  );
  const callScope = createCaseLawSearchCallScope();
  let candidateStatements = 0;
  const base = callScope.servableCopies;
  callScope.servableCopies = async (request) =>
    await base({
      ...request,
      read: async (keys) => {
        candidateStatements += 1;
        return await request.read(keys);
      },
    });
  resetPublicCaseLawConfigForTesting(caseLawDb);
  const logs = installRecordingLogger();
  try {
    const result = await searchCorpusIndexDecisions({
      body: {
        country: "CZE",
        query: page.query ?? QUERY,
        limit: page.limit,
        strict: page.strict ?? false,
        projection: LEGAL_SEARCH_PROJECTION.preview,
        ...(page.cursor === undefined ? {} : { cursor: page.cursor }),
        ...(page.offset === undefined ? {} : { offset: page.offset }),
      },
      caseLawDb,
      observer: "unobserved",
      callScope,
      dependencies: {
        configuredVariant: "off",
        candidateAdmission: "eager",
        loadCourtWeights: async () =>
          await Promise.resolve(courtWeightMapFromSeed()),
        readSourceRegistry: async () =>
          await Promise.resolve(
            Result.ok({ excludedSourceIds: [], nameById: new Map() }),
          ),
        readServingTarget: async () => {
          if (resolution.type !== "ready") {
            return panic("Expected the Czech corpus group to be ready");
          }
          return await Promise.resolve(
            Result.ok({
              ...resolution.target,
              manifest: MANIFEST,
              serving: {
                family: "case_law",
                generation: GENERATION,
                cluster: MANIFEST.cluster,
              },
            }),
          );
        },
      },
    });
    return {
      result,
      cost: { scans, highlightRounds, aggregations, candidateStatements },
      partialStart: logs.records.findLast(
        ({ message }) => message === "case_law.search.completed",
      )?.attributes?.["rankedPartialStart"],
    };
  } finally {
    logs.restore();
    restore();
    resetPublicCaseLawConfigForTesting();
  }
};

/** One handler call that answers a page: its hits, cursor and cost. */
const search = async (page: Page, engine: Engine = {}) => {
  const { result, ...rest } = await answer(page, engine);
  if (!("hits" in result)) {
    return panic(`A ranked page was refused: ${JSON.stringify(result)}`);
  }
  return {
    hits: result.hits.map(({ decisionId, match }) => ({ decisionId, match })),
    nextCursor: result.nextCursor,
    paginationOutcome: result.paginationOutcome,
    ...rest,
  };
};

type Answered = Awaited<ReturnType<typeof search>>;

/** Every page a cursor walk reads, from the first. */
const walk = async (
  page: Omit<Page, "cursor" | "offset">,
  engine: Engine = {},
) => {
  const pages: Answered[] = [];
  let cursor: string | undefined;
  for (let guard = 0; guard < planted.length + 2; guard += 1) {
    const answered = await search({ ...page, cursor }, engine);
    pages.push(answered);
    if (answered.nextCursor === null) {
      return pages;
    }
    cursor = answered.nextCursor;
  }
  return panic("A cursor walk did not end");
};

const idsOf = (pages: readonly Answered[]) =>
  pages.flatMap(({ hits }) => hits.map(({ decisionId }) => decisionId));

/**
 * The judgment a planted decision is: its group, when no other row stored
 * under that group shares its language (a version of one multilingual work),
 * else the decision alone. The pool's groups hold only the model's rows.
 */
const judgmentOf = (model: readonly Planted[]) => (decision: Planted) => {
  const key = groupKeyOf(decision);
  const namesake = model.some(
    (other) =>
      other.id !== decision.id &&
      groupKeyOf(other) === key &&
      other.language === decision.language,
  );
  return key === null || namesake ? decision.id : key;
};

/** The best-scoring version of each judgment, in score order. */
const versionsShown = (
  decisions: readonly Planted[],
  judgment: (decision: Planted) => string,
): Planted[] => {
  const seen = new Set<string>();
  return decisions.filter((decision) => {
    const shown = judgment(decision);
    if (seen.has(shown)) {
      return false;
    }
    seen.add(shown);
    return true;
  });
};

/**
 * The results a model holds, in order: each judgment with a version holding
 * every word, by that version, then each judgment with none, by its best
 * version holding some; each phase by score.
 */
const expectedOf = (model: readonly Planted[], strict: boolean): string[] => {
  const judgment = judgmentOf(model);
  const byScore = model.toSorted((left, right) => right.score - left.score);
  const full = versionsShown(
    byScore.filter(({ held }) => held === "both"),
    judgment,
  );
  const fullJudgments = new Set(full.map(judgment));
  const partial = strict
    ? []
    : versionsShown(
        byScore.filter(
          (decision) =>
            (decision.held === "first" || decision.held === "second") &&
            !fullJudgments.has(judgment(decision)),
        ),
        judgment,
      );
  return [...full, ...partial].map(({ id }) => id);
};

/** What a cursor walk shows, and what each offset page shows. */
const readModel = async (
  model: readonly Planted[],
  { limit, strict }: { limit: number; strict: boolean },
  engine: Engine = {},
) => {
  await plant(model);
  const walked = idsOf(await walk({ limit, strict }, engine));
  const offsets: string[][] = [];
  for (let offset = 0; offset <= walked.length; offset += 1) {
    const page = await search({ limit, strict, offset }, engine);
    offsets.push(page.hits.map(({ decisionId }) => decisionId));
  }
  return { walked, offsets };
};

const expectModelPages = async (
  model: readonly Planted[],
  options: { limit: number; strict: boolean },
) => {
  const expected = expectedOf(model, options.strict);
  const { walked, offsets } = await readModel(model, options);
  expect(walked).toEqual(expected);
  expect(offsets).toEqual(
    offsets.map((_, offset) => expected.slice(offset, offset + options.limit)),
  );
};

/**
 * Four full matches, each a judgment of its own, under five partial ones the
 * engine scores higher.
 */
const FULL = 4;
const PARTIAL = 5;
const separateModel: Planted[] = Array.from(
  { length: FULL + PARTIAL },
  (_, index) => ({
    id: plantedId(index),
    held: index < FULL ? "both" : partialHeld(index),
    score: index < FULL ? 10 - index : 100 - index,
    language: "cs",
    group: null,
  }),
);
const fullIds = separateModel.slice(0, FULL).map(({ id }) => id);
const partialIds = separateModel.slice(FULL).map(({ id }) => id);

/**
 * One judgment in two languages: its Czech version holds every word, its
 * English one only some and scores higher. Beside it a full match and a
 * partial one, each a judgment of its own.
 */
const translated = {
  full: plantedId(0),
  partial: plantedId(1),
  otherFull: plantedId(2),
  otherPartial: plantedId(3),
};
const translatedModel: Planted[] = [
  { id: translated.full, held: "both", score: 10, language: "cs", group: 1 },
  {
    id: translated.partial,
    held: "first",
    score: 100,
    language: "en",
    group: 1,
  },
  {
    id: translated.otherFull,
    held: "both",
    score: 5,
    language: "cs",
    group: null,
  },
  {
    id: translated.otherPartial,
    held: "second",
    score: 50,
    language: "cs",
    group: null,
  },
];

/**
 * Two decisions of one docket, stored under one group in one language: the
 * first holds every word, the second only some and scores higher. Neither is
 * a version of the other, so both are results.
 */
const docket = { first: plantedId(0), second: plantedId(1) };
const docketModel = (secondHeld: Held): Planted[] => [
  { id: docket.first, held: "both", score: 10, language: "cs", group: 1 },
  { id: docket.second, held: secondHeld, score: 100, language: "cs", group: 1 },
];

describe("a ranked search over decisions a partial match outscores", () => {
  test("pages every full match before any partial one, across the boundary page", async () => {
    await plant(separateModel);
    const pages = await walk({ limit: 3 });
    const ids = idsOf(pages);

    expect(ids).toEqual([...fullIds, ...partialIds]);
    expect(pages.flatMap(({ hits }) => hits.map(({ match }) => match))).toEqual(
      [
        ...fullIds.map(() => "all_terms" as const),
        ...partialIds.map(() => "some_terms" as const),
      ],
    );
    // The page crossing into the partial matches reads both scans; every
    // other page one.
    expect(pages.map(({ cost }) => cost.scans)).toEqual([
      [SCAN.allWords],
      [SCAN.allWords, SCAN.partials],
      [SCAN.partials],
    ]);
  });

  test("an exactly full last page of full matches continues into the partial ones", async () => {
    await plant(separateModel);
    const pages = await walk({ limit: FULL });

    expect(idsOf(pages)).toEqual([...fullIds, ...partialIds]);
    expect(pages.map(({ cost }) => cost.scans)).toEqual([
      [SCAN.allWords],
      [SCAN.partials],
      [SCAN.partials],
    ]);
  });

  test("offset pages are the walk's slices", async () => {
    await plant(separateModel);
    const walked = idsOf(await walk({ limit: 2 }));
    for (const offset of [0, 2, 3, 4, 6, 8]) {
      const page = await search({ limit: 2, offset });
      expect(page.hits.map(({ decisionId }) => decisionId)).toEqual(
        walked.slice(offset, offset + 2),
      );
      expect(page.cost.scans).toEqual(
        offset + 2 <= FULL ? [SCAN.allWords] : [SCAN.allWords, SCAN.partials],
      );
    }
  });

  test("a strict search ends with its full matches", async () => {
    await plant(separateModel);
    const pages = await walk({ limit: 3, strict: true });

    expect(idsOf(pages)).toEqual(fullIds);
    expect(pages.flatMap(({ cost }) => cost.scans)).toEqual([
      SCAN.allWords,
      SCAN.allWords,
    ]);
  });

  test("a one-word search has no partial phase: an exactly full last page ends the results", async () => {
    await plant(separateModel);
    // The decisions holding the first word: every full match, and the
    // partial ones holding it.
    const holders = separateModel.filter(({ held }) => held !== "second");
    const pages = await walk({ limit: holders.length, query: WORDS[0] });

    expect(pages).toHaveLength(1);
    expect(pages[0]?.nextCursor).toBeNull();
    expect(idsOf(pages)).toEqual(
      holders
        .toSorted((left, right) => right.score - left.score)
        .map(({ id }) => id),
    );
    expect(pages.flatMap(({ cost }) => cost.scans)).toEqual([SCAN.allWords]);
  });

  test("the boundary page adds one scan and one candidate statement, nothing else", async () => {
    await plant(separateModel);
    const [onePhase, boundary] = await walk({ limit: 3 });

    expect(boundary?.cost).toEqual({
      ...(onePhase?.cost ?? panic("No first page")),
      scans: [SCAN.allWords, SCAN.partials],
      candidateStatements: (onePhase?.cost.candidateStatements ?? 0) + 1,
    });
    expect(onePhase?.partialStart).toBe(RANKED_PARTIAL_START.none);
    expect(boundary?.partialStart).toBe(RANKED_PARTIAL_START.afterScan);
  });
});

describe("a judgment whose versions fall on both sides of the phase boundary", () => {
  // Limit 10 fills one page across the boundary, 2 starts the partial phase
  // on the next page, 3 fills the boundary page, 1 crosses page by page.
  test.each([1, 2, 3, 10])(
    "is shown once, by the version holding every word (limit %i)",
    async (limit) => {
      await plant(translatedModel);
      const pages = await walk({ limit });

      expect(idsOf(pages)).toEqual([
        translated.full,
        translated.otherFull,
        translated.otherPartial,
      ]);
      await expectModelPages(translatedModel, { limit, strict: false });
    },
  );

  test("a partial phase not leaving out the full matches fails the oracle", async () => {
    // The complement still reads `AND NOT`, but negates one clause of the
    // scope rather than the words, so the partial scan reads the full matches.
    const { walked } = await readModel(
      translatedModel,
      { limit: 2, strict: false },
      {
        rewrite: (text) =>
          text.replace(" AND NOT (", " AND NOT is_opening:false AND ("),
      },
    );

    expect(walked).not.toEqual(expectedOf(translatedModel, false));
  });
});

/**
 * Planted decisions: words held, distinct scores, shared groups, and
 * languages that make a group's rows versions of one judgment or one
 * docket's distinct decisions.
 */
const models = fc
  .array(
    fc.record({
      held: fc.constantFrom<Held>("both", "first", "second", "none"),
      language: fc.constantFrom(...LANGUAGES),
      group: fc.option(fc.integer({ min: 0, max: 2 }), { nil: null }),
    }),
    { maxLength: POOL },
  )
  .chain((decisions) =>
    fc
      .uniqueArray(fc.integer({ min: 1, max: 1000 }), {
        minLength: decisions.length,
        maxLength: decisions.length,
      })
      .map((scores) =>
        decisions.map((decision, index): Planted => ({
          ...decision,
          id: plantedId(index),
          score: scores.at(index) ?? panic("A score per decision"),
        })),
      ),
  );

describe("two decisions of one docket in one language", () => {
  // Limit 1 pages each alone, 2 shows both on the first page.
  test.each([1, 2])(
    "are each a result when one holds only some of the words (limit %i)",
    async (limit) => {
      await plant(docketModel("first"));
      const pages = await walk({ limit });

      expect(
        pages.flatMap(({ hits }) =>
          hits.map(({ decisionId, match }) => [decisionId, match]),
        ),
      ).toEqual([
        [docket.first, "all_terms"],
        [docket.second, "some_terms"],
      ]);
      expect(pages.map(({ paginationOutcome }) => paginationOutcome)).toEqual(
        pages.map(() => SEARCH_PAGINATION_COMPLETE),
      );
      await expectModelPages(docketModel("first"), { limit, strict: false });
    },
  );

  test.each([1, 2])(
    "are each a result when both hold every word (limit %i)",
    async (limit) => {
      await plant(docketModel("both"));

      expect(idsOf(await walk({ limit }))).toEqual([
        docket.second,
        docket.first,
      ]);
      await expectModelPages(docketModel("both"), { limit, strict: false });
    },
  );
});

describe("a docket among the words naming two decisions of one key", () => {
  // The docket names A and B, stored under one key in one language, so each
  // is a judgment of its own. A ranks first by identity and holds no word;
  // B is the only one of them the words match (the docket's own tokens stay
  // words of the search, which the planted terms do not hold).
  const named = { a: plantedId(0), b: plantedId(1) };
  const ahead = [plantedId(2), plantedId(3)] as const;
  const DOCKET = "25 Cdo 1234/2019";
  const query = `${WORDS[0]} ${DOCKET} ${WORDS[1]}`;
  const docketPair: Planted[] = [
    { id: named.a, held: "none", score: 10, language: "cs", group: 1 },
    { id: named.b, held: "both", score: 100, language: "cs", group: 1 },
  ];

  /** Runs `check` with A and B filed under the docket, A cited more. */
  const underDocket = async (check: () => Promise<void>) => {
    const ids = [named.a, named.b];
    const stored = await db
      .select({
        id: caseLawDecisions.id,
        caseNumber: caseLawDecisions.caseNumber,
        citationKey: caseLawDecisions.citationKey,
        citationAuthority: caseLawDecisions.citationAuthority,
      })
      .from(caseLawDecisions)
      .where(inArray(caseLawDecisions.id, ids));
    await db
      .update(caseLawDecisions)
      .set({ caseNumber: DOCKET, citationKey: citationKeyOf(DOCKET) })
      .where(inArray(caseLawDecisions.id, ids));
    await db
      .update(caseLawDecisions)
      .set({ citationAuthority: 100 })
      .where(eq(caseLawDecisions.id, named.a));
    try {
      await check();
    } finally {
      for (const row of stored) {
        // db-await-in-loop: two fixture rows, each restored to its own values.
        await db
          .update(caseLawDecisions)
          .set({
            caseNumber: row.caseNumber,
            citationKey: row.citationKey,
            citationAuthority: row.citationAuthority,
          })
          .where(eq(caseLawDecisions.id, row.id));
      }
    }
  };

  test("pins A and keeps B, the text match, at limit 1", async () => {
    await plant(docketPair);
    await underDocket(async () => {
      const pages = await walk({ limit: 1, query });

      expect(
        pages.map(({ hits }) => hits.map(({ decisionId }) => decisionId)),
      ).toEqual([[named.a, named.b]]);
      expect(pages.at(-1)?.paginationOutcome).toEqual(
        SEARCH_PAGINATION_COMPLETE,
      );
    });
  });

  test("keeps B where its words rank it, by cursor and by offset alike", async () => {
    await plant([
      ...docketPair,
      { id: ahead[0], held: "both", score: 300, language: "cs", group: null },
      { id: ahead[1], held: "both", score: 200, language: "cs", group: null },
    ]);
    await underDocket(async () => {
      const pages = await walk({ limit: 1, query });
      const byPage = [[named.a, ahead[0]], [ahead[1]], [named.b]];

      expect(
        pages.map(({ hits }) => hits.map(({ decisionId }) => decisionId)),
      ).toEqual(byPage);
      expect(pages.at(-1)?.paginationOutcome).toEqual(
        SEARCH_PAGINATION_COMPLETE,
      );
      const offsets: string[][] = [];
      for (let offset = 0; offset <= byPage.length; offset += 1) {
        // db-await-in-loop: each offset page is its own request.
        const page = await search({ limit: 1, offset, query });
        offsets.push(page.hits.map(({ decisionId }) => decisionId));
      }
      expect(offsets).toEqual([...byPage, []]);
    });
  });
});

describe("any planted mix", () => {
  // timeout: each run is a cursor walk and its offset pages against PGlite.
  test("pages by cursor and by offset, full matches first, each judgment once", async () => {
    await assertProperty(
      "ranked phases page full matches before partial ones through the handler",
      fc.asyncProperty(
        models,
        fc.integer({ min: 1, max: 5 }),
        fc.boolean(),
        async (model, limit, strict) => {
          await expectModelPages(model, { limit, strict });
        },
      ),
      { numRuns: 25 },
    );
  }, 300_000);
});

describe("full matches whose groups outgrow what a cursor carries", () => {
  // timeout: each page ranks the whole window of a few hundred decisions.
  test("end on the exclusion budget before the partial phase, which no cursor could start without repeating a judgment", async () => {
    planted = ceilingModel;
    const pages = await walk({ limit: 100 });
    const full = ceilingModel
      .filter(({ held }) => held === "both")
      .toSorted((left, right) => right.score - left.score)
      .map(({ id }) => id);

    expect(idsOf(pages)).toEqual(full);
    expect(pages.at(-1)?.paginationOutcome).toEqual(
      SEARCH_PAGINATION_TRUNCATED_EXCLUSION_BUDGET,
    );
    expect(
      pages.slice(0, -1).map(({ paginationOutcome }) => paginationOutcome),
    ).toEqual(pages.slice(0, -1).map(() => SEARCH_PAGINATION_COMPLETE));
    expect(pages.flatMap(({ cost }) => cost.scans)).not.toContain(
      SCAN.partials,
    );
  }, 120_000);
});

describe("a cursor sent with another request", () => {
  /** `cursor` naming `target` instead of the one it was issued with. */
  const retargeted = (cursor: string, target: string) =>
    encodeCorpusSearchCursor({
      ...(decodeCorpusSearchCursor(cursor) ??
        panic("An issued cursor decodes")),
      target,
    });

  test("one naming the target a release before the phases pinned is refused as stale", async () => {
    await plant(separateModel);
    const [first] = await walk({ limit: 3 });
    const issued = first?.nextCursor ?? panic("A first page with more");
    // The released form hashed the passage target, the arm and the boost;
    // nothing this request issues has it, whatever the passage target was.
    const released = sha256Hex(
      JSON.stringify([null, "decision-ranking", "half", 2]),
    ).slice(0, 32);

    const { result } = await answer({
      limit: 3,
      cursor: retargeted(issued, released),
    });

    expect(result).toMatchObject({
      code: 400,
      response: { message: "Invalid cursor" },
    });
  });

  test("reads only the results of the request it is sent with", async () => {
    await plant(separateModel);
    const [first] = await walk({ limit: 3 });
    const cursor = first?.nextCursor ?? panic("A first page with more");
    // One word has no partial phase, and the same full-match target: the
    // cursor's position carries over, and nothing else does.
    const own = idsOf(await walk({ limit: POOL, query: WORDS[0] }));
    const carried = await search({ limit: 3, query: WORDS[0], cursor });

    expect(carried.hits.length).toBeGreaterThan(0);
    for (const { decisionId } of carried.hits) {
      expect(own).toContain(decisionId);
    }
  });

  test("one that starts the partial phase cannot start it for a strict request", async () => {
    await plant(separateModel);
    const [first] = await walk({ limit: FULL });
    const partialStart = first?.nextCursor ?? panic("A page ended full");

    const { result } = await answer({
      limit: 3,
      strict: true,
      cursor: partialStart,
    });

    expect(result).toMatchObject({
      code: 400,
      response: { message: "Invalid cursor" },
    });
  });
});
