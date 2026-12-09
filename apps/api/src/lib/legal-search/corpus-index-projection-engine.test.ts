import { panic, Result } from "better-result";
import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";

import { toSafeId } from "@/api/lib/branded-types";
import { CORPUS_INDEX_ENGINE_INGEST_MAX_BYTES } from "@/api/lib/legal-search/corpus-index-client";
import {
  censusCorpusProjectionRevisions,
  CORPUS_PROJECTION_APPEND_MAX_REQUEST_BYTES,
  CORPUS_PROJECTION_APPEND_MAX_REVISION_BYTES,
  CORPUS_PROJECTION_APPEND_MAX_SINGLE_REVISION_BYTES,
  CORPUS_PROJECTION_DELETE_MAX_REVISIONS,
  CORPUS_PROJECTION_DELETE_TASK_MAX_REVISIONS,
  corpusProjectionDeleteTaskQuery,
  corpusProjectionRevisionsQuery,
  planCorpusProjectionAppendRequests,
  proveCorpusProjectionRevisionsPresent,
} from "@/api/lib/legal-search/corpus-index-projection-engine";
import { LIMITS } from "@/api/lib/limits";

const FIRST_REVISION = toSafeId<"corpusIndexProjectionIntent">(
  "0198e331-e578-7000-8000-000000000001",
);
const SECOND_REVISION = toSafeId<"corpusIndexProjectionIntent">(
  "0198e331-e578-7000-8000-000000000002",
);

test("request budget stays below the single-revision ingest cap", () => {
  expect(CORPUS_PROJECTION_APPEND_MAX_SINGLE_REVISION_BYTES).toBe(
    CORPUS_INDEX_ENGINE_INGEST_MAX_BYTES - 512 * 1024,
  );
  expect(LIMITS.corpusIndexIngestMaxBytes).toBeLessThanOrEqual(
    CORPUS_PROJECTION_APPEND_MAX_SINGLE_REVISION_BYTES,
  );
});

const largeRevisionEntry = (revision: typeof FIRST_REVISION) => ({
  revision,
  documents: Array.from({ length: 12 }, (_, seq) => ({
    document_id: `0198e331-e578-7000-8000-${String(seq + 10).padStart(12, "0")}`,
    projection_revision: revision,
    seq,
    text: "x".repeat(1_000_000),
  })),
});

test("projection deletes select exact unique append attempts", () => {
  expect(
    corpusProjectionRevisionsQuery([FIRST_REVISION, SECOND_REVISION]),
  ).toBe(
    `projection_revision:"${FIRST_REVISION}" OR projection_revision:"${SECOND_REVISION}"`,
  );
  expect(() =>
    corpusProjectionRevisionsQuery([
      toSafeId<"corpusIndexProjectionIntent">('bad" OR document_id:"all'),
    ]),
  ).toThrow("invalid corpus projection revision");
  expect(() => corpusProjectionRevisionsQuery([])).toThrow(
    `requires 1-${CORPUS_PROJECTION_DELETE_MAX_REVISIONS} revisions`,
  );
});

test("one delete task names up to a whole task's revisions, a read a chunk of them", () => {
  const revisions = Array.from(
    { length: CORPUS_PROJECTION_DELETE_TASK_MAX_REVISIONS + 1 },
    (_, index) =>
      toSafeId<"corpusIndexProjectionIntent">(
        `0198e331-e578-7000-8000-${index.toString(16).padStart(12, "0")}`,
      ),
  );
  const whole = revisions.slice(0, CORPUS_PROJECTION_DELETE_TASK_MAX_REVISIONS);
  expect(corpusProjectionDeleteTaskQuery(whole).split(" OR ")).toHaveLength(
    CORPUS_PROJECTION_DELETE_TASK_MAX_REVISIONS,
  );
  expect(() => corpusProjectionDeleteTaskQuery(revisions)).toThrow(
    `requires 1-${CORPUS_PROJECTION_DELETE_TASK_MAX_REVISIONS} revisions`,
  );
  expect(() => corpusProjectionRevisionsQuery(whole)).toThrow(
    `requires 1-${CORPUS_PROJECTION_DELETE_MAX_REVISIONS} revisions`,
  );
});

test("revision census reports exact present and missing attempts", async () => {
  const result = await censusCorpusProjectionRevisions({
    client: {
      aggregate: async ({ aggs, ...input }) => {
        expect(input).toMatchObject({
          indexId: "case_law_v5_cs_sk",
          query: `projection_revision:"${FIRST_REVISION}" OR projection_revision:"${SECOND_REVISION}"`,
        });
        expect(aggs).toEqual({
          projection_revisions: {
            terms: {
              field: "projection_revision",
              order: { _key: "asc" },
              shard_size: 2,
              show_term_doc_count_error: true,
              size: 2,
            },
          },
        });
        return Result.ok({
          projection_revisions: {
            buckets: [{ key: FIRST_REVISION, doc_count: 4 }],
            doc_count_error_upper_bound: 0,
            sum_other_doc_count: 0,
          },
        });
      },
    },
    indexId: "case_law_v5_cs_sk",
    revisions: [FIRST_REVISION, SECOND_REVISION],
  });

  expect(result).toEqual(
    Result.ok({
      present: [{ revision: FIRST_REVISION, documentCount: 4 }],
      missing: [SECOND_REVISION],
    }),
  );
});

test("revision census fails closed on approximate buckets", async () => {
  const result = await censusCorpusProjectionRevisions({
    client: {
      aggregate: async () =>
        Result.ok({
          projection_revisions: {
            buckets: [{ key: FIRST_REVISION, doc_count: 1 }],
            doc_count_error_upper_bound: 1,
            sum_other_doc_count: 0,
          },
        }),
    },
    indexId: "case_law_v5_cs_sk",
    revisions: [FIRST_REVISION],
  });

  expect(result.isErr()).toBe(true);
  if (result.isErr()) {
    expect(result.error.message).toContain("approximate");
  }
});

const censusOf = (buckets: readonly { key: string; doc_count: number }[]) => ({
  aggregate: async () =>
    Result.ok({
      projection_revisions: {
        buckets,
        doc_count_error_upper_bound: 0,
        sum_other_doc_count: 0,
      },
    }),
});

test("presence is proven per revision only when it counts exactly what it wrote", async () => {
  const expected = [
    { revision: FIRST_REVISION, documentCount: 3 },
    { revision: SECOND_REVISION, documentCount: 2 },
  ];
  const proven = await proveCorpusProjectionRevisionsPresent({
    client: censusOf([
      { key: FIRST_REVISION, doc_count: 3 },
      { key: SECOND_REVISION, doc_count: 2 },
    ]),
    indexId: "case_law_v5_cs_sk",
    expected,
  });
  const census = proven.isOk()
    ? proven.value
    : panic("Expected an exact census to prove presence");
  expect(census.unproven).toEqual([]);
  expect(
    census.proofs.map(({ indexId, revision, documentCount }) => ({
      indexId,
      revision,
      documentCount,
    })),
  ).toEqual(
    expected.map((presence) => ({
      indexId: "case_law_v5_cs_sk",
      ...presence,
    })),
  );

  for (const [label, buckets, observedDocumentCount] of [
    ["absent", [{ key: FIRST_REVISION, doc_count: 3 }], 0],
    [
      "partial",
      [
        { key: FIRST_REVISION, doc_count: 3 },
        { key: SECOND_REVISION, doc_count: 1 },
      ],
      1,
    ],
    [
      "excess",
      [
        { key: FIRST_REVISION, doc_count: 3 },
        { key: SECOND_REVISION, doc_count: 3 },
      ],
      3,
    ],
  ] as const) {
    const partial = await proveCorpusProjectionRevisionsPresent({
      client: censusOf(buckets),
      indexId: "case_law_v5_cs_sk",
      expected,
    });
    const outcome = partial.isOk()
      ? partial.value
      : panic(`Expected an exact ${label} census`);
    expect({
      label,
      proven: outcome.proofs.map(({ revision }) => revision),
      unproven: outcome.unproven,
    }).toEqual({
      label,
      proven: [FIRST_REVISION],
      unproven: [
        {
          revision: SECOND_REVISION,
          expectedDocumentCount: 2,
          observedDocumentCount,
        },
      ],
    });
  }
});

test("an approximate census proves nothing", async () => {
  const result = await proveCorpusProjectionRevisionsPresent({
    client: {
      aggregate: async () =>
        Result.ok({
          projection_revisions: {
            buckets: [{ key: FIRST_REVISION, doc_count: 1 }],
            doc_count_error_upper_bound: 0,
            sum_other_doc_count: 1,
          },
        }),
    },
    indexId: "case_law_v5_cs_sk",
    expected: [{ revision: FIRST_REVISION, documentCount: 1 }],
  });

  expect(result.isErr()).toBe(true);
});

test("append requests preserve row boundaries and exact revision ownership", () => {
  const planned = planCorpusProjectionAppendRequests([
    {
      revision: FIRST_REVISION,
      documents: [
        {
          document_id: "0198e331-e578-7000-8000-000000000011",
          projection_revision: FIRST_REVISION,
        },
        {
          document_id: "0198e331-e578-7000-8000-000000000011",
          projection_revision: FIRST_REVISION,
        },
      ],
    },
    {
      revision: SECOND_REVISION,
      documents: [
        {
          document_id: "0198e331-e578-7000-8000-000000000012",
          projection_revision: SECOND_REVISION,
        },
      ],
    },
  ]);

  const requests = planned.isOk() ? planned.value : [];
  expect(planned.isOk()).toBe(true);
  expect(requests).toHaveLength(1);
  expect(requests.at(0)?.ndjson.split("\n")).toHaveLength(3);
  expect(requests.at(0)?.entries.map(({ revision }) => revision)).toEqual([
    FIRST_REVISION,
    SECOND_REVISION,
  ]);
});

test("append requests are byte-planned before any external effect", () => {
  const largeText = "x".repeat(
    Math.floor(LIMITS.corpusIndexIngestMaxBytes * 0.6),
  );
  const planned = planCorpusProjectionAppendRequests([
    {
      revision: FIRST_REVISION,
      documents: [
        {
          document_id: "0198e331-e578-7000-8000-000000000011",
          projection_revision: FIRST_REVISION,
          text: largeText,
        },
      ],
    },
    {
      revision: SECOND_REVISION,
      documents: [
        {
          document_id: "0198e331-e578-7000-8000-000000000012",
          projection_revision: SECOND_REVISION,
          text: largeText,
        },
      ],
    },
  ]);

  expect(planned.isOk()).toBe(true);
  if (planned.isOk()) {
    expect(
      planned.value.map(({ entries }) =>
        entries.map(({ revision }) => revision),
      ),
    ).toEqual([[FIRST_REVISION], [SECOND_REVISION]]);
  }
});

test("single-document cap admits exactly 9.5 MiB and rejects the next byte", () => {
  const base = {
    document_id: "0198e331-e578-7000-8000-000000000011",
    projection_revision: FIRST_REVISION,
    text: "",
  };
  const overhead = Buffer.byteLength(JSON.stringify(base), "utf-8");
  const text = "x".repeat(
    CORPUS_PROJECTION_APPEND_MAX_SINGLE_REVISION_BYTES - overhead,
  );
  const atCap = planCorpusProjectionAppendRequests([
    {
      revision: FIRST_REVISION,
      documents: [{ ...base, text }],
    },
  ]);
  expect(atCap.isOk()).toBe(true);
  if (atCap.isOk()) {
    expect(atCap.value).toHaveLength(1);
    expect(Buffer.byteLength(atCap.value[0]?.ndjson ?? "", "utf-8")).toBe(
      CORPUS_PROJECTION_APPEND_MAX_SINGLE_REVISION_BYTES,
    );
  }
  const overCap = planCorpusProjectionAppendRequests([
    {
      revision: FIRST_REVISION,
      documents: [{ ...base, text: `${text}x` }],
    },
  ]);
  expect(overCap.isErr()).toBe(true);
  if (overCap.isErr()) {
    expect(overCap.error.code).toBe("revision_too_large");
  }
});

test("multi-document requests stay within 8 MiB around a large singleton", () => {
  const documents = [
    {
      document_id: "0198e331-e578-7000-8000-000000000011",
      projection_revision: FIRST_REVISION,
      text: "x".repeat(LIMITS.corpusIndexIngestMaxBytes),
    },
    {
      document_id: "0198e331-e578-7000-8000-000000000012",
      projection_revision: FIRST_REVISION,
      text: "small",
    },
  ];
  const planned = planCorpusProjectionAppendRequests([
    { revision: FIRST_REVISION, documents },
  ]);
  expect(planned.isOk()).toBe(true);
  if (planned.isOk()) {
    expect(planned.value).toHaveLength(2);
    expect(
      Buffer.byteLength(planned.value[0]?.ndjson ?? "", "utf-8"),
    ).toBeGreaterThan(CORPUS_PROJECTION_APPEND_MAX_REQUEST_BYTES);
    expect(
      Buffer.byteLength(planned.value[1]?.ndjson ?? "", "utf-8"),
    ).toBeLessThanOrEqual(CORPUS_PROJECTION_APPEND_MAX_REQUEST_BYTES);
  }
});

test("one revision is split into requests under both byte ceilings", () => {
  const entry = largeRevisionEntry(FIRST_REVISION);
  const planned = planCorpusProjectionAppendRequests([entry]);

  expect(planned.isOk()).toBe(true);
  if (planned.isOk()) {
    expect(planned.value.length).toBeGreaterThan(1);
    const requestBytes = planned.value.map(({ ndjson }) =>
      Buffer.byteLength(ndjson, "utf-8"),
    );
    expect(
      requestBytes.every(
        (bytes) => bytes <= CORPUS_PROJECTION_APPEND_MAX_REQUEST_BYTES,
      ),
    ).toBe(true);
    const revisionBytes = entry.documents.reduce(
      (total, document) =>
        total + Buffer.byteLength(JSON.stringify(document), "utf-8") + 1,
      0,
    );
    expect(revisionBytes).toBeGreaterThan(
      CORPUS_PROJECTION_APPEND_MAX_SINGLE_REVISION_BYTES,
    );
    expect(revisionBytes).toBeLessThanOrEqual(
      CORPUS_PROJECTION_APPEND_MAX_REVISION_BYTES,
    );
    expect(
      planned.value.flatMap(({ entries }) =>
        entries.map(({ revision }) => revision),
      ),
    ).toEqual(
      Array.from({ length: planned.value.length }, () => FIRST_REVISION),
    );
    expect(
      planned.value.flatMap(({ ndjson }) =>
        ndjson.split("\n").map((line) => {
          const doc: { seq: unknown } = JSON.parse(line);
          return doc.seq;
        }),
      ),
    ).toEqual(entry.documents.map(({ seq }) => seq));
  }
});

test("append planning rejects a document carrying another attempt revision", () => {
  const result = planCorpusProjectionAppendRequests([
    {
      revision: FIRST_REVISION,
      documents: [
        {
          document_id: "0198e331-e578-7000-8000-000000000011",
          projection_revision: SECOND_REVISION,
        },
      ],
    },
  ]);

  expect(result.isErr()).toBe(true);
  if (result.isErr()) {
    expect(result.error.message).toContain("does not belong to revision");
    expect(result.error.code).toBe("invalid_document");
    expect(result.error.stage).toBe("validation");
    expect(result.error.unattemptedRevisions).toEqual([FIRST_REVISION]);
  }
});
