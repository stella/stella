import { panic } from "better-result";
import * as v from "valibot";

import { US_COURTS } from "@stll/api-contract/us-courts";

import {
  planRankedSearch,
  rankedSearchShape,
} from "@/api/handlers/case-law/decisions/search-ranked";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import type { CorpusIndexConfig } from "@/api/lib/legal-search/corpus-index-config";
import { resolveCorpusIndexGroupContract } from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexConfigWithId,
  corpusIndexDecisionTerms,
  corpusIndexHitSplitFields,
  corpusIndexPassageKind,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  readCorpusIndexSearchPage,
  SCORED_SCAN_TRANSPORT,
} from "@/api/lib/legal-search/corpus-index-pagination";
import { buildCaseLawProjectionDocuments } from "@/api/lib/legal-search/corpus-index-projection-builder";
import { caseLawCorpusQueryFields } from "@/api/lib/legal-search/corpus-index-read-contract";
import { corpusAppliedProjection } from "@/api/lib/legal-search/corpus-index-revision-clause";
import { caseLawCorpusQuery } from "@/api/lib/legal-search/corpus-query";
import { RELEVANCE_ORDER } from "@/api/lib/legal-search/corpus-search-order";
import { corpusEngineMutationBase } from "@/api/tests/helpers/corpus-engine-publication";

/**
 * The United States index for engine suites: the generation's own group under
 * its real mapping, documents from the real builder, pages through the
 * production reader.
 */

export const US_MANIFEST = CORPUS_INDEX_MANIFESTS.case_law_v13;
export const US_JURISDICTION = "USA";
export const US_INDEX_GROUP = "usa";

const REQUEST_TIMEOUT_MS = 60_000;

const US_REVISION_FIELD = US_MANIFEST.projection.projectionRevisionField;

const splitSchema = v.object({
  split_id: v.string(),
  partition_id: v.number(),
  num_docs: v.number(),
  tags: v.array(v.string()),
  delete_opstamp: v.number(),
  time_range: v.object({ start: v.number(), end: v.number() }),
});
type EngineSplit = v.InferOutput<typeof splitSchema>;
const splitListSchema = v.object({ splits: v.array(splitSchema) });

export const publishedEngineSplits = async (
  indexId: string,
): Promise<EngineSplit[]> => {
  const response = await fetch(
    `${corpusEngineMutationBase()}/api/v1/indexes/${indexId}/splits?limit=1000&split_states=Published`,
    { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
  );
  if (!response.ok) {
    return panic(`split list ${String(response.status)}`);
  }
  return v.parse(splitListSchema, await response.json()).splits;
};

export const US_PASSAGE_KIND =
  corpusIndexPassageKind(US_MANIFEST) ?? panic("The generation maps no kind");

export const splitsOfKind = (splits: readonly EngineSplit[], kind: string) =>
  splits.filter(({ tags }) =>
    tags.includes(`${US_PASSAGE_KIND.field}:${kind}`),
  );

/** The group's configuration, under a name of its own. */
export const usIndexConfig = (indexId: string): CorpusIndexConfig =>
  corpusIndexConfigWithId(
    resolveCorpusIndexGroupContract({
      manifest: US_MANIFEST,
      indexGroup: US_INDEX_GROUP,
    }).indexConfig,
    indexId,
  );

export const createEngineIndex = async (config: Record<string, unknown>) => {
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
export const US_TEST_COURTS = [
  US_COURTS.at(0) ?? panic("The US court directory is empty"),
  US_COURTS.find(
    ({ courtPartition }) => courtPartition !== US_COURTS.at(0)?.courtPartition,
  ) ?? panic("The US court directory has one partition"),
] as const;

const SOURCE_ID = "0198e331-e578-7000-8000-0000000000a2";
export const US_COMMON_WORD = "covenant";
/** Long enough that each paragraph is a passage of its own. */
const FILLER =
  "The parties briefed the remaining procedural questions. ".repeat(30);

export type UsCopy = {
  documentId: SafeId<"caseLawDecision">;
  revision: SafeId<"corpusIndexProjectionIntent">;
  epoch: bigint;
  decisionDate: string | null;
  word: string;
  court: (typeof US_TEST_COURTS)[number];
  /** Passages of the copy: one is an opening passage and nothing else. */
  paragraphs: number;
  /** What its last paragraph cites, as printed; null for no citation. */
  cites: string | null;
};

export const usCopyOf = (
  fields: Pick<UsCopy, "decisionDate" | "word"> & Partial<UsCopy>,
): UsCopy => ({
  documentId: createSafeId<"caseLawDecision">(),
  revision: createSafeId<"corpusIndexProjectionIntent">(),
  epoch: 1n,
  court: US_TEST_COURTS[0],
  paragraphs: 4,
  cites: null,
  ...fields,
});

const usDocumentsOf = (copy: UsCopy) =>
  buildCaseLawProjectionDocuments({
    manifest: US_MANIFEST,
    revision: copy.revision,
    projectionEpoch: copy.epoch,
    payload: {
      text: Array.from({ length: copy.paragraphs }, (_, index) =>
        [
          `Paragraph ${String(index)} reads the ${US_COMMON_WORD} beside the ${copy.word}. ${FILLER}`,
          ...(copy.cites === null || index + 1 < copy.paragraphs
            ? []
            : [`The claim arises under ${copy.cites}.`]),
        ].join(" "),
      ).join("\n\n"),
      ast: null,
    },
    input: {
      family: "case_law",
      documentId: copy.documentId,
      sourceId: SOURCE_ID,
      jurisdiction: US_JURISDICTION,
      language: "en",
      documentType: "judgment",
      contentHash: "a".repeat(64),
      redistributionEligible: true,
      redacted: false,
      listingOnly: false,
      retired: false,
      courtSentences: [],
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
export const ingestEngineDocuments = async (
  indexId: string,
  documents: readonly Record<string, unknown>[],
) => {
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
};

export const ingestUsCopies = async (
  indexId: string,
  copies: readonly UsCopy[],
) => {
  const documents = copies.flatMap(usDocumentsOf);
  await ingestEngineDocuments(indexId, documents);
  return documents;
};

export const usRankedPlan = (text: string) => {
  const shape = rankedSearchShape({
    decisionTerms: corpusIndexDecisionTerms(US_MANIFEST),
    text,
    sort: "relevance",
    strict: false,
    functionWords: null,
    queryVariant: "off",
    jurisdiction: US_JURISDICTION,
  });
  if (shape.type !== "ranked") {
    return panic(`Not a ranked search: ${shape.reason}`);
  }
  return planRankedSearch(shape, {
    fields: caseLawCorpusQueryFields({
      generation: US_MANIFEST.generation,
      jurisdiction: US_JURISDICTION,
      language: undefined,
    }),
    legalAlternatives: null,
    filterClauses: [],
  });
};

type ReadPageOptions = {
  indexId: string;
  text: string;
  copies: readonly UsCopy[];
  excerpts: "read" | "skipped";
  /** What the scan ranks: decisions by their terms, or passages by their text. */
  scan?: "decisions" | "passages";
};

export const readUsPage = async ({
  indexId,
  text,
  copies,
  excerpts,
  scan = "decisions",
}: ReadPageOptions) => {
  const fields = caseLawCorpusQueryFields({
    generation: US_MANIFEST.generation,
    jurisdiction: US_JURISDICTION,
    language: undefined,
  });
  const revisionById = new Map<string, UsCopy["revision"]>(
    copies.map(({ documentId, revision }) => [documentId, revision]),
  );
  return await readCorpusIndexSearchPage({
    observer: "unobserved",
    cluster: US_MANIFEST.cluster,
    indexId,
    query:
      caseLawCorpusQuery({
        text,
        jurisdiction: US_JURISDICTION,
        filters: {},
        stemming: fields.stemming,
        surfaceFields: fields.surfaceFields,
        keywordFields: fields.keywordFields,
        match: "any",
      }) ?? panic("The text holds no word"),
    ...(scan === "decisions"
      ? { rankedScan: { query: usRankedPlan(text).scanQuery } }
      : {}),
    limit: 100,
    order: RELEVANCE_ORDER,
    parsedCursor: null,
    scanTransport: SCORED_SCAN_TRANSPORT,
    snippetFields: excerpts === "read" ? ["text"] : [],
    projectionRevisionField: US_REVISION_FIELD,
    hitSplitFields: corpusIndexHitSplitFields(US_MANIFEST),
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
            corpusAppliedProjection(US_MANIFEST, revision),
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
