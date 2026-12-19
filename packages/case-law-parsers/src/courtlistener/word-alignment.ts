/**
 * Where two token lists part.
 *
 * The alignment matches as many words as any ordered one can. Among those
 * that do, it matches the fewest words of the holder's front, so a word the
 * front and the rest both print is matched in the rest. Among those, it has
 * the fewest one-sided runs. So a token added to either list, a page number or
 * a word, never costs another word its match, and a passage only one list
 * prints is one run where its words need not be split.
 *
 * Two searches find it:
 * - From the ends of the lists, how few words of the shorter one must still
 *   be skipped behind each pair of positions. This is the O(NP) search of Wu,
 *   Manber, Myers and Miller: its cost grows with the words skipped and the
 *   difference in length, not with the product of the lengths.
 * - From the starts, the fewest runs, over the steps the first search proves
 *   to lose no match, and past the front only where the most words are left to
 *   match.
 *
 * The work budget is charged for each place either search reads. The
 * allowance, {@link MAX_EDITS}, counts runs, never their words.
 */
import { panic } from "better-result";

import { type ColumnWork, spendWork } from "./column-work";

export type Tokens = readonly string[];

/**
 * Tokens of one passage: enough that two texts sharing it print the same
 * passage, not the same phrase.
 */
export const PASSAGE_TOKENS = 8;

/** One-sided runs that may stand between two shared passages. */
const MAX_EDITS = 1000;

/** One place where the lists part: what each prints there and the other does not. */
export type Parting = {
  readonly holder: Tokens;
  readonly text: Tokens;
  readonly holderAt: number;
  readonly textAt: number;
};

/** The lists by length, so only the shorter one's skipped words are counted. */
type Lists = { readonly shorter: Tokens; readonly longer: Tokens };

/**
 * How many words of the shorter list are read from its end on each diagonal,
 * by the words skipped. A diagonal is how many more words of the longer list
 * than of the shorter are read. Beyond the difference in length, each further
 * one skips a word later, which counts at once. Entry 0 of layer `n` is
 * diagonal `-n`.
 */
type Reaches = readonly Int32Array[];

/** The reaches up to the first layer that reads both lists whole. */
const reachesFromEnds = (
  { longer, shorter }: Lists,
  work: ColumnWork,
): Reaches | null => {
  const extra = longer.length - shorter.length;
  const layers: Int32Array[] = [];
  for (let skipped = 0; ; skipped += 1) {
    const before = layers.at(-1) ?? new Int32Array();
    const width = extra + 2 * skipped + 1;
    if (!spendWork(work, width)) {
      return null;
    }
    const layer = new Int32Array(width);
    /** Reads equal words on, from the furthest of `starts`, or ends the work. */
    const readOn = (diagonal: number, ...starts: readonly number[]) => {
      const earlier = before[diagonal + skipped - 1] ?? 0;
      let at = Math.min(
        Math.max(earlier, ...starts),
        shorter.length,
        longer.length - diagonal,
      );
      while (
        at < shorter.length &&
        at + diagonal < longer.length &&
        shorter[shorter.length - 1 - at] ===
          longer[longer.length - 1 - at - diagonal] &&
        spendWork(work, 1)
      ) {
        at += 1;
      }
      layer[diagonal + skipped] = at;
    };
    const here = (diagonal: number): number => layer[diagonal + skipped] ?? 0;
    for (let diagonal = -skipped; diagonal < extra; diagonal += 1) {
      const skippedOne = before[diagonal + skipped];
      readOn(
        diagonal,
        here(diagonal - 1),
        skippedOne === undefined ? 0 : skippedOne + 1,
      );
    }
    for (let diagonal = extra + skipped; diagonal > extra; diagonal -= 1) {
      readOn(
        diagonal,
        before[diagonal + skipped - 2] ?? 0,
        diagonal === extra + skipped ? 0 : here(diagonal + 1) + 1,
      );
    }
    readOn(extra, here(extra - 1), skipped === 0 ? 0 : here(extra + 1) + 1);
    if (work.status === "spent") {
      return null;
    }
    layers.push(layer);
    if (here(extra) === shorter.length) {
      return layers;
    }
  }
};

/** A pair of positions, and the words of the shorter list still to skip. */
type Place = {
  readonly shorter: number;
  readonly longer: number;
  readonly toSkip: number;
};

/** Equal words read from one place to another, and those read before them. */
type Matched = {
  readonly from: Place;
  readonly to: Place;
  readonly before: Matched | null;
};

/** A place inside a one-sided run, and the words matched before the run. */
type InRun = { readonly place: Place; readonly after: Matched };

/** The first words of one list, matched only where that loses no match. */
type Front = { readonly list: keyof Lists; readonly words: number };

type FewestRunsOptions = {
  readonly lists: Lists;
  readonly reaches: Reaches;
  readonly front: Front;
  readonly work: ColumnWork;
};

/**
 * The last words matched by the alignment of the fewest runs, or null once
 * the work is spent.
 *
 * Between two matches, the shorter list's words are skipped before the
 * longer's: the order changes nothing. Past the front, equal words right after
 * a match are always matched, as skipping to a later match leaves no fewer
 * runs. Within it they may be skipped, to be matched past it.
 */
const fewestRuns = ({
  front,
  lists: { longer, shorter },
  reaches,
  work,
}: FewestRunsOptions): Matched | null => {
  const extra = longer.length - shorter.length;
  /** Whether `place` leaves no more words to skip than it says. */
  const losesNoMatch = (place: Place): boolean => {
    const left = shorter.length - place.shorter;
    const diagonal = longer.length - place.longer - left;
    const layer = place.toSkip + Math.max(0, diagonal - extra);
    return (
      place.toSkip >= 0 &&
      left >= 0 &&
      place.longer <= longer.length &&
      (reaches[layer]?.[diagonal + layer] ?? -1) >= left
    );
  };
  const keyOf = (place: Place): number =>
    place.shorter * (longer.length + 1) + place.longer;
  const isEqualAt = (place: Place): boolean =>
    place.shorter < shorter.length &&
    place.longer < longer.length &&
    shorter[place.shorter] === longer[place.longer];
  const isEnd = (place: Place): boolean =>
    place.shorter === shorter.length && place.longer === longer.length;

  const pastMatch = ({ longer: at, shorter: from, toSkip }: Place): Place => ({
    shorter: from + 1,
    longer: at + 1,
    toSkip,
  });
  const pastShorter = (place: Place, words: number): Place => ({
    shorter: place.shorter + words,
    longer: place.longer,
    toSkip: place.toSkip - words,
  });
  const pastLonger = (place: Place, words: number): Place => ({
    shorter: place.shorter,
    longer: place.longer + words,
    toSkip: place.toSkip,
  });
  const start = { shorter: 0, longer: 0, toSkip: reaches.length - 1 };

  const isInFront = (place: Place): boolean => place[front.list] < front.words;
  const matchesLeft = (place: Place): number =>
    shorter.length - place.shorter - place.toSkip;
  const [skipFront, skipOther] =
    front.list === "shorter"
      ? [pastShorter, pastLonger]
      : [pastLonger, pastShorter];
  /**
   * The most matches left past the front, over the steps that lose none.
   * Reading the least of the other list for each word of the front finds it: a
   * path that reads more there meets this one, or stays behind it.
   */
  const mostMatchesPastFront = (): number => {
    let place: Place = start;
    while (isInFront(place) && spendWork(work, 1)) {
      const skipped = skipFront(place, 1);
      if (losesNoMatch(skipped)) {
        place = skipped;
      } else {
        place = isEqualAt(place) ? pastMatch(place) : skipOther(place, 1);
      }
    }
    return matchesLeft(place);
  };
  const pastFront = mostMatchesPastFront();
  const leavesFrontWell = (place: Place): boolean =>
    place[front.list] !== front.words || matchesLeft(place) === pastFront;

  const matchedPlaces = new Set<number>();
  /**
   * The equal words read from `from`, at each end a run may open: after every
   * word of the front, then after the last. Those read before are left out.
   */
  const matchFrom = (from: Place, before: Matched | null): Matched[] => {
    const ends: Matched[] = [];
    let to = from;
    while (isEqualAt(to)) {
      const next = pastMatch(to);
      if (
        matchedPlaces.has(keyOf(to)) ||
        !leavesFrontWell(next) ||
        !spendWork(work, 1)
      ) {
        return ends;
      }
      matchedPlaces.add(keyOf(to));
      to = next;
      if (isInFront(to)) {
        ends.push({ from, to, before });
      }
    }
    if (!isInFront(to)) {
      ends.push({ from, to, before });
    }
    return ends;
  };

  const shorterPlaces = new Set<number>();
  const longerPlaces = new Set<number>();
  const nothing: Matched = { from: start, to: start, before: null };
  let matched = matchFrom(start, null);
  if (isInFront(start)) {
    matched.push(nothing);
  }
  let inShorter: InRun[] = [];
  // Each round opens one more run: after words just matched, or after a run
  // of the shorter list for one of the longer.
  while (matched.length > 0 || inShorter.length > 0) {
    const last = matched.find(({ to }) => isEnd(to));
    if (last !== undefined) {
      return last;
    }
    const nextMatched: Matched[] = [];
    const nextInShorter: InRun[] = [];
    const enter = (run: InRun, places: Set<number>): boolean => {
      const { after, place } = run;
      if (
        !losesNoMatch(place) ||
        !leavesFrontWell(place) ||
        places.has(keyOf(place)) ||
        !spendWork(work, 1)
      ) {
        return false;
      }
      places.add(keyOf(place));
      if (isEqualAt(place) || isEnd(place)) {
        for (const next of matchFrom(place, after)) {
          nextMatched.push(next);
        }
      }
      return true;
    };
    for (const after of matched) {
      for (let length = 1; ; length += 1) {
        const run = { after, place: pastShorter(after.to, length) };
        if (!enter(run, shorterPlaces)) {
          break;
        }
        nextInShorter.push(run);
      }
    }
    const opening = matched.map((after) => ({ after, place: after.to }));
    for (const { after, place } of [...opening, ...inShorter]) {
      for (let length = 1; ; length += 1) {
        const run = { after, place: pastLonger(place, length) };
        if (!enter(run, longerPlaces)) {
          break;
        }
      }
    }
    if (work.status === "spent") {
      return null;
    }
    matched = nextMatched;
    inShorter = nextInShorter;
  }
  return work.status === "spent"
    ? null
    : panic("An alignment never reaches the ends of its lists");
};

type AlignOptions = {
  /** Words at the start of `holder` that are matched last, if they need be. */
  readonly frontWords: number;
  readonly holder: Tokens;
  readonly text: Tokens;
  readonly work: ColumnWork;
};

/** Where `holder` and `text` part, or null past {@link MAX_EDITS} or the work. */
export const partingsOf = ({
  frontWords,
  holder,
  text,
  work,
}: AlignOptions): Parting[] | null => {
  const listOf =
    holder.length <= text.length
      ? ({ holder: "shorter", text: "longer" } as const)
      : ({ holder: "longer", text: "shorter" } as const);
  const lists: Lists =
    listOf.holder === "shorter"
      ? { shorter: holder, longer: text }
      : { shorter: text, longer: holder };
  const reaches = reachesFromEnds(lists, work);
  const last =
    reaches === null
      ? null
      : fewestRuns({
          front: { list: listOf.holder, words: frontWords },
          lists,
          reaches,
          work,
        });
  if (last === null) {
    return null;
  }
  const partings: Parting[] = [];
  let edits = 0;
  for (let matched: Matched | null = last; matched !== null;) {
    const { before, from, to }: Matched = matched;
    if (to.shorter - from.shorter >= PASSAGE_TOKENS) {
      edits = 0;
    }
    const after = before?.to ?? { shorter: 0, longer: 0 };
    const runs =
      (from.shorter > after.shorter ? 1 : 0) +
      (from.longer > after.longer ? 1 : 0);
    edits += runs;
    if (edits > MAX_EDITS) {
      return null;
    }
    if (runs > 0) {
      const holderAt = after[listOf.holder];
      const textAt = after[listOf.text];
      partings.push({
        holder: holder.slice(holderAt, from[listOf.holder]),
        text: text.slice(textAt, from[listOf.text]),
        holderAt,
        textAt,
      });
    }
    matched = before;
  }
  return partings.toReversed();
};

type SharedWordsOptions = {
  readonly partings: readonly Parting[];
  readonly side: "holder" | "text";
  /** Positions in the list of `side`, in ascending order. */
  readonly places: readonly number[];
};

/** How many words both lists print before each place in one of them. */
export const sharedWordsBefore = ({
  partings,
  places,
  side,
}: SharedWordsOptions): number[] => {
  const skips = partings.map((parting) => ({
    at: side === "holder" ? parting.holderAt : parting.textAt,
    length: parting[side].length,
  }));
  const shared: number[] = [];
  let skipped = 0;
  let next = 0;
  for (const place of places) {
    let skip = skips[next];
    while (skip !== undefined && skip.at + skip.length <= place) {
      skipped += skip.length;
      next += 1;
      skip = skips[next];
    }
    // A place inside a skipped run stands where the run begins.
    shared.push(Math.min(place, skip?.at ?? place) - skipped);
  }
  return shared;
};
