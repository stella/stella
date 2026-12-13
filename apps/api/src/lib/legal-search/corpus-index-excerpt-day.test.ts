import { panic } from "better-result";
import { afterEach, describe, expect, test } from "bun:test";

import { createCorpusHitDispositionCounter } from "@/api/lib/legal-search/corpus-hit-telemetry";
import { DECISION_TIMESTAMP_FIELD } from "@/api/lib/legal-search/corpus-index-config";
import {
  CORPUS_INDEX_MANIFESTS,
  type CorpusIndexHitSplitFields,
  corpusIndexHitSplitFields,
} from "@/api/lib/legal-search/corpus-index-manifest";
import { readCorpusIndexSearchPage } from "@/api/lib/legal-search/corpus-index-pagination";
import { corpusAppliedProjection } from "@/api/lib/legal-search/corpus-index-revision-clause";
import { RELEVANCE_ORDER } from "@/api/lib/legal-search/corpus-search-order";
import { testRevisionOf } from "@/api/tests/helpers/corpus-projection-revisions";
import { createTestFetch } from "@/api/tests/helpers/test-fetch";

const MANIFEST = CORPUS_INDEX_MANIFESTS.case_law_v13;
const DAY_SECONDS = 86_400;

const testFetchState = createTestFetch();
const originalFetch = globalThis.fetch;
afterEach(() => {
  testFetchState.restore();
});

type Passage = {
  document_id: string;
  chunk_id: string;
  projection_revision: string;
  [DECISION_TIMESTAMP_FIELD]: string;
  passage_kind: "opening" | "body";
  text: string;
};

const passage = (
  documentId: string,
  copy: string,
  chunk: number,
  day: string,
): Passage => ({
  document_id: documentId,
  chunk_id: `${documentId}:${String(chunk)}`,
  projection_revision: testRevisionOf(copy),
  [DECISION_TIMESTAMP_FIELD]: `${day}T00:00:00Z`,
  passage_kind: chunk === 0 ? "opening" : "body",
  text: `${documentId} ${copy} passage ${String(chunk)}`,
});

const APPLIED_COPY = {
  corrected: "corrected-new",
  undated: "undated",
  old: "old",
  leap: "leap",
} as const;

/** Best first; a superseded copy ranks above the one Postgres applied. */
const PASSAGES = [
  passage("corrected", "corrected-old", 0, "1999-12-31"),
  passage("corrected", APPLIED_COPY.corrected, 0, "2001-01-01"),
  passage("corrected", APPLIED_COPY.corrected, 1, "2001-01-01"),
  passage("undated", APPLIED_COPY.undated, 0, "1800-01-01"),
  passage("old", APPLIED_COPY.old, 0, "1969-12-31"),
  passage("leap", APPLIED_COPY.leap, 0, "2024-02-29"),
] as const;

const DAY_OF_APPLIED = {
  corrected: "2001-01-01",
  undated: "1800-01-01",
  old: "1969-12-31",
  leap: "2024-02-29",
} as const satisfies Record<keyof typeof APPLIED_COPY, string>;

const DOCUMENT_IDS = ["corrected", "undated", "old", "leap"] as const;

const seconds = (value: string) => Date.parse(value) / 1000;

type ExcerptRequest = {
  query: string;
  range: { start: unknown; end: unknown };
};

type ReadFixtureOptions = {
  hitSplitFields: CorpusIndexHitSplitFields | null;
  scan: "native" | "scored" | "bm25" | "decisions";
  passages?: readonly Record<string, unknown>[];
};

/** An engine that filters excerpts on the named copy and the sent range. */
const readFixture = async ({
  hitSplitFields,
  scan,
  passages = PASSAGES,
}: ReadFixtureOptions) => {
  const excerptRequests: ExcerptRequest[] = [];
  const respond = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1],
  ): Promise<Response> => {
    const body: Record<string, unknown> =
      typeof init?.body === "string" ? JSON.parse(init.body) : {};
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname.includes("/_elastic/")) {
      const fields = (url.searchParams.get("_source_includes") ?? "").split(
        ",",
      );
      return Response.json({
        hits: {
          total: { value: passages.length, relation: "eq" },
          hits: passages.map((hit, index) => ({
            _source: Object.fromEntries(
              Object.entries(hit).filter(([name]) => fields.includes(name)),
            ),
            sort: [10 - index],
          })),
        },
      });
    }
    if (body["snippet_fields"] === undefined) {
      return Response.json({ num_hits: passages.length, hits: passages });
    }
    const query = String(body["query"]);
    const start = body["start_timestamp"];
    const end = body["end_timestamp"];
    excerptRequests.push({ query, range: { start, end } });
    const hits = PASSAGES.filter(
      (hit) =>
        query.includes(hit.projection_revision) &&
        (query.includes(`"${hit.chunk_id}"`) ||
          query.includes(`"${hit.document_id}"`)) &&
        (typeof start !== "number" ||
          seconds(hit[DECISION_TIMESTAMP_FIELD]) >= start) &&
        (typeof end !== "number" ||
          seconds(hit[DECISION_TIMESTAMP_FIELD]) < end),
    ).slice(0, Number(body["max_hits"]));
    return Response.json({
      num_hits: hits.length,
      hits,
      snippets: hits.map(({ text }) => ({ text: [text] })),
    });
  };
  testFetchState.set(
    Object.assign(respond, { preconnect: originalFetch.preconnect }),
  );
  const hitDispositions = createCorpusHitDispositionCounter();
  const page = await readCorpusIndexSearchPage({
    hitDispositions,
    observer: "unobserved",
    cluster: "q09",
    indexId: "excerpt-day-fixture",
    query: "passage",
    limit: 10,
    parsedCursor: null,
    scanTransport: { type: scan === "native" ? "native" : "scored" },
    rankingMode: scan === "bm25" ? "bm25-ratio" : "off",
    ...(scan === "decisions"
      ? { rankedScan: { query: { type: "dsl", query: { match_all: {} } } } }
      : {}),
    order: RELEVANCE_ORDER,
    snippetFields: ["text"],
    projectionRevisionField: "projection_revision",
    hitSplitFields,
    extractId: (hit) =>
      typeof hit["document_id"] === "string" ? hit["document_id"] : null,
    extractSnippet: (snippet) => {
      const text = snippet?.["text"];
      return Array.isArray(text) ? String(text.at(0)) : null;
    },
    unseenScoreUpperBound: () => 0,
    rankCandidates: async (_candidates, { selectAppliedCandidates }) => {
      const revisionById = new Map<string, ReturnType<typeof testRevisionOf>>(
        DOCUMENT_IDS.map((id) => [id, testRevisionOf(APPLIED_COPY[id])]),
      );
      return {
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
      };
    },
  });
  return { page, excerptRequests, hitDispositions };
};

const SPLIT_FIELDS =
  corpusIndexHitSplitFields(MANIFEST) ??
  panic("case_law_v13 stores its timestamp and passage kind");

test("only a generation that stores its timestamp and passage kind names them", () => {
  expect(
    Object.values(CORPUS_INDEX_MANIFESTS)
      .filter((manifest) => corpusIndexHitSplitFields(manifest) !== null)
      .map(({ generation }) => generation),
  ).toEqual(["case_law_v13"]);
  expect(SPLIT_FIELDS).toEqual({
    timestamp: DECISION_TIMESTAMP_FIELD,
    passageKind: "passage_kind",
  });
});

describe.each(["native", "scored", "bm25", "decisions"] as const)(
  "excerpts of a %s scan",
  (scan) => {
    test("are read one copy at a time, within the applied copy's own day", async () => {
      const bounded = await readFixture({
        hitSplitFields: SPLIT_FIELDS,
        scan,
      });
      const unbounded = await readFixture({ hitSplitFields: null, scan });

      expect(bounded.page.snippetById).toEqual(unbounded.page.snippetById);
      expect(bounded.page.snippetById.size).toBe(DOCUMENT_IDS.length);
      expect(bounded.page.snippetById.get("corrected")).toContain(
        APPLIED_COPY.corrected,
      );
      expect(bounded.excerptRequests).toHaveLength(DOCUMENT_IDS.length);
      expect(bounded.page.scan.highlightRounds).toBe(DOCUMENT_IDS.length);
      for (const id of DOCUMENT_IDS) {
        const own = bounded.excerptRequests.filter(({ query }) =>
          query.includes(testRevisionOf(APPLIED_COPY[id])),
        );
        const start = seconds(DAY_OF_APPLIED[id]);
        expect(own.map(({ range }) => range)).toEqual([
          { start, end: start + DAY_SECONDS },
        ]);
        // A scanned passage is read among its own kind. A decision ranking
        // scans opening passages and cuts its excerpts from any passage.
        expect(own.map(({ query }) => query.includes("passage_kind"))).toEqual([
          scan !== "decisions",
        ]);
      }
      // A generation that stores no timestamp sends what it sent before.
      expect(
        unbounded.excerptRequests.every(
          ({ query, range }) =>
            range.start === undefined &&
            range.end === undefined &&
            !query.includes("passage_kind"),
        ),
      ).toBe(true);
    });

    test("fall back to no bounds where a hit carries no timestamp, and drop a hit whose timestamp is unreadable", async () => {
      const { [DECISION_TIMESTAMP_FIELD]: _day, ...leap } = PASSAGES[5];
      const { page, excerptRequests, hitDispositions } = await readFixture({
        hitSplitFields: SPLIT_FIELDS,
        scan,
        passages: [
          { ...PASSAGES[4], [DECISION_TIMESTAMP_FIELD]: "not a date" },
          leap,
        ],
      });
      expect(page.pageRanked.map(({ id }) => id)).toEqual(["leap"]);
      expect(page.snippetById.has("leap")).toBe(true);
      expect(excerptRequests.map(({ range }) => range)).toEqual([
        { start: undefined, end: undefined },
      ]);
      expect(hitDispositions.snapshot().malformed).toBe(1);
    });
  },
);
