import type { Transaction } from "@/api/db/types";
import type {
  CorpusIndexClient,
  CorpusIndexShardPositionsRead,
} from "@/api/lib/legal-search/corpus-index-client";
import {
  CORPUS_PROJECTION_PUBLICATION_UNOBSERVED,
  type CorpusProjectionPublication,
} from "@/api/lib/legal-search/corpus-index-projection-publication";
import {
  type CorpusProjectionProofTiming,
  readCorpusProjectionCensusStartTx,
} from "@/api/lib/legal-search/corpus-index-projection-store";

type ShardPositionsReader = CorpusIndexClient["readIngestShardPositions"];

/**
 * An engine whose every shard has published all it was written: whatever was
 * accepted before a reading is final.
 */
export const caughtUpShardPositions: ShardPositionsReader = async () => ({
  type: "known",
  positions: { published: new Map(), written: new Map() },
});

/**
 * An engine one shard of which has `behind` records written and not yet
 * published: nothing read from it is final.
 */
export const laggingShardPositions =
  (behind = 1): ShardPositionsReader =>
  async () => ({
    type: "known",
    positions: {
      published: new Map([["shard-0", 0]]),
      written: new Map([["shard-0", behind]]),
    },
  });

/** An engine whose positions cannot be read. */
export const unknownShardPositions: ShardPositionsReader =
  async (): Promise<CorpusIndexShardPositionsRead> => ({
    type: "unknown",
    reason: "unreadable",
    message: "positions unavailable in this test",
  });

/**
 * The timing a direct proof call takes: a census dated at `testNow` (or the
 * database clock) and the publication evidence the caller observed, none by
 * default.
 */
export const proofTimingAt = async (
  tx: Transaction,
  {
    testNow,
    publication = CORPUS_PROJECTION_PUBLICATION_UNOBSERVED,
  }: {
    testNow?: Date | undefined;
    publication?: CorpusProjectionPublication;
  } = {},
): Promise<CorpusProjectionProofTiming> => ({
  type: "after_barrier",
  censusStart: await readCorpusProjectionCensusStartTx(tx, { testNow }),
  publication,
});
