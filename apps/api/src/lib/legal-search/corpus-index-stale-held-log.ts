/**
 * The event a desired-state writer logs for the copies an erase-only route
 * keeps behind their canonical row. It lives apart from the writer's rules,
 * as the quarantine events do, so the rules stay free of the logger.
 */
import { logger } from "@/api/lib/observability/logger";

/**
 * A content change an erase-only route of an active generation did not take,
 * on a row whose copy the generation holds: the generation, the row's
 * jurisdiction, and the desired epoch of the copy it keeps.
 */
export type CorpusIndexHeldContentSkip = {
  generation: string;
  jurisdiction: string;
  heldEpoch: bigint;
};

/**
 * The skips a write leaves stale: each held copy older than the projection
 * epoch the row moves to in the write. A write that does not move the row's
 * epoch is no change of the row, so no copy falls behind on it, and a replay
 * of an unchanged row counts nothing.
 */
export const staleHeldSkips = (
  skips: readonly CorpusIndexHeldContentSkip[],
  { from, to }: { from: bigint; to: bigint },
): CorpusIndexHeldContentSkip[] =>
  to > from ? skips.filter(({ heldEpoch }) => heldEpoch < to) : [];

/**
 * One `corpus_index.stale_held_copy` event per generation and jurisdiction a
 * writer call left copies stale in, with how many. A writer calls it once,
 * after its write, with every stale skip of the call.
 */
export const logCorpusIndexStaleHeldCopies = (
  skips: readonly CorpusIndexHeldContentSkip[],
): void => {
  const counts = new Map<
    string,
    { generation: string; jurisdiction: string; count: number }
  >();
  for (const { generation, jurisdiction } of skips) {
    const key = `${generation}/${jurisdiction}`;
    const entry = counts.get(key);
    if (entry === undefined) {
      counts.set(key, { generation, jurisdiction, count: 1 });
    } else {
      entry.count += 1;
    }
  }
  for (const entry of counts.values()) {
    logger.info("corpus_index.stale_held_copy", entry);
  }
};
