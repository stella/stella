/**
 * Passages two texts both print, in another order.
 *
 * An alignment keeps the order of both texts, so it matches one of two swapped
 * passages and scatters the words they share over the other. The passage is
 * looked for as printed: in a row, whatever the alignment made of its words.
 *
 * Each token of a holder answers for one token. Where a moved passage takes a
 * token the alignment had matched elsewhere, the word there is left unmatched,
 * so a passage is moved only where more words gain an answer than lose one.
 */
import { type ColumnWork, spendWork } from "./column-work";
import { type Parting, PASSAGE_TOKENS, type Tokens } from "./word-alignment";

type PassagePositions = ReadonlyMap<string, readonly number[]>;

const passageAt = (tokens: Tokens, at: number): string =>
  tokens.slice(at, at + PASSAGE_TOKENS).join(" ");

const passagePositions = (tokens: Tokens): PassagePositions => {
  const positions = new Map<string, number[]>();
  for (let at = 0; at + PASSAGE_TOKENS <= tokens.length; at += 1) {
    const passage = passageAt(tokens, at);
    const known = positions.get(passage);
    if (known === undefined) {
      positions.set(passage, [at]);
    } else {
      known.push(at);
    }
  }
  return positions;
};

/** A text read once and compared many times. */
export type ComparableText = {
  readonly tokens: Tokens;
  /** Where each passage stands, built and charged once; null if work ends. */
  readonly passages: (work: ColumnWork) => PassagePositions | null;
};

export const textOfTokens = (tokens: Tokens): ComparableText => {
  let positions: PassagePositions | undefined;
  return {
    tokens,
    passages: (work) => {
      if (positions === undefined) {
        if (!spendWork(work, 1 + tokens.length * PASSAGE_TOKENS)) {
          return null;
        }
        positions = passagePositions(tokens);
      }
      return positions;
    },
  };
};

/** A text that may answer for passages, each token once. */
type Source = {
  readonly text: ComparableText;
  readonly used: Set<number>;
  /** By place: the token of the column that is matched to it in order. */
  readonly matches: ReadonlyMap<number, number>;
};

/** Only the holder is aligned. */
const NO_MATCHES: ReadonlyMap<number, number> = new Map();

type Move = {
  readonly source: Source;
  readonly from: number;
  readonly length: number;
  readonly gain: number;
};

type MatchesOptions = {
  readonly length: number;
  readonly partings: readonly Parting[];
};

/** The matched places of a column of `length` tokens, each with its match. */
const matchesOf = ({
  length,
  partings,
}: MatchesOptions): Map<number, number> => {
  const matches = new Map<number, number>();
  let textAt = 0;
  let holderAt = 0;
  for (const parting of partings) {
    for (; textAt < parting.textAt; textAt += 1, holderAt += 1) {
      matches.set(textAt, holderAt);
    }
    textAt += parting.text.length;
    holderAt += parting.holder.length;
  }
  for (; textAt < length; textAt += 1, holderAt += 1) {
    matches.set(textAt, holderAt);
  }
  return matches;
};

type AnswersOptions = {
  readonly text: ComparableText;
  readonly holder: ComparableText;
  readonly elsewhere: Iterable<ComparableText>;
  /** Where an alignment of `holder` and `text` parts them. */
  readonly partings: readonly Parting[];
  /**
   * Places within unlike passages. What is matched there is matched by chance
   * and measured with them, so it neither keeps a passage where it stands nor
   * counts as a loss.
   */
  readonly unlike: ReadonlySet<number>;
  readonly work: ColumnWork;
};

/** What answers for each place of a column. */
export type Answers = {
  /** Places in passages that stand in another place. */
  readonly moved: ReadonlySet<number>;
  /** Places nothing answers for. */
  readonly unmatched: ReadonlySet<number>;
};

/** Moves every passage that can be, or null once the work is spent. */
export const answersOf = ({
  elsewhere,
  holder,
  partings,
  text,
  unlike,
  work,
}: AnswersOptions): Answers | null => {
  const { tokens } = text;
  if (!spendWork(work, 2 * tokens.length + partings.length)) {
    return null;
  }
  const matches = matchesOf({ length: tokens.length, partings });
  const ownMatches = new Map<number, number>();
  for (const [at, match] of matches) {
    ownMatches.set(match, at);
  }
  const own: Source = { text: holder, used: new Set(), matches: ownMatches };
  const sources = [own];
  for (const sibling of elsewhere) {
    if (!spendWork(work, 1)) {
      return null;
    }
    sources.push({ text: sibling, used: new Set(), matches: NO_MATCHES });
  }
  const moved = new Set<number>();
  const isUnmatched = (place: number): boolean =>
    place >= 0 &&
    place < tokens.length &&
    !moved.has(place) &&
    !matches.has(place);

  const release = (place: number) => {
    const match = matches.get(place);
    if (match !== undefined) {
      matches.delete(place);
      ownMatches.delete(match);
    }
  };

  /**
   * Matches the unmatched words from `place` on, in the direction of `step`,
   * as long as the words the holder prints there are free: a passage that moved
   * away may have held the end of the one beside it.
   */
  const extend = (place: number, step: 1 | -1): boolean => {
    const beside = matches.get(place - step);
    if (beside === undefined) {
      return true;
    }
    for (
      let at = place, match = beside + step;
      isUnmatched(at) &&
      !own.used.has(match) &&
      !ownMatches.has(match) &&
      tokens[at] === holder.tokens[match];
      at += step, match += step
    ) {
      if (!spendWork(work, 2)) {
        return false;
      }
      matches.set(at, match);
      ownMatches.set(match, at);
    }
    return true;
  };

  const apply = ({ from, length, source }: Move, at: number): boolean => {
    for (let nth = 0; nth < length; nth += 1) {
      release(at + nth);
      const loser = source.matches.get(from + nth);
      if (loser !== undefined) {
        release(loser);
      }
      source.used.add(from + nth);
      moved.add(at + nth);
    }
    let before = at - 1;
    let after = at + length;
    while (isUnmatched(before) && spendWork(work, 1)) {
      before -= 1;
    }
    while (isUnmatched(after) && spendWork(work, 1)) {
      after += 1;
    }
    return (
      work.status === "open" && extend(before + 1, 1) && extend(after - 1, -1)
    );
  };

  /** The passage at `from` of `source` for the one at `at`, where one gains. */
  const moveTo = (source: Source, from: number, at: number): Move | null => {
    let length = 0;
    let lastUnmatched = -1;
    for (
      ;
      at + length < tokens.length &&
      tokens[at + length] === source.text.tokens[from + length] &&
      !source.used.has(from + length) &&
      !moved.has(at + length);
      length += 1
    ) {
      if (!spendWork(work, 1)) {
        return null;
      }
      if (isUnmatched(at + length)) {
        lastUnmatched = length;
      }
    }
    if (length < PASSAGE_TOKENS) {
      return null;
    }
    const end = Math.max(PASSAGE_TOKENS, lastUnmatched + 1);
    if (!spendWork(work, end)) {
      return null;
    }
    let answered = 0;
    let astray = 0;
    let taken = 0;
    for (let nth = 0; nth < end; nth += 1) {
      if (isUnmatched(at + nth)) {
        answered += 1;
        astray += 1;
      } else if (unlike.has(at + nth)) {
        astray += 1;
      }
      const loser = source.matches.get(from + nth);
      if (
        loser !== undefined &&
        (loser < at || loser >= at + end) &&
        !unlike.has(loser)
      ) {
        taken += 1;
      }
    }
    // A passage mostly matched where it stands is there, less a word or two.
    return answered > taken && 2 * astray > end
      ? { source, from, length: end, gain: answered - taken }
      : null;
  };

  let hasMoved: boolean;
  do {
    hasMoved = false;
    let at = 0;
    let unmatchedAt = 0;
    while (at + PASSAGE_TOKENS <= tokens.length) {
      for (
        unmatchedAt = Math.max(unmatchedAt, at);
        unmatchedAt < tokens.length && !isUnmatched(unmatchedAt);
        unmatchedAt += 1
      ) {
        if (!spendWork(work, 1)) {
          return null;
        }
      }
      at = Math.max(at, unmatchedAt - PASSAGE_TOKENS + 1);
      if (unmatchedAt === tokens.length) {
        break;
      }
      if (!spendWork(work, PASSAGE_TOKENS + sources.length)) {
        return null;
      }
      const passage = passageAt(tokens, at);
      let best: Move | null = null;
      for (const source of sources) {
        const positions = source.text.passages(work);
        if (positions === null) {
          return null;
        }
        for (const from of positions.get(passage) ?? []) {
          if (!spendWork(work, 1)) {
            return null;
          }
          const move = moveTo(source, from, at);
          if (move !== null && move.gain > (best?.gain ?? 0)) {
            best = move;
          }
        }
      }
      if (work.status === "spent") {
        return null;
      }
      if (best === null) {
        at += 1;
        continue;
      }
      if (!spendWork(work, 2 * best.length) || !apply(best, at)) {
        return null;
      }
      at += best.length;
      hasMoved = true;
    }
    // A passage that moved may leave words unmatched before it.
  } while (hasMoved);

  if (!spendWork(work, tokens.length)) {
    return null;
  }
  const unmatched = new Set<number>();
  for (let place = 0; place < tokens.length; place += 1) {
    if (isUnmatched(place)) {
      unmatched.add(place);
    }
  }
  return { moved, unmatched };
};
