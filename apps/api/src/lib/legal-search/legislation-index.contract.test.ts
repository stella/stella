import { panic } from "better-result";
import { beforeAll, describe, expect, test } from "bun:test";
import * as v from "valibot";

import type { LegislationDocumentStatus } from "@stll/api-contract/legislation-status";
import { waitForExternalState } from "@stll/property-testing/external-state";
import { Temporal } from "@stll/time";

import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { getCorpusIndexClient } from "@/api/lib/legal-search/corpus-index-client";
import {
  type CorpusIndexConfig,
  PASSAGE_KIND_FIELD,
  PASSAGE_KINDS,
} from "@/api/lib/legal-search/corpus-index-config";
import { acceptedCorpusCopy } from "@/api/lib/legal-search/corpus-index-copy-order";
import {
  CORPUS_INDEX_MANIFESTS,
  corpusIndexConfigWithId,
  corpusIndexHitSplitFields,
} from "@/api/lib/legal-search/corpus-index-manifest";
import {
  readCorpusIndexSearchPage,
  SCORED_SCAN_TRANSPORT,
} from "@/api/lib/legal-search/corpus-index-pagination";
import { buildCorpusProjectionDocuments } from "@/api/lib/legal-search/corpus-index-projection-builder";
import { corpusAppliedProjection } from "@/api/lib/legal-search/corpus-index-revision-clause";
import { RELEVANCE_ORDER } from "@/api/lib/legal-search/corpus-search-order";
import { EFFECTIVE_CONSOLIDATION } from "@/api/lib/legal-search/legislation-expression-classification";
import { legislationCorpusQuery } from "@/api/lib/legal-search/legislation-query";
import { meterCorpusEngineSearches } from "@/api/tests/helpers/corpus-engine-metrics";
import {
  createEngineIndex,
  ingestEngineDocuments,
  publishedEngineSplits,
} from "@/api/tests/helpers/us-index-engine";

/**
 * What the engine answers for statutes of three countries under
 * legislation_v4's real mapping: documents come from the real builder, queries
 * from the production query builder, and the engine's own counters say how
 * many splits each search was sent to.
 *
 * Opt-in like the other engine suites; the runner gives each engine build in
 * use a run of this file and an engine of its own.
 */
const runEngineTests = process.env["STELLA_RUN_CORPUS_ENGINE_TESTS"] === "true";

const ENGINE_TIMEOUT_MS = 120_000;
const MERGE_TIMEOUT_MS = 90_000;
const POLL_MS = 1000;
const MAX_HITS = 100;

const MANIFEST = CORPUS_INDEX_MANIFESTS.legislation_v4;
const SOURCE_ID = "0198e331-e578-7000-8000-0000000000a4";
const TODAY = "2026-12-13";
const NOW = Temporal.Instant.from(`${TODAY}T10:00:00Z`);

const client = getCorpusIndexClient(MANIFEST.cluster);

type Country = "CZE" | "SVK" | "USA";
const LANGUAGE_OF = {
  CZE: "cs",
  SVK: "sk",
  USA: "en",
} as const satisfies Record<Country, string>;

type Version = {
  documentId: SafeId<"legislationDocument">;
  revision: SafeId<"corpusIndexProjectionIntent">;
  epoch: bigint;
  country: Country;
  title: string;
  text: string;
  status: LegislationDocumentStatus;
  validFrom: string | null;
  validTo: string | null;
  windowDisposition: "effective" | "never-in-force";
};

const versionOf = (
  fields: Pick<Version, "country" | "title" | "text"> & Partial<Version>,
): Version => ({
  documentId: createSafeId<"legislationDocument">(),
  revision: createSafeId<"corpusIndexProjectionIntent">(),
  epoch: 1n,
  status: "current",
  validFrom: null,
  validTo: null,
  windowDisposition: "effective",
  ...fields,
});

const documentsOf = (version: Version) =>
  buildCorpusProjectionDocuments({
    family: "legislation",
    manifest: MANIFEST,
    revision: version.revision,
    projectionEpoch: version.epoch,
    payload: { text: version.text, ast: null },
    input: {
      ...EFFECTIVE_CONSOLIDATION,
      family: "legislation",
      documentId: version.documentId,
      sourceId: SOURCE_ID,
      jurisdiction: version.country,
      language: LANGUAGE_OF[version.country],
      documentType: "act",
      contentHash: "a".repeat(64),
      redistributionEligible: true,
      title: version.title,
      status: version.status,
      effectiveDate: version.validFrom,
      versionValidFrom: version.validFrom,
      versionValidTo: version.validTo,
      windowDisposition: version.windowDisposition,
      eli: `eli/${version.documentId}`,
    },
  }).unwrap();

const CZECH = { country: "CZE", title: "Občanský zákoník" } as const;
const CZECH_TEXT =
  "Každý je povinen počínat si tak, aby nedocházelo ke škodám na zdraví.";

/** Each a commit of its own, so a split holds one version. */
const VERSIONS = {
  first: versionOf({
    ...CZECH,
    text: CZECH_TEXT,
    validFrom: "1993-01-01",
    validTo: "2000-01-01",
  }),
  second: versionOf({
    ...CZECH,
    text: CZECH_TEXT,
    validFrom: "2000-01-01",
    validTo: "2014-01-01",
  }),
  endedThisYear: versionOf({
    ...CZECH,
    text: CZECH_TEXT,
    validFrom: "2014-01-01",
    validTo: "2026-07-01",
  }),
  inForce: versionOf({ ...CZECH, text: CZECH_TEXT, validFrom: "2026-07-01" }),
  announced: versionOf({
    ...CZECH,
    text: CZECH_TEXT,
    validFrom: "2027-07-01",
  }),
  neverInForce: versionOf({
    ...CZECH,
    text: CZECH_TEXT,
    validFrom: "2020-01-01",
    windowDisposition: "never-in-force",
  }),
  slovak: versionOf({
    country: "SVK",
    title: "Občiansky zákonník",
    text: "Každý je povinný počínať si tak, aby nedochádzalo ku škodám na zdraví.",
    validFrom: "1964-04-01",
  }),
  section: versionOf({
    country: "USA",
    title: "Civil action for deprivation of rights",
    text: "Every person who deprives another of rights shall be liable to the party injured.",
  }),
  omitted: versionOf({
    country: "USA",
    title: "Omitted",
    text: "The section on civil actions was omitted from the Code.",
    status: "unknown",
  }),
} as const satisfies Record<string, Version>;
type VersionName = keyof typeof VERSIONS;

const unique = `legislation_contract_${Bun.randomUUIDv7().replaceAll("-", "")}`;
const indexOf = (country: Country) => `${unique}_${country.toLowerCase()}`;
const ALL_INDEXES = `${unique}_*`;

const configOf = (indexId: string): CorpusIndexConfig =>
  corpusIndexConfigWithId(MANIFEST.engine.indexConfig, indexId);

type Request = Parameters<typeof legislationCorpusQuery>[0]["request"];

const queryOf = (request: Request): string =>
  legislationCorpusQuery({
    request,
    generation: MANIFEST.generation,
    match: "strict",
    now: () => NOW,
  }) ?? panic("The request holds no word");

const nameOf = new Map<unknown, string>(
  Object.entries(VERSIONS).map(([name, { documentId }]) => [documentId, name]),
);

/**
 * What one search finds, by version name: the versions whose opening it hit
 * (a bare term reaches an opening through its title) apart from those whose
 * body passages it hit (through their text and its stem), and the splits it
 * was sent to.
 */
const searched = async (indexId: string, query: string) => {
  const { value, requests, splits } = await meterCorpusEngineSearches(
    async () =>
      await client.search({
        observer: "unobserved",
        indexId,
        query,
        maxHits: MAX_HITS,
      }),
  );
  expect(requests).toBe(1);
  const hits = value.unwrap().hits;
  const namesOf = (kind: string) =>
    hits
      .filter((hit) => hit[PASSAGE_KIND_FIELD] === kind)
      .map((hit) => nameOf.get(hit["document_id"]) ?? "unnamed")
      .toSorted();
  const openings = namesOf(PASSAGE_KINDS.opening);
  const passages = namesOf(PASSAGE_KINDS.body);
  // Every hit is one of the two kinds.
  expect(openings.length + passages.length).toBe(hits.length);
  return { splits, openings, passages };
};

const COPY = v.object({
  document_id: v.string(),
  chunk_id: v.string(),
  projection_revision: v.string(),
  projection_generation: v.literal(MANIFEST.generation),
  epoch: v.number(),
  passage_count: v.number(),
});

describe.skipIf(!runEngineTests)("the legislation index", () => {
  // timeout: creates three indexes and commits nine times on a real engine.
  beforeAll(async () => {
    for (const country of ["CZE", "SVK", "USA"] as const) {
      const config = configOf(indexOf(country));
      await createEngineIndex({
        ...config,
        // Else a third commit would be merged into the first two while the
        // splits of each are being counted.
        indexing_settings: {
          ...config.indexing_settings,
          merge_policy: { type: "no_merge" },
        },
      });
    }
    for (const version of Object.values(VERSIONS)) {
      await ingestEngineDocuments(
        indexOf(version.country),
        documentsOf(version),
      );
    }
    // Each version is one opening and a passage per chunk of its text; every
    // text here is one chunk.
    const counted = async (query: string) =>
      (
        await client.search({
          observer: "unobserved",
          indexId: ALL_INDEXES,
          query,
          maxHits: 0,
        })
      ).unwrap().numHits;
    const versions = Object.keys(VERSIONS).length;
    expect(
      await counted(`${PASSAGE_KIND_FIELD}:${PASSAGE_KINDS.opening}`),
    ).toBe(versions);
    expect(await counted(`${PASSAGE_KIND_FIELD}:${PASSAGE_KINDS.body}`)).toBe(
      versions,
    );
    expect(await counted("*")).toBe(2 * versions);
  }, ENGINE_TIMEOUT_MS);

  test("a split names one country, one kind and one era", async () => {
    const splits = await publishedEngineSplits(indexOf("CZE"));
    const described = splits
      // The engine also marks each tag field as present: `field!`.
      .map(({ tags, num_docs: documents }) =>
        [documents, ...tags.filter((tag) => tag.includes(":")).toSorted()].join(
          " ",
        ),
      )
      .toSorted();
    // Each commit of a version writes its opening and its passage to splits
    // of their own kind.
    expect(described).toEqual(
      [
        ...Array.from({ length: 4 }, () => "window_era:past"),
        ...Array.from({ length: 2 }, () => "window_era:recent"),
      ]
        .flatMap((era) => [
          `1 jurisdiction:CZE passage_kind:body ${era}`,
          `1 jurisdiction:CZE passage_kind:opening ${era}`,
        ])
        .toSorted(),
    );
  });

  test("a date finds the texts valid on it and opens no split of texts that ended before it", async () => {
    const request = {
      query: "občanský zákoník",
      jurisdiction: "CZE",
    } satisfies Request;
    // The title's words reach a version's opening and, through the title each
    // passage carries, its passage. The query names no kind, so a version's
    // opening split and its passage split, alike in era and dates, are opened
    // or skipped together: two splits a version.
    const expected: [Partial<Request>, VersionName[], number][] = [
      // Every wording, in force or not; nothing can be skipped.
      [
        {},
        [
          "announced",
          "endedThisYear",
          "first",
          "inForce",
          "neverInForce",
          "second",
        ],
        12,
      ],
      [{ asOf: TODAY }, ["inForce"], 4],
      [{ status: "current" }, ["inForce"], 4],
      // The last day of a window and the first of the next.
      [{ asOf: "2026-06-30" }, ["endedThisYear"], 6],
      [{ asOf: "2026-07-01" }, ["inForce"], 4],
      [{ asOf: "2013-12-31" }, ["second"], 8],
      [{ asOf: "1995-05-05" }, ["first"], 10],
      [{ asOf: "1950-01-01" }, [], 10],
      [{ asOf: "2030-01-01" }, ["announced", "inForce"], 4],
    ];
    for (const [dated, found, splits] of expected) {
      expect([
        dated,
        await searched(indexOf("CZE"), queryOf({ ...request, ...dated })),
      ]).toEqual([dated, { openings: found, passages: found, splits }]);
    }
  });

  test("a search of every country opens no split of one it does not cover", async () => {
    // Every split of both public countries (the Slovak version's opening and
    // passage), and none of the third's.
    const published = await publishedEngineSplits(indexOf("CZE"));
    expect(
      await searched(ALL_INDEXES, queryOf({ query: "povinen OR liable" })),
    ).toMatchObject({
      splits: published.length + 2,
    });
  });

  test("a range of dates wider than the engine can hold finds every text dated within it", async () => {
    const indexId = indexOf("CZE");
    const request = { query: "občanský zákoník", jurisdiction: "CZE" };
    const { openings: undated } = await searched(indexId, queryOf(request));
    expect(undated).toHaveLength(6);
    for (const range of [
      { dateFrom: "0500-01-01", dateTo: "9999-12-31" },
      { dateFrom: "0500-01-01" },
      { dateTo: "9999-12-31" },
    ]) {
      expect(
        await searched(indexId, queryOf({ ...request, ...range })),
      ).toMatchObject({ openings: undated, passages: undated });
    }
    expect(
      await searched(
        indexId,
        queryOf({ ...request, dateFrom: "0500-01-01", dateTo: "1999-12-31" }),
      ),
    ).toMatchObject({ openings: ["first"], passages: ["first"] });
  });

  test("a section of unknown standing is found by that standing", async () => {
    // The United States are not public yet, so no request names them; the
    // clauses are the ones a request adds once they are.
    const unknown = queryOf({ query: "civil", status: "unknown" })
      .split(" AND ")
      .filter((clause) => !clause.includes("jurisdiction:"))
      .join(" AND ");
    expect(unknown).toBe(
      '(("civil" OR text_stem:"civil")) AND status:"unknown"',
    );
    // The word is in one section's title, so in its opening and its passage,
    // and in the other's text.
    expect(await searched(indexOf("USA"), unknown)).toMatchObject({
      openings: [],
      passages: ["omitted"],
    });
    expect(await searched(indexOf("USA"), '("civil")')).toMatchObject({
      openings: ["section"],
      passages: ["omitted", "section"],
    });
  });

  test("a word finds its other forms in the language of the country searched", async () => {
    // No text holds the form asked for. Stems are a passage's, so only
    // passages answer.
    for (const [jurisdiction, query] of [
      ["CZE", "škodami"],
      ["SVK", "škodami"],
    ] as const) {
      expect(
        await searched(indexOf(jurisdiction), queryOf({ query, jurisdiction })),
      ).toMatchObject({
        openings: [],
        passages: Object.entries(VERSIONS)
          .filter(([, { country }]) => country === jurisdiction)
          .map(([name]) => name)
          .toSorted(),
      });
    }
    // No country is named, and only the Slovak stemmer takes "povinná" to the
    // stem of the Slovak text's "povinný"; the Czech text's "povinen" keeps
    // its own.
    expect(
      await searched(ALL_INDEXES, queryOf({ query: "zdravia povinná" })),
    ).toMatchObject({ openings: [], passages: ["slovak"] });
    // A word of the act's name and a word of its text, each inflected: the
    // passage holds both, through the stems of the title it carries.
    expect(
      await searched(ALL_INDEXES, queryOf({ query: "zdravia zákonníka" })),
    ).toMatchObject({ openings: [], passages: ["slovak"] });
    const [english] = queryOf({ query: "injuring", language: "en" }).split(
      " AND ",
    );
    expect(await searched(indexOf("USA"), english ?? "")).toMatchObject({
      openings: [],
      passages: ["section"],
    });
  });

  // timeout: creates an index and commits on a real engine.
  test(
    "a hit proves which copy replaced another, and the replaced one answers nothing",
    async () => {
      const indexId = `${unique}_replacement`;
      await createEngineIndex(configOf(indexId));
      const open = versionOf({
        ...CZECH,
        text: CZECH_TEXT,
        validFrom: "2014-01-01",
      });
      const ended: Version = {
        ...open,
        revision: createSafeId<"corpusIndexProjectionIntent">(),
        epoch: 2n,
        validTo: "2020-01-01",
      };
      // Newest first: delivery order says nothing about which copy is later.
      await ingestEngineDocuments(indexId, documentsOf(ended));
      await ingestEngineDocuments(indexId, documentsOf(open));

      const request = {
        query: "občanský zákoník",
        jurisdiction: "CZE",
      } satisfies Request;
      const hitsOf = async (query: string) =>
        (
          await client.search({
            observer: "unobserved",
            indexId,
            query,
            maxHits: MAX_HITS,
          })
        ).unwrap().hits;
      // The title's words reach each copy's opening and, through the title it
      // carries, its passage: every document of both copies.
      const documents = await hitsOf(queryOf(request));
      expect(
        documents
          .map(
            (hit) =>
              `${String(hit["projection_revision"])} ${String(hit[PASSAGE_KIND_FIELD])}`,
          )
          .toSorted(),
      ).toEqual(
        [open.revision, ended.revision]
          .flatMap((revision) => [
            `${revision} ${PASSAGE_KINDS.body}`,
            `${revision} ${PASSAGE_KINDS.opening}`,
          ])
          .toSorted(),
      );
      // A copy is whole with its opening and its passage; each copy is.
      expect(
        acceptedCorpusCopy({
          passages: documents.map((hit) => v.parse(COPY, hit)),
          erasedAtEpoch: null,
        }),
      ).toBe(ended.revision);
      expect(
        acceptedCorpusCopy({
          passages: documents
            .filter((hit) => hit[PASSAGE_KIND_FIELD] === PASSAGE_KINDS.opening)
            .map((hit) => v.parse(COPY, hit)),
          erasedAtEpoch: null,
        }),
      ).toBeNull();

      const pageOf = async (asOf: string | undefined) =>
        await readCorpusIndexSearchPage({
          observer: "unobserved",
          cluster: MANIFEST.cluster,
          indexId,
          query: queryOf({ ...request, asOf }),
          limit: 10,
          order: RELEVANCE_ORDER,
          parsedCursor: null,
          scanTransport: SCORED_SCAN_TRANSPORT,
          snippetFields: ["text"],
          projectionRevisionField: MANIFEST.projection.projectionRevisionField,
          hitSplitFields: corpusIndexHitSplitFields(MANIFEST),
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
            revisionById: new Map([[ended.documentId, ended.revision]]),
            ranked: selectAppliedCandidates(
              new Map([
                [
                  ended.documentId,
                  corpusAppliedProjection(MANIFEST, ended.revision),
                ],
              ]),
            ).map(({ id, score }) => ({
              id,
              score,
              lexicalScore: score,
              citationAuthority: 0,
            })),
          }),
        });
      expect((await pageOf(undefined)).pageRanked.map(({ id }) => id)).toEqual([
        ended.documentId,
      ]);
      // Only the replaced copy claims the day, and it is no longer applied.
      expect((await pageOf(TODAY)).pageRanked).toEqual([]);
    },
    ENGINE_TIMEOUT_MS,
  );

  // timeout: waits for the engine to merge three commits.
  test(
    "the engine takes the generation's settings as declared and merges a third small commit of an era",
    async () => {
      const config = configOf(`${unique}_settings`);
      await createEngineIndex(config);
      expect(
        (await client.attestIndexConfig(config, "unobserved")).unwrap(),
      ).toMatchObject({
        status: "matching",
      });
      for (const validFrom of ["2026-09-01", "2026-10-01", "2026-11-01"]) {
        await ingestEngineDocuments(
          config.index_id,
          documentsOf(versionOf({ ...CZECH, text: CZECH_TEXT, validFrom })),
        );
      }
      await waitForExternalState({
        description: `three commits of ${config.index_id} to merge`,
        intervalMs: POLL_MS,
        timeoutMs: MERGE_TIMEOUT_MS,
        // A commit writes an opening split and a passage split, and a merge
        // keeps to one partition: one split of each kind holds all three.
        read: async () => {
          const splits = await publishedEngineSplits(config.index_id);
          return (
            splits.length === 2 &&
            splits.every(({ num_docs }) => num_docs === 3)
          );
        },
      });
    },
    ENGINE_TIMEOUT_MS,
  );
});
