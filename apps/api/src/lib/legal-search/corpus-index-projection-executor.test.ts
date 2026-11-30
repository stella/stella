import { Result } from "better-result";
import { expect, test } from "bun:test";

import { compareCodeUnit } from "@stll/collation";
import { chunk as chunkItems } from "@stll/concurrency/chunk";

import { PayloadBudgetError } from "@/api/lib/compression";
import { corpusIndexCommittedIngestTimeoutMs } from "@/api/lib/legal-search/corpus-index-client";
import { CORPUS_INDEX_MANIFESTS } from "@/api/lib/legal-search/corpus-index-manifest";
import {
  CORPUS_PROJECTION_APPEND_COMMIT_MODE,
  CORPUS_PROJECTION_APPEND_MAX_REQUEST_BYTES,
  corpusProjectionAppendStartMarginMs,
} from "@/api/lib/legal-search/corpus-index-projection-engine";
import {
  advanceCorpusProjectionAppendTails,
  CORPUS_PROJECTION_APPEND_START_LEAD_MS,
  corpusProjectionAppendFlushMarginMs,
  corpusProjectionAppendLeaseMs,
  ingestCorpusProjectionRequest,
} from "@/api/lib/legal-search/corpus-index-projection-executor";
import { classifyCorpusProjectionPayloadReadFailure } from "@/api/lib/legal-search/corpus-index-projection-revision-block";
import {
  CORPUS_PROJECTION_LEASE_MAX_MS,
  CORPUS_PROJECTION_LEASE_MIN_MS,
} from "@/api/lib/legal-search/corpus-index-projection-store";
import { S3ObjectBudgetError } from "@/api/lib/s3";
import { committedIngest } from "@/api/tests/helpers/corpus-index-ingest-outcome";

const V5_FLUSH_MARGIN_MS = corpusProjectionAppendFlushMarginMs(
  CORPUS_INDEX_MANIFESTS.case_law_v5,
);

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
    flushMarginMs: V5_FLUSH_MARGIN_MS,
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
    flushMarginMs: V5_FLUSH_MARGIN_MS,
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
    flushMarginMs: V5_FLUSH_MARGIN_MS,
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
    flushMarginMs: V5_FLUSH_MARGIN_MS,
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
    flushMarginMs: V5_FLUSH_MARGIN_MS,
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
    flushMarginMs: V5_FLUSH_MARGIN_MS,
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
    flushMarginMs: V5_FLUSH_MARGIN_MS,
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
    flushMarginMs: V5_FLUSH_MARGIN_MS,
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

test("all coordinator modes wait for publication, including serving catch-up", async () => {
  const calls: string[] = [];
  const client = {
    ingestCommittedBatch: async () => {
      calls.push(CORPUS_PROJECTION_APPEND_COMMIT_MODE.published);
      return committedIngest();
    },
    ingestQueuedBatch: async () => {
      calls.push(CORPUS_PROJECTION_APPEND_COMMIT_MODE.queued);
      return Result.ok(undefined);
    },
  };

  for (const commitMode of Object.values(
    CORPUS_PROJECTION_APPEND_COMMIT_MODE,
  )) {
    expect(
      (
        await ingestCorpusProjectionRequest(client, {
          commitMode,
          manifest: CORPUS_INDEX_MANIFESTS.case_law_v5,
          indexId: "case_law_v5_cs_sk",
          ndjson: '{"document_id":"a"}',
        })
      ).type,
    ).toBe("committed");
  }

  expect(calls).toEqual([
    CORPUS_PROJECTION_APPEND_COMMIT_MODE.published,
    CORPUS_PROJECTION_APPEND_COMMIT_MODE.published,
  ]);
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
        flushMarginMs: V5_FLUSH_MARGIN_MS,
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
        flushMarginMs: V5_FLUSH_MARGIN_MS,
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
    flushMarginMs: V5_FLUSH_MARGIN_MS,
  });
  expect(capLed.flush).toHaveLength(1);
  expect(capLed.leaseMarginReached).toBe(false);

  const marginLed = advanceCorpusProjectionAppendTails({
    tails: new Map(),
    entries: [entry("first", 1000)],
    mode: "buffer",
    nowMs: 0,
    flushMarginMs: V5_FLUSH_MARGIN_MS,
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
      flushMarginMs: V5_FLUSH_MARGIN_MS,
    }).leaseMarginReached,
  ).toBe(false);
});

/**
 * The expired-lease sweep reclaims an `append_started` row once its lease
 * passes, so an append may only start while its lease outlasts the ingest it
 * is about to send. That ingest waits for the generation's own commit window,
 * so the margin follows it: a lease that covers the ingest budget but not the
 * confirmation behind it must stop buffering, and the longest lease must not.
 */
test("an append starts only with lease left for its whole ingest", () => {
  for (const manifest of Object.values(CORPUS_INDEX_MANIFESTS)) {
    const ingestTimeoutMs = corpusIndexCommittedIngestTimeoutMs(
      manifest.engine.indexConfig.indexing_settings.commit_timeout_secs,
    );
    const marginMs = corpusProjectionAppendStartMarginMs(manifest);
    const flushMarginMs = corpusProjectionAppendFlushMarginMs(manifest);
    expect(marginMs).toBeGreaterThan(ingestTimeoutMs);
    expect(flushMarginMs).toBe(
      marginMs + CORPUS_PROJECTION_APPEND_START_LEAD_MS,
    );
    expect(flushMarginMs).toBeLessThan(
      CORPUS_PROJECTION_LEASE_MAX_MS - CORPUS_PROJECTION_LEASE_MIN_MS,
    );

    const advance = (leaseExpiresAtMs: number) =>
      advanceCorpusProjectionAppendTails({
        tails: new Map(),
        entries: [
          {
            indexId: `${manifest.generation}_cze`,
            ndjson: "only",
            ndjsonBytes: 1,
            leaseExpiresAtMs,
          },
        ],
        mode: "buffer",
        nowMs: 0,
        flushMarginMs,
      }).leaseMarginReached;

    expect(advance(ingestTimeoutMs)).toBe(true);
    expect(advance(marginMs)).toBe(true);
    expect(advance(flushMarginMs)).toBe(true);
    expect(advance(flushMarginMs + 1)).toBe(false);
    expect(advance(CORPUS_PROJECTION_LEASE_MAX_MS)).toBe(false);
  }
  // The longer commit window of v8 needs a longer lease than v7 to append at all.
  expect(
    corpusProjectionAppendStartMarginMs(CORPUS_INDEX_MANIFESTS.case_law_v8),
  ).toBeGreaterThan(
    corpusProjectionAppendStartMarginMs(CORPUS_INDEX_MANIFESTS.case_law_v7),
  );
});

test("the append start margin covers the ingest budget, census and margin", () => {
  for (const manifest of Object.values(CORPUS_INDEX_MANIFESTS)) {
    // wait_for budget (commit window + 60 s upload), four 10 s census
    // aggregates for a full 512-revision request, and the 5 s margin.
    expect(corpusProjectionAppendStartMarginMs(manifest)).toBe(
      manifest.engine.indexConfig.indexing_settings.commit_timeout_secs * 1000 +
        60_000 +
        4 * 10_000 +
        5000,
    );
  }
});

/**
 * A cycle's lease is its generation's flush margin plus a fill window, so no
 * generation can be reserved already inside its margin: that state appended
 * one revision per request for every long commit window. Even the shortest
 * fill window leaves a positive window under the store's longest lease, and
 * the lease always outlasts the ingest it covers.
 */
test("every generation's append lease leaves a fill window beyond its margin", () => {
  for (const manifest of Object.values(CORPUS_INDEX_MANIFESTS)) {
    const marginMs = corpusProjectionAppendFlushMarginMs(manifest);
    const ingestTimeoutMs = corpusIndexCommittedIngestTimeoutMs(
      manifest.engine.indexConfig.indexing_settings.commit_timeout_secs,
    );
    for (const fillWindowMs of [
      CORPUS_PROJECTION_LEASE_MIN_MS,
      5 * 60_000,
      CORPUS_PROJECTION_LEASE_MAX_MS,
    ]) {
      const leaseMs = corpusProjectionAppendLeaseMs({ manifest, fillWindowMs });
      expect(leaseMs - marginMs).toBeGreaterThanOrEqual(
        Math.min(fillWindowMs, CORPUS_PROJECTION_LEASE_MAX_MS - marginMs),
      );
      expect(leaseMs - marginMs).toBeGreaterThanOrEqual(
        CORPUS_PROJECTION_LEASE_MIN_MS,
      );
      expect(leaseMs).toBeGreaterThan(ingestTimeoutMs);
      expect(leaseMs).toBeLessThanOrEqual(CORPUS_PROJECTION_LEASE_MAX_MS);
    }
  }
  expect(() =>
    corpusProjectionAppendLeaseMs({
      manifest: CORPUS_INDEX_MANIFESTS.case_law_v7,
      fillWindowMs: CORPUS_PROJECTION_LEASE_MIN_MS - 1,
    }),
  ).toThrow("fill window");
});
