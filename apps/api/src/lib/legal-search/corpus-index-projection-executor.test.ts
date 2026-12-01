import { expect, test } from "bun:test";

import { compareCodeUnit } from "@stll/collation";
import { chunk as chunkItems } from "@stll/concurrency/chunk";

import { PayloadBudgetError } from "@/api/lib/compression";
import { CORPUS_INDEX_QUEUED_INGEST_TIMEOUT_MS } from "@/api/lib/legal-search/corpus-index-client";
import {
  CORPUS_PROJECTION_APPEND_MAX_REQUEST_BYTES,
  CORPUS_PROJECTION_APPEND_RECORD_ALLOWANCE_MS,
  CORPUS_PROJECTION_APPEND_START_MARGIN_MS,
} from "@/api/lib/legal-search/corpus-index-projection-engine";
import {
  advanceCorpusProjectionAppendTails,
  CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS,
  CORPUS_PROJECTION_APPEND_START_LEAD_MS,
  corpusProjectionAppendLeaseMs,
} from "@/api/lib/legal-search/corpus-index-projection-executor";
import { classifyCorpusProjectionPayloadReadFailure } from "@/api/lib/legal-search/corpus-index-projection-revision-block";
import {
  CORPUS_PROJECTION_LEASE_MAX_MS,
  CORPUS_PROJECTION_LEASE_MIN_MS,
} from "@/api/lib/legal-search/corpus-index-projection-store";
import { S3ObjectBudgetError } from "@/api/lib/s3";

test("payload budget failures block on the first read", () => {
  expect(
    classifyCorpusProjectionPayloadReadFailure(
      new PayloadBudgetError({ message: "payload too large" }),
    ),
  ).toEqual({
    kind: "revision_too_large",
    message: "projection payload exceeds the transfer or decode ceiling",
  });
});

test("whole-object transfer ceilings block on the first read", () => {
  expect(
    classifyCorpusProjectionPayloadReadFailure(
      new S3ObjectBudgetError({
        message: "object too large",
        key: "corpus/object.zst",
        declaredBytes: 2,
        maxBytes: 1,
      }),
    ),
  ).toEqual({
    kind: "revision_too_large",
    message: "projection payload exceeds the transfer or decode ceiling",
  });
});

test("transient payload failures remain retryable", () => {
  expect(
    classifyCorpusProjectionPayloadReadFailure(new Error("socket closed")),
  ).toEqual({
    kind: "payload_unavailable",
    message: "projection payload read failed before append",
  });
});

test("append tails coalesce serialized revisions across read windows", () => {
  const tails = new Map();
  const first = advanceCorpusProjectionAppendTails({
    tails,
    entries: [
      {
        indexId: "case_law_v5_cs_sk",
        ndjson: "cs-1",
        ndjsonBytes: 5,
        leaseExpiresAtMs: 300_000,
      },
    ],
    mode: "buffer",
    nowMs: 0,
    flushMarginMs: CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS,
  });
  expect(first.flush).toEqual([]);

  const second = advanceCorpusProjectionAppendTails({
    tails: first.tails,
    entries: [
      {
        indexId: "case_law_v5_cs_sk",
        ndjson: "cs-2",
        ndjsonBytes: 5,
        leaseExpiresAtMs: 300_000,
      },
    ],
    mode: "flush-all",
    nowMs: 1,
    flushMarginMs: CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS,
  });
  expect(second.flush.at(0)?.entries.map(({ ndjson }) => ndjson)).toEqual([
    "cs-1",
    "cs-2",
  ]);
  expect(second.flush.at(0)?.ndjsonBytes).toBe(10);
  expect(second.flush.at(0)?.earliestLeaseExpiresAtMs).toBe(300_000);
  expect(second.tails.size).toBe(0);
});

test("a revision capped at one request of its own flushes alone", () => {
  const result = advanceCorpusProjectionAppendTails({
    tails: new Map(),
    entries: [
      {
        indexId: "case_law_v5_cs_sk",
        ndjson: "single-1",
        ndjsonBytes: 8,
        leaseExpiresAtMs: 300_000,
        appendRequestCap: 1,
      },
      {
        indexId: "case_law_v5_cs_sk",
        ndjson: "single-2",
        ndjsonBytes: 8,
        leaseExpiresAtMs: 300_000,
        appendRequestCap: 1,
      },
    ],
    mode: "buffer",
    nowMs: 0,
    flushMarginMs: CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS,
  });
  expect(
    result.flush.map(({ entries }) => entries.map(({ ndjson }) => ndjson)),
  ).toEqual([["single-1"], ["single-2"]]);
  expect(result.tails.size).toBe(0);
});

/**
 * A failed shared append halves its revisions' caps instead of isolating
 * them, so the tails group revisions of one cap into requests of that size,
 * apart from revisions of other caps on the same index.
 */
test("revisions of one request cap travel together, apart from other caps", () => {
  const entry = (
    ndjson: string,
    appendRequestCap: 2 | 4 | 512,
  ): {
    indexId: string;
    ndjson: string;
    ndjsonBytes: number;
    leaseExpiresAtMs: number;
    appendRequestCap: 2 | 4 | 512;
  } => ({
    indexId: "case_law_v5_cs_sk",
    ndjson,
    ndjsonBytes: 8,
    leaseExpiresAtMs: 300_000,
    appendRequestCap,
  });
  const buffered = advanceCorpusProjectionAppendTails({
    tails: new Map(),
    entries: [
      entry("half-1", 2),
      entry("full-1", 512),
      entry("quarter-1", 4),
      entry("half-2", 2),
      entry("half-3", 2),
      entry("full-2", 512),
    ],
    mode: "buffer",
    nowMs: 0,
    flushMarginMs: CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS,
  });
  expect(
    buffered.flush.map(({ entries }) => entries.map(({ ndjson }) => ndjson)),
  ).toEqual([["half-1", "half-2"]]);
  expect(buffered.leaseMarginReached).toBe(false);
  const drained = advanceCorpusProjectionAppendTails({
    tails: buffered.tails,
    entries: [],
    mode: "flush-all",
    nowMs: 0,
    flushMarginMs: CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS,
  });
  expect(
    drained.flush
      .map(({ entries }) => entries.map(({ ndjson }) => ndjson))
      .toSorted(([left = ""], [right = ""]) => compareCodeUnit(left, right)),
  ).toEqual([["full-1", "full-2"], ["half-3"], ["quarter-1"]]);
});

test("append tails flush before their earliest lease deadline", () => {
  const result = advanceCorpusProjectionAppendTails({
    tails: new Map(),
    entries: [
      {
        indexId: "case_law_v5_cs_sk",
        ndjson: "cs-1",
        ndjsonBytes: 5,
        leaseExpiresAtMs: 1000,
      },
    ],
    mode: "buffer",
    nowMs: 999,
    flushMarginMs: CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS,
  });
  expect(result.flush).toHaveLength(1);
  expect(result.tails.size).toBe(0);
});

test("append tails flush before crossing the physical request budget", () => {
  const result = advanceCorpusProjectionAppendTails({
    tails: new Map(),
    entries: [
      {
        indexId: "case_law_v5_cs_sk",
        ndjson: "cs-1",
        ndjsonBytes: CORPUS_PROJECTION_APPEND_MAX_REQUEST_BYTES - 1,
        leaseExpiresAtMs: 300_000,
      },
      {
        indexId: "case_law_v5_cs_sk",
        ndjson: "cs-2",
        ndjsonBytes: 2,
        leaseExpiresAtMs: 300_000,
      },
    ],
    mode: "buffer",
    nowMs: 0,
    flushMarginMs: CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS,
  });
  expect(result.flush).toHaveLength(1);
  expect(result.flush.at(0)?.entries.map(({ ndjson }) => ndjson)).toEqual([
    "cs-1",
  ]);
  expect(
    [...result.tails.values()].map(({ entries }) =>
      entries.map(({ ndjson }) => ndjson),
    ),
  ).toEqual([["cs-2"]]);
});

test("a multipart revision flushes alone, ordinary revisions keep buffering", () => {
  const entries = [
    {
      indexId: "legislation_v2_cze",
      ndjson: "first",
      ndjsonBytes: 5,
      leaseExpiresAtMs: 300_000,
      parts: ["first"],
    },
    {
      indexId: "legislation_v2_cze",
      ndjson: "multipart-first",
      ndjsonBytes: 15,
      leaseExpiresAtMs: 300_000,
      parts: ["multipart-first", "multipart-second"],
    },
    {
      indexId: "legislation_v2_cze",
      ndjson: "last",
      ndjsonBytes: 4,
      leaseExpiresAtMs: 300_000,
      parts: ["last"],
    },
  ];
  const advanced = advanceCorpusProjectionAppendTails({
    tails: new Map(),
    entries,
    mode: "buffer",
    nowMs: 0,
    flushMarginMs: CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS,
  });
  expect(
    advanced.flush.map(({ entries: requestEntries }) =>
      requestEntries.map(({ ndjson }) => ndjson),
    ),
  ).toEqual([["multipart-first"]]);
  expect(
    [...advanced.tails.values()].map(({ entries: tailEntries }) =>
      tailEntries.map(({ ndjson }) => ndjson),
    ),
  ).toEqual([["first", "last"]]);
});

/**
 * The payload pool hands revisions to the tails one at a time, where the read
 * window handed over up to a window at once. Every physical index has to see
 * the same revisions, in the same order, packed into the same requests: the
 * appended bytes are the contract, and batching is not part of it.
 */
test("append requests do not depend on how many revisions arrive at once", () => {
  const entryBytes = Math.floor(CORPUS_PROJECTION_APPEND_MAX_REQUEST_BYTES / 4);
  const entries = Array.from({ length: 40 }, (_unused, index) => ({
    indexId: index % 3 === 0 ? "case_law_v5_cs_sk" : "case_law_v6_cs_sk",
    ndjson: `revision-${index}`,
    ndjsonBytes: entryBytes,
    leaseExpiresAtMs: 600_000,
  }));

  const requestsPerIndex = (batchSize: number): Map<string, string[][]> => {
    let tails = new Map<
      string,
      {
        indexId: string;
        entries: (typeof entries)[number][];
        ndjsonBytes: number;
        earliestLeaseExpiresAtMs: number;
      }
    >();
    const requests = new Map<string, string[][]>();
    const record = (
      flush: { indexId: string; entries: (typeof entries)[number][] }[],
    ): void => {
      for (const tail of flush) {
        const perIndex = requests.get(tail.indexId) ?? [];
        perIndex.push(tail.entries.map(({ ndjson }) => ndjson));
        requests.set(tail.indexId, perIndex);
      }
    };
    for (const itemBatch of chunkItems(entries, batchSize)) {
      const advanced = advanceCorpusProjectionAppendTails({
        tails,
        entries: itemBatch,
        mode: "buffer",
        nowMs: 0,
        flushMarginMs: CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS,
      });
      tails = advanced.tails;
      record(advanced.flush);
    }
    record(
      advanceCorpusProjectionAppendTails({
        tails,
        entries: [],
        mode: "flush-all",
        nowMs: 0,
        flushMarginMs: CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS,
      }).flush,
    );
    return requests;
  };

  const streamed = requestsPerIndex(1);
  expect(streamed.size).toBe(2);
  expect([...streamed.values()].every((perIndex) => perIndex.length > 1)).toBe(
    true,
  );
  expect(streamed).toEqual(requestsPerIndex(32));
});

/**
 * The two reasons a tail flushes are not interchangeable to the caller. A cap
 * is a property of the tail, so the next one fills from empty. The margin is a
 * property of the clock: it stays true, so a caller that keeps buffering past
 * it flushes on every later call, one revision at a time.
 */
test("a cap-led flush and a margin-led flush are told apart", () => {
  const entry = (ndjson: string, leaseExpiresAtMs: number) => ({
    indexId: "case_law_v5_cs_sk",
    ndjson,
    ndjsonBytes: CORPUS_PROJECTION_APPEND_MAX_REQUEST_BYTES,
    leaseExpiresAtMs,
  });

  const capLed = advanceCorpusProjectionAppendTails({
    tails: new Map(),
    entries: [entry("first", 600_000), entry("second", 600_000)],
    mode: "buffer",
    nowMs: 0,
    flushMarginMs: CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS,
  });
  expect(capLed.flush).toHaveLength(1);
  expect(capLed.leaseMarginReached).toBe(false);

  const marginLed = advanceCorpusProjectionAppendTails({
    tails: new Map(),
    entries: [entry("first", 1000)],
    mode: "buffer",
    nowMs: 0,
    flushMarginMs: CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS,
  });
  expect(marginLed.flush).toHaveLength(1);
  expect(marginLed.leaseMarginReached).toBe(true);

  // The final drain is the caller ending the cycle, not the clock forcing it.
  expect(
    advanceCorpusProjectionAppendTails({
      tails: marginLed.tails,
      entries: [entry("third", 600_000)],
      mode: "flush-all",
      nowMs: 0,
      flushMarginMs: CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS,
    }).leaseMarginReached,
  ).toBe(false);
});

/**
 * The expired-lease sweep reclaims an `append_started` row once its lease
 * passes, so an append may only start while its lease outlasts everything this
 * process still does for it: the queued ingest, refusal retries included, and
 * the transaction that records the acceptance. A queued request holds no
 * commit wait, so no generation's commit window enters the margin. A lease
 * that covers the ingest but not the record behind it must stop buffering, and
 * the longest lease must not.
 */
test("an append starts only with lease left for its whole ingest and its record", () => {
  expect(CORPUS_PROJECTION_APPEND_START_MARGIN_MS).toBeGreaterThan(
    CORPUS_INDEX_QUEUED_INGEST_TIMEOUT_MS +
      CORPUS_PROJECTION_APPEND_RECORD_ALLOWANCE_MS,
  );
  expect(CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS).toBe(
    CORPUS_PROJECTION_APPEND_START_MARGIN_MS +
      CORPUS_PROJECTION_APPEND_START_LEAD_MS,
  );
  expect(CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS).toBeLessThan(
    CORPUS_PROJECTION_LEASE_MAX_MS - CORPUS_PROJECTION_LEASE_MIN_MS,
  );

  const advance = (leaseExpiresAtMs: number) =>
    advanceCorpusProjectionAppendTails({
      tails: new Map(),
      entries: [
        {
          indexId: "case_law_v5_cs_sk",
          ndjson: "only",
          ndjsonBytes: 1,
          leaseExpiresAtMs,
        },
      ],
      mode: "buffer",
      nowMs: 0,
      flushMarginMs: CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS,
    }).leaseMarginReached;

  expect(advance(CORPUS_INDEX_QUEUED_INGEST_TIMEOUT_MS)).toBe(true);
  expect(advance(CORPUS_PROJECTION_APPEND_START_MARGIN_MS)).toBe(true);
  expect(advance(CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS)).toBe(true);
  expect(advance(CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS + 1)).toBe(false);
  expect(advance(CORPUS_PROJECTION_LEASE_MAX_MS)).toBe(false);
});

/**
 * A cycle's lease is the flush margin plus a fill window, so no cycle can be
 * reserved already inside the margin: that state appended one revision per
 * request. Even the shortest fill window leaves a positive window under the
 * store's longest lease, and the lease always outlasts the ingest it covers.
 */
test("an append lease leaves a fill window beyond the flush margin", () => {
  for (const fillWindowMs of [
    CORPUS_PROJECTION_LEASE_MIN_MS,
    5 * 60_000,
    CORPUS_PROJECTION_LEASE_MAX_MS,
  ]) {
    const leaseMs = corpusProjectionAppendLeaseMs(fillWindowMs);
    const fillMs = leaseMs - CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS;
    expect(fillMs).toBeGreaterThanOrEqual(
      Math.min(
        fillWindowMs,
        CORPUS_PROJECTION_LEASE_MAX_MS -
          CORPUS_PROJECTION_APPEND_FLUSH_MARGIN_MS,
      ),
    );
    expect(fillMs).toBeGreaterThanOrEqual(CORPUS_PROJECTION_LEASE_MIN_MS);
    expect(leaseMs).toBeGreaterThan(CORPUS_INDEX_QUEUED_INGEST_TIMEOUT_MS);
    expect(leaseMs).toBeLessThanOrEqual(CORPUS_PROJECTION_LEASE_MAX_MS);
  }
  expect(() =>
    corpusProjectionAppendLeaseMs(CORPUS_PROJECTION_LEASE_MIN_MS - 1),
  ).toThrow("fill window");
});
