import { panic } from "better-result";
import { describe, expect, test } from "bun:test";

import type { Transaction } from "@/api/db/types";
import {
  corpusIndexShardPositionsFrom,
  type CorpusIndexShardPositionsRead,
} from "@/api/lib/legal-search/corpus-index-client";
import {
  type CorpusProjectionPublication,
  createCorpusProjectionPublicationLog,
  observeCorpusProjectionPublication,
} from "@/api/lib/legal-search/corpus-index-projection-publication";

const INDEX_ID = "case_law_v11_cs_sk";
/** A generation's publish delay in these tests: a 600 s commit window and its margin. */
const PUBLISH_DELAY_MS = 605_000;
const T0 = new Date("2026-11-30T12:00:00.000Z");
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);

const noTransaction = async <TResult>(
  _operation: (tx: Transaction) => Promise<TResult>,
): Promise<TResult> => panic("The test clock stands in for the database");

const positions = (
  shards: Record<string, { written?: number; published: number }>,
): CorpusIndexShardPositionsRead => ({
  type: "known",
  positions: {
    published: new Map(
      Object.entries(shards).map(([id, { published }]) => [id, published]),
    ),
    written: new Map(
      Object.entries(shards).flatMap(([id, { written }]) =>
        written === undefined ? [] : [[id, written] as const],
      ),
    ),
  },
});

/** Observe a sequence of engine readings at the given instants. */
const observeAll = async (
  readings: readonly {
    atSeconds: number;
    read: CorpusIndexShardPositionsRead;
  }[],
  log = createCorpusProjectionPublicationLog(),
  publishDelayMs = PUBLISH_DELAY_MS,
) => {
  // In order, against one log: each reading sees the ones before it.
  const observeFrom = async (
    index: number,
    results: readonly CorpusProjectionPublication[],
  ): Promise<CorpusProjectionPublication[]> => {
    const reading = readings.at(index);
    if (reading === undefined) {
      return [...results];
    }
    const observed = await observeCorpusProjectionPublication({
      runInTransaction: noTransaction,
      client: { readIngestShardPositions: async () => reading.read },
      log,
      indexId: INDEX_ID,
      publishDelayMs,
      testNow: at(reading.atSeconds),
    });
    return await observeFrom(index + 1, [...results, observed]);
  };
  return await observeFrom(0, []);
};

const throughSeconds = (
  publication: CorpusProjectionPublication | undefined,
) => {
  if (publication?.type !== "published_through") {
    return publication?.type;
  }
  const { through } = publication;
  // The latest whole second the evidence covers, as the instant it was dated.
  for (let seconds = 1000; seconds >= -1; seconds -= 1) {
    if (through.covers(at(seconds - 0.001))) {
      return seconds;
    }
  }
  return "none";
};

describe("publication evidence", () => {
  test("an engine that has published all it was written proves everything before the reading", async () => {
    const [first] = await observeAll([
      { atSeconds: 10, read: positions({ a: { written: 5, published: 5 } }) },
    ]);
    expect(throughSeconds(first)).toBe(10);
  });

  test("a lagging engine proves nothing until it publishes past an earlier reading, and then only up to that reading", async () => {
    const results = await observeAll([
      { atSeconds: 10, read: positions({ a: { written: 5, published: 2 } }) },
      { atSeconds: 20, read: positions({ a: { written: 9, published: 6 } }) },
    ]);
    expect(results.at(0)?.type).toBe("lagging");
    // Written 5 at the first reading, published 6 at the second: everything
    // accepted before the first reading is final, nothing later yet.
    expect(throughSeconds(results.at(1))).toBe(10);
  });

  test("a shard that is gone has published all it ever will", async () => {
    const results = await observeAll([
      { atSeconds: 10, read: positions({ a: { written: 5, published: 2 } }) },
      { atSeconds: 20, read: positions({}) },
    ]);
    expect(throughSeconds(results.at(1))).toBe(20);
  });

  test("positions that cannot be read prove nothing", async () => {
    const [first] = await observeAll([
      {
        atSeconds: 10,
        read: { type: "unknown", reason: "unreadable", message: "down" },
      },
    ]);
    expect(first).toEqual({ type: "unknown", reason: "unreadable" });
  });

  test("a written position that moved back proves nothing, and the readings that saw it higher are dropped", async () => {
    const log = createCorpusProjectionPublicationLog();
    const results = await observeAll(
      [
        { atSeconds: 10, read: positions({ a: { written: 9, published: 2 } }) },
        // The shard reads lower than it was: a restarted shard or an older
        // view of it.
        { atSeconds: 20, read: positions({ a: { written: 4, published: 3 } }) },
        // Published past the first reading's 9: had that reading been kept,
        // it would now prove everything before it final.
        {
          atSeconds: 30,
          read: positions({ a: { written: 12, published: 10 } }),
        },
      ],
      log,
    );
    expect(results.at(1)).toEqual({
      type: "unknown",
      reason: "position_regressed",
    });
    expect(results.at(2)?.type).toBe("lagging");
  });

  test("drains far faster than the commit window still keep a reading old enough to prove publication under continuous writes", async () => {
    // Two shards written every second, each publishing what it was written
    // 700 s earlier (a 600 s window plus the split's publication), on
    // different phases. A drain every two seconds for an hour.
    const lagSeconds = 700;
    const readings = Array.from({ length: 1800 }, (_, turn) => {
      const atSeconds = 2 * turn;
      const publishedBy = (phase: number) =>
        atSeconds < lagSeconds + phase ? -1 : atSeconds - lagSeconds - phase;
      return {
        atSeconds,
        read: positions({
          a: { written: atSeconds, published: publishedBy(0) },
          b: { written: atSeconds, published: publishedBy(250) },
        }),
      };
    });
    const log = createCorpusProjectionPublicationLog();
    const results = await observeAll(readings, log);
    const last = results.at(-1);
    expect(last?.type).toBe("published_through");
    const span = log.readings.get(INDEX_ID);
    expect(span?.overflowed).toBe(false);
    expect(span?.kept).toBeLessThanOrEqual(66);
    // Evidence trails by the slower shard's lag plus at most one spacing.
    expect(span?.throughAgeMs).toBeGreaterThanOrEqual(950_000);
    expect(span?.throughAgeMs).toBeLessThanOrEqual(
      950_000 + PUBLISH_DELAY_MS / 16 + 2000,
    );
    expect(span?.spanMs).toBeLessThanOrEqual(4 * PUBLISH_DELAY_MS);
  });

  test("a generation with a short commit window keeps readings as long as the floor, so absolute publication lag still finds one", async () => {
    // A 60 s window (publish delay 65 s), one shard publishing 400 s behind:
    // retention by the window alone would keep 260 s and stay lagging.
    const readings = Array.from({ length: 600 }, (_, turn) => {
      const atSeconds = 2 * turn;
      return {
        atSeconds,
        read: positions({
          a: {
            written: atSeconds,
            published: atSeconds < 400 ? -1 : atSeconds - 400,
          },
        }),
      };
    });
    const log = createCorpusProjectionPublicationLog();
    const results = await observeAll(readings, log, 65_000);
    expect(results.at(-1)?.type).toBe("published_through");
    expect(log.readings.get(INDEX_ID)?.throughAgeMs).toBeLessThanOrEqual(
      400_000 + 600_000 / 16 + 2000,
    );
  });

  test("an acceptance in the same millisecond as the reading is not covered", async () => {
    const [first] = await observeAll([{ atSeconds: 10, read: positions({}) }]);
    const through =
      first?.type === "published_through"
        ? first.through
        : panic("Expected publication evidence");
    expect(through.covers(at(10))).toBe(false);
    expect(through.covers(at(9.999))).toBe(true);
  });
});

describe("shard positions", () => {
  const listed = [
    { shard_id: "01", publish_position_inclusive: "00000000000000000004" },
    { shard_id: "02", publish_position_inclusive: "~eof" },
    { shard_id: "03", publish_position_inclusive: "" },
  ];
  const debug = {
    node: {
      ingester: {
        shards: {
          [`${INDEX_ID}:01ABC`]: [
            {
              shard_id: "01",
              replication_position_inclusive: "00000000000000000007",
            },
            { shard_id: "03", replication_position_inclusive: "" },
          ],
          "another_index:01ABC": [
            { shard_id: "09", replication_position_inclusive: "1" },
          ],
        },
      },
    },
  };

  test("read the listing's published and the ingesters' written positions of one index", () => {
    expect(
      corpusIndexShardPositionsFrom({ indexId: INDEX_ID, listed, debug }),
    ).toEqual({
      type: "known",
      positions: {
        published: new Map([
          ["01", 4],
          ["02", Number.POSITIVE_INFINITY],
          ["03", -1],
        ]),
        written: new Map([
          ["01", 7],
          ["03", -1],
        ]),
      },
    });
  });

  test("a listed shard still publishing that no ingester reported is unknown", () => {
    expect(
      corpusIndexShardPositionsFrom({
        indexId: INDEX_ID,
        listed,
        debug: { node: { ingester: { shards: {} } } },
      }).type,
    ).toBe("unknown");
  });

  test("a debug view that has written less than the listing published is an older view, so unknown", () => {
    expect(
      corpusIndexShardPositionsFrom({
        indexId: INDEX_ID,
        listed,
        debug: {
          node: {
            ingester: {
              shards: {
                [`${INDEX_ID}:01ABC`]: [
                  {
                    shard_id: "01",
                    replication_position_inclusive: "00000000000000000003",
                  },
                  { shard_id: "03", replication_position_inclusive: "" },
                ],
              },
            },
          },
        },
      }),
    ).toMatchObject({ type: "unknown", reason: "stale_debug" });
  });

  test("an answer of another shape is unknown, never empty", () => {
    expect(
      corpusIndexShardPositionsFrom({
        indexId: INDEX_ID,
        listed: { shards: listed },
        debug,
      }).type,
    ).toBe("unknown");
    expect(
      corpusIndexShardPositionsFrom({
        indexId: INDEX_ID,
        listed: [{ shard_id: "01", publish_position_inclusive: 4 }],
        debug,
      }).type,
    ).toBe("unknown");
  });
});
