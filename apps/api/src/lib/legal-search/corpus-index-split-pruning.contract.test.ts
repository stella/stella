import { panic, Result } from "better-result";
import { beforeAll, describe, expect, test } from "bun:test";
import * as v from "valibot";

import { US_COURTS } from "@stll/api-contract/us-courts";
import { waitForExternalState } from "@stll/property-testing/external-state";

import {
  planRankedSearch,
  rankedSearchShape,
  readRankedPageWords,
  readRankedTermDecisionCounts,
} from "@/api/handlers/case-law/decisions/search-ranked";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { getCorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";
import type { CorpusIndexConfig } from "@/api/lib/legal-search/corpus-index-config";
import { corpusIndexBrowseFacets } from "@/api/lib/legal-search/corpus-index-facets";
import {
  corpusIndexReadTarget,
  resolveCorpusIndexGroupContract,
} from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexConfigWithId,
  corpusIndexDecisionTerms,
  corpusIndexPassageKind,
  corpusIndexStoredTimestampField,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  readCorpusIndexSearchPage,
  SCORED_SCAN_TRANSPORT,
} from "@/api/lib/legal-search/corpus-index-pagination";
import { buildCaseLawProjectionDocuments } from "@/api/lib/legal-search/corpus-index-projection-builder";
import {
  coalescedCorpusProjectionDeleteBatch,
  type CorpusProjectionDeleteRequest,
  erasureCorpusProjectionDelete,
} from "@/api/lib/legal-search/corpus-index-projection-delete-batch";
import {
  caseLawCorpusQueryFields,
  requireCaseLawDecisionCountField,
} from "@/api/lib/legal-search/corpus-index-read-contract";
import { corpusAppliedProjection } from "@/api/lib/legal-search/corpus-index-revision-clause";
import { caseLawCorpusQuery } from "@/api/lib/legal-search/corpus-query";
import { RELEVANCE_ORDER } from "@/api/lib/legal-search/corpus-search-order";
import { meterCorpusEngineSearches } from "@/api/tests/helpers/corpus-engine-metrics";
import { corpusEngineMutationBase } from "@/api/tests/helpers/corpus-engine-publication";

/**
 * What the engine opens for a read of the United States generation, and what
 * its deletes leave behind.
 *
 * The index is the generation's own group under its real mapping, the
 * documents come from the real builder and every read goes through the
 * production query builders. The engine's counters say how many splits each
 * read was sent to, so a layout or a query that no longer prunes fails here
 * rather than as latency on a large index.
 *
 * Opt-in like the other engine suites. The runner gives each engine build in
 * use a run of this file and an engine of its own, removed with its indexes.
 */
const runEngineTests = process.env["STELLA_RUN_CORPUS_ENGINE_TESTS"] === "true";

const MANIFEST = CORPUS_INDEX_MANIFESTS.case_law_v13;
const JURISDICTION = "USA";
const INDEX_GROUP = "usa";
const REVISION_FIELD = MANIFEST.projection.projectionRevisionField;

const ENGINE_TIMEOUT_MS = 120_000;
const REQUEST_TIMEOUT_MS = 60_000;
/** The engine's delete pipeline polls for work about once a minute. */
const DELETE_TIMEOUT_MS = 240_000;
const DELETE_TEST_TIMEOUT_MS = 300_000;
const POLL_MS = 1000;

const client = getCorpusIndexClient("q09");

const splitSchema = v.object({
  split_id: v.string(),
  partition_id: v.number(),
  num_docs: v.number(),
  tags: v.array(v.string()),
  delete_opstamp: v.number(),
  time_range: v.object({ start: v.number(), end: v.number() }),
});
type Split = v.InferOutput<typeof splitSchema>;
const splitListSchema = v.object({ splits: v.array(splitSchema) });

const publishedSplits = async (indexId: string): Promise<Split[]> => {
  const response = await fetch(
    `${corpusEngineMutationBase()}/api/v1/indexes/${indexId}/splits?limit=1000&split_states=Published`,
    { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
  );
  if (!response.ok) {
    return panic(`split list ${String(response.status)}`);
  }
  return v.parse(splitListSchema, await response.json()).splits;
};

const passageKind =
  corpusIndexPassageKind(MANIFEST) ?? panic("The generation maps no kind");

const splitsOfKind = (splits: readonly Split[], kind: string) =>
  splits.filter(({ tags }) => tags.includes(`${passageKind.field}:${kind}`));

const groupConfig = (name: string): CorpusIndexConfig =>
  corpusIndexConfigWithId(
    resolveCorpusIndexGroupContract({
      manifest: MANIFEST,
      indexGroup: INDEX_GROUP,
    }).indexConfig,
    `split_pruning_${name}_${Bun.randomUUIDv7().replaceAll("-", "")}`,
  );

/** The route a United States read takes in this generation. */
const readRoute = (() => {
  const resolution = corpusIndexReadTarget({
    manifest: MANIFEST,
    jurisdiction: JURISDICTION,
    attestedGroups: new Set([INDEX_GROUP]),
    enrolledGroups: new Set([INDEX_GROUP]),
  });
  return resolution.type === "ready"
    ? resolution.target.route
    : panic("The United States route is not ready");
})();

const createIndex = async (config: Record<string, unknown>) => {
  const response = await fetch(`${corpusEngineMutationBase()}/api/v1/indexes`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(config),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) {
    panic(`index ${String(response.status)}: ${await response.text()}`);
  }
};

/** Two courts of different directory partitions, so a split by court shows. */
const COURTS = [
  US_COURTS.at(0) ?? panic("The US court directory is empty"),
  US_COURTS.find(
    ({ courtPartition }) => courtPartition !== US_COURTS.at(0)?.courtPartition,
  ) ?? panic("The US court directory has one partition"),
] as const;

const SOURCE_ID = "0198e331-e578-7000-8000-0000000000a2";
const COMMON_WORD = "covenant";
/** Long enough that each paragraph is a passage of its own. */
const FILLER =
  "The parties briefed the remaining procedural questions. ".repeat(30);
const PARAGRAPHS = 4;

type Copy = {
  documentId: SafeId<"caseLawDecision">;
  revision: SafeId<"corpusIndexProjectionIntent">;
  epoch: bigint;
  decisionDate: string | null;
  word: string;
  court: (typeof COURTS)[number];
};

const copyOf = (
  fields: Pick<Copy, "decisionDate" | "word"> & Partial<Copy>,
): Copy => ({
  documentId: createSafeId<"caseLawDecision">(),
  revision: createSafeId<"corpusIndexProjectionIntent">(),
  epoch: 1n,
  court: COURTS[0],
  ...fields,
});

const documentsOf = (copy: Copy) =>
  buildCaseLawProjectionDocuments({
    manifest: MANIFEST,
    revision: copy.revision,
    projectionEpoch: copy.epoch,
    payload: {
      text: Array.from(
        { length: PARAGRAPHS },
        (_, index) =>
          `Paragraph ${String(index)} reads the ${COMMON_WORD} beside the ${copy.word}. ${FILLER}`,
      ).join("\n\n"),
      ast: null,
    },
    input: {
      family: "case_law",
      documentId: copy.documentId,
      sourceId: SOURCE_ID,
      jurisdiction: JURISDICTION,
      language: "en",
      documentType: "judgment",
      contentHash: "a".repeat(64),
      redistributionEligible: true,
      redacted: false,
      listingOnly: false,
      retired: false,
      provisionKeys: [],
      rankingSignals: {
        citationAuthorityBucket: 0,
        languageGroupKey: null,
        languageGroupShared: false,
      },
      vacatedFrom: null,
      caseNumber: "No. 1",
      identifiersOmitted: 0,
      identifiers: [],
      court: copy.court.canonicalName,
      courtId: copy.court.id,
      decisionDate: copy.decisionDate,
      ecli: null,
      metadata: null,
    },
  });

/** One commit, published when the request returns. */
const ingest = async (indexId: string, copies: readonly Copy[]) => {
  const documents = copies.flatMap(documentsOf);
  const response = await fetch(
    `${corpusEngineMutationBase()}/api/v1/${indexId}/ingest?commit=force`,
    {
      method: "POST",
      headers: { "content-type": "application/x-ndjson" },
      body: `${documents.map((document) => JSON.stringify(document)).join("\n")}\n`,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  if (!response.ok) {
    panic(`ingest ${String(response.status)}: ${await response.text()}`);
  }
  return documents;
};

const rankedPlan = (text: string) => {
  const shape = rankedSearchShape({
    decisionTerms: corpusIndexDecisionTerms(MANIFEST),
    text,
    sort: "relevance",
    strict: false,
    functionWords: null,
    queryVariant: "off",
    jurisdiction: JURISDICTION,
  });
  if (shape.type !== "ranked") {
    return panic(`Not a ranked search: ${shape.reason}`);
  }
  return planRankedSearch(shape, {
    fields: caseLawCorpusQueryFields({
      generation: MANIFEST.generation,
      jurisdiction: JURISDICTION,
      language: undefined,
    }),
    legalAlternatives: null,
    filterClauses: [],
  });
};

type ReadPageOptions = {
  indexId: string;
  text: string;
  copies: readonly Copy[];
  excerpts: "read" | "skipped";
};

const readPage = async ({
  indexId,
  text,
  copies,
  excerpts,
}: ReadPageOptions) => {
  const fields = caseLawCorpusQueryFields({
    generation: MANIFEST.generation,
    jurisdiction: JURISDICTION,
    language: undefined,
  });
  const revisionById = new Map<string, Copy["revision"]>(
    copies.map(({ documentId, revision }) => [documentId, revision]),
  );
  return await readCorpusIndexSearchPage({
    observer: "unobserved",
    cluster: MANIFEST.cluster,
    indexId,
    query:
      caseLawCorpusQuery({
        text,
        jurisdiction: JURISDICTION,
        filters: {},
        stemming: fields.stemming,
        surfaceFields: fields.surfaceFields,
        keywordFields: fields.keywordFields,
        match: "any",
      }) ?? panic("The text holds no word"),
    rankedScan: { query: rankedPlan(text).scanQuery },
    limit: 100,
    order: RELEVANCE_ORDER,
    parsedCursor: null,
    scanTransport: SCORED_SCAN_TRANSPORT,
    snippetFields: excerpts === "read" ? ["text"] : [],
    projectionRevisionField: REVISION_FIELD,
    copyTimestampField: corpusIndexStoredTimestampField(MANIFEST),
    extractId: (hit) =>
      typeof hit["document_id"] === "string" ? hit["document_id"] : null,
    extractSnippet: (snippet) => {
      const value = snippet?.["text"];
      return Array.isArray(value) ? String(value.at(0)) : null;
    },
    unseenScoreUpperBound: () => 0,
    rankCandidates: async (_candidates, { selectAppliedCandidates }) => ({
      context: null,
      groups: [],
      revisionById,
      ranked: selectAppliedCandidates(
        new Map(
          [...revisionById].map(([id, revision]) => [
            id,
            corpusAppliedProjection(MANIFEST, revision),
          ]),
        ),
      ).map(({ id, score }) => ({
        id,
        score,
        lexicalScore: score,
        citationAuthority: 0,
      })),
    }),
  });
};

/** A commit per day, one of them of undated decisions, two courts in each. */
const DAYS = [
  { decisionDate: "2021-03-01", word: "amberlight" },
  { decisionDate: null, word: "bluestone" },
  { decisionDate: "1969-12-31", word: "copperfield" },
  { decisionDate: "2021-03-02", word: "driftwood" },
  { decisionDate: "2021-03-03", word: "evergreen" },
  { decisionDate: "2022-07-15", word: "foxglove" },
  { decisionDate: "2023-11-30", word: "goldfinch" },
  { decisionDate: "2024-02-29", word: "hawthorn" },
] as const;
const BATCHES = DAYS.map((day) =>
  COURTS.map((court) => copyOf({ ...day, court })),
);
/** Split counts compared: fewer commits than one merge takes, so none runs. */
const FEW = 2;
const MANY = 4 * FEW;

describe.skipIf(!runEngineTests)("the United States index", () => {
  test("is read by the engine build the runner names", async () => {
    const response = await fetch(
      `${corpusEngineMutationBase()}/api/v1/version`,
      {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      },
    );
    const { build } = v.parse(
      v.object({ build: v.object({ commit_hash: v.string() }) }),
      await response.json(),
    );
    expect(build.commit_hash).toBe(
      process.env["STELLA_CORPUS_ENGINE_TEST_COMMIT"] ??
        panic("The suite runner names the engine commit"),
    );
  });

  describe("split by passage kind", () => {
    const config = groupConfig("reads");
    const indexId = config.index_id;
    const excerptCost = new Map<string, number[]>();

    const measureExcerpts = async (batches: readonly Copy[][]) => {
      for (const batch of batches.slice(0, FEW)) {
        const text = batch.at(0)?.word ?? panic("A batch holds decisions");
        const options = { indexId, text, copies: batches.flat() };
        const scan = await meterCorpusEngineSearches(
          async () => await readPage({ ...options, excerpts: "skipped" }),
        );
        const page = await meterCorpusEngineSearches(
          async () => await readPage({ ...options, excerpts: "read" }),
        );
        expect(page.value.pageRanked.map(({ id }) => id).toSorted()).toEqual(
          batch.map(({ documentId }) => documentId).toSorted(),
        );
        for (const { documentId } of batch) {
          expect(page.value.snippetById.get(documentId)).toContain(text);
        }
        expect(page.requests - scan.requests).toBe(batch.length);
        excerptCost.set(text, [
          ...(excerptCost.get(text) ?? []),
          page.splits - scan.splits,
        ]);
      }
    };

    // timeout: creates the index and commits eight times on a real engine.
    beforeAll(async () => {
      await createIndex(config);
      for (const batch of BATCHES.slice(0, FEW)) {
        await ingest(indexId, batch);
      }
      // The engine exposes its search counters from its first search on.
      const first = await client.search({
        observer: "unobserved",
        indexId,
        query: "*",
        maxHits: 0,
      });
      expect(first.unwrap().numHits).toBeGreaterThan(0);
      await measureExcerpts(BATCHES.slice(0, FEW));
      for (const batch of BATCHES.slice(FEW, MANY)) {
        await ingest(indexId, batch);
      }
      await measureExcerpts(BATCHES.slice(0, MANY));
    }, ENGINE_TIMEOUT_MS);

    test("every split carries one value of every declared tag, and a commit adds one split per passage kind", async () => {
      const splits = await publishedSplits(indexId);
      const tagFields = config.doc_mapping.tag_fields;
      expect(tagFields.length).toBeGreaterThan(0);
      for (const { tags } of splits) {
        for (const field of tagFields) {
          expect(
            tags.filter((tag) => tag.startsWith(`${field}:`)),
          ).toHaveLength(1);
        }
      }
      const kinds = Object.values(passageKind.values);
      expect(kinds.map((kind) => splitsOfKind(splits, kind).length)).toEqual(
        kinds.map(() => MANY),
      );
      expect(splits).toHaveLength(MANY * kinds.length);
      expect(new Set(splits.map(({ partition_id }) => partition_id)).size).toBe(
        kinds.length,
      );
    });

    test("a scan, a count, a page's words and a facet open the opening splits alone", async () => {
      const copies = BATCHES.flat();
      const opening = splitsOfKind(
        await publishedSplits(indexId),
        passageKind.values.opening,
      ).length;
      const plan = rankedPlan(COMMON_WORD);
      const reads = {
        scan: async () => {
          const page = await readPage({
            indexId,
            text: COMMON_WORD,
            copies,
            excerpts: "skipped",
          });
          // Every opening split holds a result, so none may be skipped.
          expect(page.pageRanked).toHaveLength(copies.length);
        },
        counts: async () => {
          const counts = await readRankedTermDecisionCounts({
            aggregate: client.aggregate,
            observer: "unobserved",
            indexId,
            filter: readRoute.aggregationFilter,
            decisionCountField: requireCaseLawDecisionCountField(
              MANIFEST.generation,
            ),
            plan,
            limit: copies.length + 1,
          });
          expect(counts.unwrap()).toMatchObject({ allTerms: copies.length });
        },
        pageWords: async () => {
          const words = await readRankedPageWords({
            aggregate: client.aggregate,
            observer: "unobserved",
            indexId,
            plan,
            revisionField: REVISION_FIELD,
            copies: copies.map(({ documentId, revision }) => ({
              id: documentId,
              revision,
            })),
          });
          expect(words.unwrap().decisionField.size).toBe(copies.length);
        },
        facets: async () => {
          const facets = await corpusIndexBrowseFacets(
            { jurisdiction: JURISDICTION, excludedSourceIds: [], limit: 10 },
            "unobserved",
            {
              readServingTarget: async () =>
                Result.ok({
                  serving: {
                    family: "case_law",
                    generation: MANIFEST.generation,
                    cluster: MANIFEST.cluster,
                  },
                  route: { ...readRoute, indexId },
                }),
            },
          );
          expect(
            facets
              .unwrap()
              .court.map(({ value }) => value)
              .toSorted(),
          ).toEqual(
            COURTS.map(({ canonicalName }) => canonicalName).toSorted(),
          );
        },
      };
      for (const [name, read] of Object.entries(reads)) {
        const { requests, splits } = await meterCorpusEngineSearches(read);
        expect(requests).toBeGreaterThan(0);
        expect([name, splits]).toEqual([name, requests * opening]);
      }
    });

    test("an excerpt opens the splits of its decision's day, however many the index holds", () => {
      expect([...excerptCost.keys()]).toEqual(
        DAYS.slice(0, FEW).map(({ word }) => word),
      );
      const kinds = Object.values(passageKind.values).length;
      for (const [word, [few, many]] of excerptCost) {
        expect([word, many]).toEqual([word, few]);
        // At most the day's one split of each kind, for each of its decisions.
        expect(few).toBeGreaterThanOrEqual(COURTS.length);
        expect(few).toBeLessThanOrEqual(COURTS.length * kinds);
      }
    });
  });

  // timeout: the engine applies deletes on its own poll, about once a minute.
  test(
    "two deletes pending together on a split of several days leave exactly the copies neither names",
    async () => {
      const generation = groupConfig("deletes");
      const indexId = generation.index_id;
      await createIndex({
        ...generation,
        indexing_settings: {
          ...generation.indexing_settings,
          // The engine deletes from mature splits only, which the
          // generation's are after days. Long enough to send both deletes
          // before it may act on either.
          merge_policy: {
            ...generation.indexing_settings.merge_policy,
            maturation_period: "30s",
          },
        },
      });
      const superseded = copyOf({
        decisionDate: "2021-03-01",
        word: "amberlight",
      });
      const replacement = copyOf({
        documentId: superseded.documentId,
        decisionDate: "2021-03-03",
        word: "amberlight",
        epoch: 2n,
      });
      const erased = copyOf({ decisionDate: "2021-03-02", word: "bluestone" });
      const sameDay = copyOf({ decisionDate: "2021-03-02", word: "driftwood" });
      const undated = copyOf({ decisionDate: null, word: "evergreen" });
      const documents = await ingest(indexId, [
        superseded,
        erased,
        sameDay,
        replacement,
        undated,
      ]);
      const before = await publishedSplits(indexId);
      expect(before).toHaveLength(Object.keys(passageKind.values).length);
      expect(
        before.every(({ time_range: { start, end } }) => start < end),
      ).toBe(true);

      const send = async (request: CorpusProjectionDeleteRequest) =>
        (await client.deleteByQuery(request, "unobserved")).unwrap();
      const first = await send(
        coalescedCorpusProjectionDeleteBatch(indexId, [superseded.revision]),
      );
      const second = await send(
        erasureCorpusProjectionDelete(indexId, [erased.revision]),
      );
      expect(second.opstamp).toBeGreaterThan(first.opstamp);
      // Neither task has run, so one rewrite of each split applies both.
      expect(
        (await publishedSplits(indexId)).every(
          ({ delete_opstamp }) => delete_opstamp < first.opstamp,
        ),
      ).toBe(true);

      await waitForExternalState({
        description: `both deletes to reach every split of ${indexId}`,
        intervalMs: POLL_MS,
        timeoutMs: DELETE_TIMEOUT_MS,
        read: async () => {
          const splits = await publishedSplits(indexId);
          return (
            splits.length > 0 &&
            splits.every(
              ({ delete_opstamp }) => delete_opstamp >= second.opstamp,
            )
          );
        },
      });

      const identityOf = (hit: Record<string, unknown>) =>
        JSON.stringify([
          hit["document_id"],
          hit["chunk_id"],
          hit["projection_revision"],
          hit["epoch"],
        ]);
      const deleted = new Set([superseded.revision, erased.revision]);
      const survivors = (
        await client.search({
          observer: "unobserved",
          indexId,
          query: "*",
          maxHits: documents.length,
        })
      ).unwrap();
      expect(survivors.hits.map(identityOf).toSorted()).toEqual(
        documents
          .filter(({ projection_revision: revision }) => !deleted.has(revision))
          .map(identityOf)
          .toSorted(),
      );
      expect(survivors.numHits).toBeLessThan(documents.length);
    },
    DELETE_TEST_TIMEOUT_MS,
  );
});
