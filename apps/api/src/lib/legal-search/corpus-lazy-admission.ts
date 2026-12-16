import { byScoreThenId, type RankedHit } from "./rerank";

/**
 * What a scan reads of a ranking it asked for lazily: whether a determined
 * prefix of it already settles the page (its window, early stop and cursor),
 * and how many entries that takes at least, which sizes the first probe.
 */
export type CorpusRankingDemand = {
  /** Entries past the page cursor the scan reads: the page and one more. */
  size: number;
  settles: (prefix: readonly RankedHit[]) => boolean;
  /**
   * Whether a candidate reaching this key would sit at or above the page
   * cursor: a deep page must determine those too before its own entries.
   * Absent on a first page.
   */
  ahead?: ((upper: { id: string; score: number }) => boolean) | undefined;
};

/** Probes per ranking at most: two sized chunks, then everything left. */
export const LAZY_ADMISSION_MAX_PROBES = 3;
const FIRST_CHUNK_FLOOR = 32;
const CHUNK_GROWTH = 4;

/**
 * How many unknown candidates the probe with this index reads. The first is
 * sized by what the page needs: twice its entries, plus every candidate that
 * could rank above its cursor.
 */
const chunkSize = (
  demand: CorpusRankingDemand,
  probe: number,
  ahead: number,
): number => {
  const first = Math.max(FIRST_CHUNK_FLOOR, 2 * demand.size + ahead);
  switch (probe) {
    case 0:
      return first;
    case 1:
      return first * CHUNK_GROWTH;
    default:
      return Number.POSITIVE_INFINITY;
  }
};

type LazyAdmissionOptions = {
  /** Every candidate the scan offered. */
  candidateIds: readonly string[];
  /**
   * The highest blended score each candidate's applied copy could rank at,
   * whichever of its scanned copies Postgres serves. Absent: no scanned copy
   * could rank at all.
   */
  upperScoreById: ReadonlyMap<string, number>;
  /** Whether the candidate's servability is known (read before, or shared). */
  isKnown: (id: string) => boolean;
  /** Reads the servability of the given ids: one statement. */
  probe: (ids: readonly string[]) => Promise<void>;
  /** The ranking over the known candidates, exactly as the eager read ranks. */
  rankKnown: () => readonly RankedHit[];
  demand: CorpusRankingDemand;
  /**
   * The ranker folds candidates into entries shown under another id (a
   * statute's versions into its act). An entry's id then says nothing about
   * where an unknown candidate's entry would break a tie, so an entry is
   * settled only by a score above every unknown one. Absent: an entry is the
   * candidate itself, and the id breaks a tie.
   */
  folds?: boolean | undefined;
};

type LazyAdmission = {
  /**
   * The ranking's determined prefix: equal to the same prefix of the ranking
   * of every candidate. The whole ranking when `complete`.
   */
  ranked: readonly RankedHit[];
  /** Every candidate is known: `ranked` is the eager ranking. */
  complete: boolean;
  /** Entries the eager ranking holds: known exactly when complete. */
  units: { min: number; max: number };
  probes: number;
  /**
   * The probes ran out with candidates still unknown, which a probe that
   * learns every id it reads never leaves: the caller reads the rest.
   */
  exhausted: boolean;
};

/** Ranks before `candidate` were it to reach its upper score. */
const beats = (
  hit: RankedHit,
  upper: { id: string; score: number },
  folds: boolean,
) => (folds ? hit.score > upper.score : byScoreThenId(hit, upper) < 0);

/**
 * Ranks the candidates while probing as few of them as the page needs.
 *
 * Only the database knows whether a candidate is servable and which copy
 * ranks it, so every candidate the eager read ranks costs one probe. A
 * candidate cannot rank above its upper score, though, and excluding one
 * candidate moves no other: so once a ranked entry beats the highest upper
 * score among the candidates still unknown, nothing unknown can reach above
 * it, and the prefix up to it is final. Unknown candidates are probed in
 * order of their upper score until that prefix settles what the scan reads,
 * or until none is left: the last probe reads every remaining one, so the
 * ranking is then the eager one.
 */
export const admitLazily = async ({
  candidateIds,
  upperScoreById,
  isKnown,
  probe,
  rankKnown,
  demand,
  folds = false,
}: LazyAdmissionOptions): Promise<LazyAdmission> => {
  let ahead = 0;
  for (let probes = 0; ; probes += 1) {
    const unknown = candidateIds
      .filter((id) => !isKnown(id))
      .map((id) => ({
        id,
        score: upperScoreById.get(id) ?? Number.NEGATIVE_INFINITY,
      }))
      .toSorted(byScoreThenId);
    const ranked = rankKnown();
    const highest = unknown.at(0);
    if (highest === undefined) {
      return {
        ranked,
        complete: true,
        units: { min: ranked.length, max: ranked.length },
        probes,
        exhausted: false,
      };
    }
    const determined = ranked.findIndex((hit) => !beats(hit, highest, folds));
    const prefix = determined === -1 ? ranked : ranked.slice(0, determined);
    if (demand.settles(prefix)) {
      return {
        ranked: prefix,
        complete: false,
        // Every unknown candidate may add one entry, and none removes one.
        units: { min: ranked.length, max: ranked.length + unknown.length },
        probes,
        exhausted: false,
      };
    }
    if (probes >= LAZY_ADMISSION_MAX_PROBES) {
      return {
        ranked: prefix,
        complete: false,
        units: { min: ranked.length, max: ranked.length + unknown.length },
        probes,
        exhausted: true,
      };
    }
    if (probes === 0 && demand.ahead !== undefined) {
      const isAhead = demand.ahead;
      ahead = unknown.filter((upper) => isAhead(upper)).length;
    }
    // await-in-loop: each probe is sized by what the previous one settled.
    await probe(
      unknown.slice(0, chunkSize(demand, probes, ahead)).map(({ id }) => id),
    );
  }
};
