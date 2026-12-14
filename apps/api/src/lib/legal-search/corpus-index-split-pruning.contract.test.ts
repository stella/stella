import { panic, Result } from "better-result";
import { beforeAll, describe, expect, test } from "bun:test";
import * as v from "valibot";

import { waitForExternalState } from "@stll/property-testing/external-state";

import {
  readRankedPageWords,
  readRankedTermDecisionCounts,
} from "@/api/handlers/case-law/decisions/search-ranked";
import { provisionKey } from "@/api/lib/case-law/provision-keys";
import { getCorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";
import { PROVISION_KEYS_FIELD } from "@/api/lib/legal-search/corpus-index-config";
import { corpusIndexBrowseFacets } from "@/api/lib/legal-search/corpus-index-facets";
import {
  admitCorpusIndexWrites,
  corpusIndexGroupConfig,
  corpusIndexGroupContractForJurisdiction,
  corpusIndexReadTarget,
} from "@/api/lib/legal-search/corpus-index-group-contract";
import {
  coalescedCorpusProjectionDeleteBatch,
  type CorpusProjectionDeleteRequest,
  erasureCorpusProjectionDelete,
} from "@/api/lib/legal-search/corpus-index-projection-delete-batch";
import { requireCaseLawDecisionCountField } from "@/api/lib/legal-search/corpus-index-read-contract";
import { quoteCorpusValue } from "@/api/lib/legal-search/corpus-query";
import { meterCorpusEngineSearches } from "@/api/tests/helpers/corpus-engine-metrics";
import { corpusEngineMutationBase } from "@/api/tests/helpers/corpus-engine-publication";
import {
  createEngineIndex,
  ingestUsCopies,
  publishedEngineSplits,
  readUsPage,
  splitsOfKind,
  US_COMMON_WORD,
  US_INDEX_GROUP,
  US_JURISDICTION,
  US_MANIFEST,
  US_PASSAGE_KIND,
  US_TEST_COURTS,
  type UsCopy,
  usCopyOf,
  usIndexConfig,
  usRankedPlan,
} from "@/api/tests/helpers/us-index-engine";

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

const ENGINE_TIMEOUT_MS = 120_000;
const REQUEST_TIMEOUT_MS = 60_000;
/** The engine's delete pipeline polls for work about once a minute. */
const DELETE_TIMEOUT_MS = 240_000;
const DELETE_TEST_TIMEOUT_MS = 300_000;
const POLL_MS = 1000;

const client = getCorpusIndexClient("q09");

/** The route a United States read takes in this generation. */
const readRoute = (() => {
  const resolution = corpusIndexReadTarget({
    manifest: US_MANIFEST,
    jurisdiction: US_JURISDICTION,
    attestedGroups: new Set([US_INDEX_GROUP]),
    enrolledGroups: new Set([US_INDEX_GROUP]),
  });
  return resolution.type === "ready"
    ? resolution.target.route
    : panic("The United States route is not ready");
})();

/** A commit per day, one of them of undated decisions, two courts in each. */
const DAYS = [
  { decisionDate: "2021-03-01", word: "amberlight" },
  { decisionDate: null, word: "bluestone" },
  { decisionDate: "1969-12-31", word: "copperfield" },
  { decisionDate: "2021-03-02", word: "driftwood" },
  { decisionDate: "2021-03-03", word: "evergreen" },
  { decisionDate: "2024-02-29", word: "foxglove" },
] as const;
const BATCHES = DAYS.map((day) =>
  US_TEST_COURTS.map((court) => usCopyOf({ ...day, court })),
);
/**
 * Commits of decisions one passage long, which write no body split: the two
 * kinds then differ in number, and a read of the wrong one in its count.
 */
const OPENING_ONLY = ["2022-07-15", "2022-07-16", "2023-11-30"].map(
  (decisionDate) => [
    usCopyOf({ decisionDate, word: "goldfinch", paragraphs: 1 }),
  ],
);
/** Commits compared. With the ones above, fewer than one merge takes. */
const FEW = 2;
const MANY = 3 * FEW;

const uniqueIndexId = (name: string) =>
  `split_pruning_${name}_${Bun.randomUUIDv7().replaceAll("-", "")}`;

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
    const config = usIndexConfig(uniqueIndexId("reads"));
    const indexId = config.index_id;
    /** Splits each day's excerpts were sent to, at few commits and at many. */
    const excerptSplits = {
      decisions: new Map<string, number[]>(),
      passages: new Map<string, number[]>(),
    };

    const measureExcerpts = async (batches: readonly UsCopy[][]) => {
      for (const batch of batches.slice(0, FEW)) {
        const text = batch.at(0)?.word ?? panic("A batch holds decisions");
        for (const scan of ["decisions", "passages"] as const) {
          const options = { indexId, text, copies: batches.flat(), scan };
          const scanned = await meterCorpusEngineSearches(
            async () => await readUsPage({ ...options, excerpts: "skipped" }),
          );
          const page = await meterCorpusEngineSearches(
            async () => await readUsPage({ ...options, excerpts: "read" }),
          );
          expect(page.value.pageRanked.map(({ id }) => id).toSorted()).toEqual(
            batch.map(({ documentId }) => documentId).toSorted(),
          );
          for (const { documentId } of batch) {
            expect(page.value.snippetById.get(documentId)).toContain(text);
          }
          expect(page.requests - scanned.requests).toBe(batch.length);
          const counted = excerptSplits[scan];
          counted.set(text, [
            ...(counted.get(text) ?? []),
            page.splits - scanned.splits,
          ]);
        }
      }
    };

    // timeout: creates the index and commits nine times on a real engine.
    beforeAll(async () => {
      await createEngineIndex(config);
      for (const batch of BATCHES.slice(0, FEW)) {
        await ingestUsCopies(indexId, batch);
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
        await ingestUsCopies(indexId, batch);
      }
      for (const batch of OPENING_ONLY) {
        await ingestUsCopies(indexId, batch);
      }
      await measureExcerpts(BATCHES.slice(0, MANY));
    }, ENGINE_TIMEOUT_MS);

    test("every split carries one value of every declared tag, and a commit adds one split per passage kind", async () => {
      const splits = await publishedEngineSplits(indexId);
      const tagFields = config.doc_mapping.tag_fields;
      expect(tagFields.length).toBeGreaterThan(0);
      for (const { tags } of splits) {
        for (const field of tagFields) {
          expect(
            tags.filter((tag) => tag.startsWith(`${field}:`)),
          ).toHaveLength(1);
        }
      }
      const { opening, body } = US_PASSAGE_KIND.values;
      expect({
        opening: splitsOfKind(splits, opening).length,
        body: splitsOfKind(splits, body).length,
      }).toEqual({ opening: MANY + OPENING_ONLY.length, body: MANY });
      expect(splits).toHaveLength(2 * MANY + OPENING_ONLY.length);
      expect(new Set(splits.map(({ partition_id }) => partition_id)).size).toBe(
        2,
      );
    });

    test("a scan, a count, a page's words and a facet open the opening splits alone", async () => {
      const copies = [...BATCHES, ...OPENING_ONLY].flat();
      const splits = await publishedEngineSplits(indexId);
      const opening = splitsOfKind(
        splits,
        US_PASSAGE_KIND.values.opening,
      ).length;
      // Else the count below could not tell one kind from the other.
      expect(opening).not.toBe(splits.length - opening);
      const plan = usRankedPlan(US_COMMON_WORD);
      const reads = {
        scan: async () => {
          const page = await readUsPage({
            indexId,
            text: US_COMMON_WORD,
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
              US_MANIFEST.generation,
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
            revisionField: US_MANIFEST.projection.projectionRevisionField,
            copies: copies.map(({ documentId, revision }) => ({
              id: documentId,
              revision,
            })),
          });
          expect(words.unwrap().decisionField.size).toBe(copies.length);
        },
        facets: async () => {
          const facets = await corpusIndexBrowseFacets(
            { jurisdiction: US_JURISDICTION, excludedSourceIds: [], limit: 10 },
            "unobserved",
            {
              readServingTarget: async () =>
                Result.ok({
                  serving: {
                    family: "case_law",
                    generation: US_MANIFEST.generation,
                    cluster: US_MANIFEST.cluster,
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
            US_TEST_COURTS.map(({ canonicalName }) => canonicalName).toSorted(),
          );
        },
      };
      for (const [name, read] of Object.entries(reads)) {
        const metered = await meterCorpusEngineSearches(read);
        expect(metered.requests).toBeGreaterThan(0);
        expect([name, metered.splits]).toEqual([
          name,
          metered.requests * opening,
        ]);
      }
    });

    test("an excerpt is sent to the splits of its decision's day, and of its passage's kind where the scan named one", () => {
      const days = DAYS.slice(0, FEW).map(({ word }) => word);
      const perPage = (splitsPerHit: number) =>
        days.map((word): [string, number[]] => {
          const sentTo = US_TEST_COURTS.length * splitsPerHit;
          // However many commits the index holds beside the day's own.
          return [word, [sentTo, sentTo]];
        });
      // A decision ranking cuts its excerpt from any of the decision's
      // passages, so both of the day's splits can hold it.
      expect([...excerptSplits.decisions]).toEqual(perPage(2));
      expect([...excerptSplits.passages]).toEqual(perPage(1));
    });
  });

  // timeout: creates an index and commits to it on a real engine.
  test(
    "a decision is found by the key of each provision it cites, on every passage, and by no other section's",
    async () => {
      const config = usIndexConfig(uniqueIndexId("provision_keys"));
      const citing = (cites: string | null) =>
        usCopyOf({ decisionDate: "2023-05-04", word: "juniper", cites });
      const employment = citing("42 U.S.C. § 2000e-2(a)(1)");
      const definitions = citing("42 U.S.C. § 2000e(b)");
      const regulation = citing("26 C.F.R. § 1.401(k)-1(a)");
      const copies = [employment, definitions, regulation, citing(null)];
      await createEngineIndex(config);
      await ingestUsCopies(config.index_id, copies);

      /** The decisions holding the key, with the passages that carry it. */
      const holding = async (key: string) => {
        const held: { documentId: string; passages: number }[] = [];
        for (const { documentId } of copies) {
          const found = await client.search({
            observer: "unobserved",
            indexId: config.index_id,
            query: `document_id:${quoteCorpusValue(documentId)} AND ${PROVISION_KEYS_FIELD}:${quoteCorpusValue(key)}`,
            maxHits: 0,
          });
          const passages = found.unwrap().numHits;
          if (passages > 0) {
            held.push({ documentId, passages });
          }
        }
        return held;
      };
      const cited = [
        { copy: employment, work: "42 U.S.C. 2000e-2", anchor: "s2000e-2" },
        { copy: employment, work: "42 U.S.C. 2000e-2", anchor: "s2000e-2/a" },
        { copy: employment, work: "42 U.S.C. 2000e-2", anchor: "s2000e-2/a/1" },
        { copy: definitions, work: "42 U.S.C. 2000e", anchor: "s2000e" },
        { copy: definitions, work: "42 U.S.C. 2000e", anchor: "s2000e/b" },
        {
          copy: regulation,
          work: "26 C.F.R. 1.401(k)-1",
          anchor: "s1.401(k)-1",
        },
        {
          copy: regulation,
          work: "26 C.F.R. 1.401(k)-1",
          anchor: "s1.401(k)-1/a",
        },
      ];
      for (const { copy, work, anchor } of cited) {
        const key = provisionKey(work, anchor);
        expect([key, await holding(key)]).toEqual([
          key,
          [{ documentId: copy.documentId, passages: copy.paragraphs }],
        ]);
      }
      for (const key of [
        provisionKey("42 U.S.C. 2000e-2", "s2000e"),
        provisionKey("42 U.S.C. 2000e-2", "s2000e-2/A"),
        provisionKey("42 U.S.C. 2000e-2", "s2000e-2/a/2"),
        provisionKey("42 U.S.C. 2000", "s2000"),
      ]) {
        expect([key, await holding(key)]).toEqual([key, []]);
      }
    },
    ENGINE_TIMEOUT_MS,
  );

  // timeout: creates and updates an index on a real engine.
  test(
    "a build is admitted to the index its contract describes and refused any other, by the setting that differs",
    async () => {
      const config = corpusIndexGroupConfig(
        corpusIndexGroupContractForJurisdiction(US_MANIFEST, US_JURISDICTION),
      );
      const admission = async () =>
        await admitCorpusIndexWrites({
          client,
          manifest: US_MANIFEST,
          indexId: config.index_id,
          observer: "unobserved",
        });
      const update = async (updated: Record<string, unknown>) => {
        const response = await fetch(
          `${corpusEngineMutationBase()}/api/v1/indexes/${config.index_id}`,
          {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(updated),
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          },
        );
        if (!response.ok) {
          panic(`update ${String(response.status)}: ${await response.text()}`);
        }
      };
      expect(await admission()).toMatchObject({
        type: "refused",
        reason: expect.stringContaining("is missing"),
      });
      await createEngineIndex(config);
      expect(await admission()).toEqual({ type: "admitted" });

      const { indexing_settings: indexing, doc_mapping: mapping } = config;
      const differences = {
        "$.indexing_settings.split_num_docs_target": {
          ...config,
          indexing_settings: {
            ...indexing,
            split_num_docs_target: 1_000_000,
          },
        },
        "$.indexing_settings.merge_policy.maturation_period": {
          ...config,
          indexing_settings: {
            ...indexing,
            merge_policy: { ...indexing.merge_policy, maturation_period: "1h" },
          },
        },
        "$.doc_mapping.field_mappings": {
          ...config,
          doc_mapping: {
            ...mapping,
            field_mappings: [
              ...mapping.field_mappings,
              { name: "added_later", type: "text", tokenizer: "raw" },
            ],
          },
        },
      };
      for (const [setting, updated] of Object.entries(differences)) {
        await update(updated);
        expect(await admission()).toMatchObject({
          type: "refused",
          reason: expect.stringContaining(setting),
        });
        await update(config);
        expect(await admission()).toEqual({ type: "admitted" });
      }
    },
    ENGINE_TIMEOUT_MS,
  );

  // timeout: the engine applies deletes on its own poll, about once a minute.
  test(
    "two deletes pending together on a split of several days leave exactly the copies neither names",
    async () => {
      const generation = usIndexConfig(uniqueIndexId("deletes"));
      const indexId = generation.index_id;
      await createEngineIndex({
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
      const superseded = usCopyOf({
        decisionDate: "2021-03-01",
        word: "amberlight",
      });
      const replacement = usCopyOf({
        documentId: superseded.documentId,
        decisionDate: "2021-03-03",
        word: "amberlight",
        epoch: 2n,
      });
      const erased = usCopyOf({
        decisionDate: "2021-03-02",
        word: "bluestone",
      });
      const sameDay = usCopyOf({
        decisionDate: "2021-03-02",
        word: "driftwood",
      });
      const undated = usCopyOf({ decisionDate: null, word: "evergreen" });
      const documents = await ingestUsCopies(indexId, [
        superseded,
        erased,
        sameDay,
        replacement,
        undated,
      ]);
      const before = await publishedEngineSplits(indexId);
      expect(before).toHaveLength(Object.keys(US_PASSAGE_KIND.values).length);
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
        (await publishedEngineSplits(indexId)).every(
          ({ delete_opstamp }) => delete_opstamp < first.opstamp,
        ),
      ).toBe(true);

      await waitForExternalState({
        description: `both deletes to reach every split of ${indexId}`,
        intervalMs: POLL_MS,
        timeoutMs: DELETE_TIMEOUT_MS,
        read: async () => {
          const splits = await publishedEngineSplits(indexId);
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
