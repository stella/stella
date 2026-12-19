/**
 * Where two token lists part, at the least cost.
 *
 * A run of words that only one list prints is one edit, however long. Three
 * things are counted apart:
 * - The allowance, {@link MAX_EDITS}, counts edits, never their words, so a
 *   headnote only one column prints uses one of it.
 * - The cost, {@link GAP_COST} for each edit and 1 for each of its words, only
 *   chooses among alignments. It keeps a few words from being matched one by
 *   one with words that happen to stand in a long passage beside them.
 * - The work budget is charged for each pair of positions read, so a one-sided
 *   run costs its length times that of the words facing it, and nothing where
 *   none do.
 *
 * Passages both lists print are chained first, at the same cost for every gap
 * between them, and only the stretches between are aligned word by word.
 */
import { panic } from "better-result";

import { type ColumnWork, spendWork } from "./column-work";

export type Tokens = readonly string[];
export type PassagePositions = ReadonlyMap<string, readonly number[]>;

/**
 * Tokens of one passage: enough that two texts sharing it print the same
 * passage, not the same phrase.
 */
export const PASSAGE_TOKENS = 8;

/**
 * Cost of a run only one list prints, besides 1 for each of its words. Words
 * between two changes are matched where there are more of them than this.
 */
const GAP_COST = 4;

/** Words a match saves from standing unmatched, one in each list. */
const WORDS_PER_MATCH = 2;

/** One-sided runs one stretch may hold before its alignment is given up. */
const MAX_EDITS = 1000;

export const passageAt = (tokens: Tokens, at: number): string =>
  tokens.slice(at, at + PASSAGE_TOKENS).join(" ");

export const passagePositions = (tokens: Tokens): PassagePositions => {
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

/** One place where the lists part: what each prints there and the other does not. */
export type Parting = { readonly holder: Tokens; readonly text: Tokens };

/** A passage both lists print, the last of a chain of them. */
type SharedPassage = {
  readonly holder: number;
  readonly text: number;
  /** Words the chain matches, less its gaps. */
  readonly score: number;
  readonly before: SharedPassage | null;
};

/** The best chain among those that end by a position of the holder. */
const createChainEnds = (length: number) => {
  // A binary indexed tree: each entry answers for a block of positions.
  const tree = Array.from<SharedPassage | null>({ length: length + 2 }).fill(
    null,
  );
  /** The size of the block that ends at `index`: its lowest set bit. */
  const blockAt = (index: number): number => {
    let block = 1;
    while (index % (block * 2) === 0) {
      block *= 2;
    }
    return block;
  };
  return {
    add: (passage: SharedPassage) => {
      for (
        let index = passage.holder + PASSAGE_TOKENS + 1;
        index < tree.length;
        index += blockAt(index)
      ) {
        const known = tree[index] ?? null;
        if (known === null || known.score < passage.score) {
          tree[index] = passage;
        }
      }
    },
    bestBy: (end: number): SharedPassage | null => {
      let best: SharedPassage | null = null;
      for (let index = end + 1; index > 0; index -= blockAt(index)) {
        const known = tree[index] ?? null;
        if (known !== null && (best === null || known.score > best.score)) {
          best = known;
        }
      }
      return best;
    },
  };
};

/** Equal tokens at `holder` and `text`, `length` of them. */
type Match = {
  readonly holder: number;
  readonly text: number;
  readonly length: number;
};

const matchesOf = (last: SharedPassage | null): Match[] => {
  const matches: Match[] = [];
  for (let passage = last; passage !== null; passage = passage.before) {
    const { holder, text } = passage;
    const after = matches.at(-1);
    if (after?.holder === holder + 1 && after.text === text + 1) {
      // The window one word earlier in the same run.
      matches[matches.length - 1] = { holder, text, length: after.length + 1 };
    } else {
      matches.push({ holder, text, length: PASSAGE_TOKENS });
    }
  }
  return matches.toReversed();
};

type AlignOptions = {
  readonly holder: Tokens;
  /** Where each passage of `holder` stands. */
  readonly passages: PassagePositions;
  readonly text: Tokens;
  readonly work: ColumnWork;
};

/**
 * The chain of shared passages, in the order both lists print them, that
 * matches the most words for its gaps, or null once the work is spent.
 */
const sharedMatches = ({
  holder,
  passages,
  text,
  work,
}: AlignOptions): Match[] | null => {
  if (!spendWork(work, text.length * PASSAGE_TOKENS)) {
    return null;
  }
  // One search of the chain ends, and one entry into them.
  const passageCost = 2 * Math.ceil(Math.log2(holder.length + 2));
  const ends = createChainEnds(holder.length);
  const found: SharedPassage[] = [];
  let entered = 0;
  let best: SharedPassage | null = null;
  let previous = new Map<number, SharedPassage>();
  for (let at = 0; at + PASSAGE_TOKENS <= text.length; at += 1) {
    // Only passages that ended before this one begins can stand before it.
    for (
      let passage = found[entered];
      passage !== undefined && passage.text + PASSAGE_TOKENS <= at;
      passage = found[entered]
    ) {
      ends.add(passage);
      entered += 1;
    }
    const here = new Map<number, SharedPassage>();
    for (const holderAt of passages.get(passageAt(text, at)) ?? []) {
      if (!spendWork(work, passageCost)) {
        return null;
      }
      const run = previous.get(holderAt - 1) ?? null;
      const runScore = run === null ? 0 : run.score + WORDS_PER_MATCH;
      const jump = ends.bestBy(holderAt);
      const jumpScore =
        PASSAGE_TOKENS * WORDS_PER_MATCH +
        (jump === null ? 0 : jump.score - GAP_COST);
      const passage: SharedPassage = {
        holder: holderAt,
        text: at,
        score: Math.max(runScore, jumpScore),
        before: runScore >= jumpScore ? run : jump,
      };
      here.set(holderAt, passage);
      found.push(passage);
      if (best === null || passage.score > best.score) {
        best = passage;
      }
    }
    previous = here;
  }
  return matchesOf(best);
};

/** What the last step of an alignment did. */
const STEP = {
  /** Read one equal word in both lists. */
  MATCH: 0,
  /** Read a word only the holder prints. */
  HOLDER: 1,
  /** Read a word only the text prints. */
  TEXT: 2,
} as const;
type Step = (typeof STEP)[keyof typeof STEP];
const STEPS = [STEP.MATCH, STEP.HOLDER, STEP.TEXT] as const;
const STEP_COUNT = STEPS.length;

/** Costs of one row, by text position and last step. */
type RowCosts = Float64Array;

const costAt = (row: RowCosts, at: number, step: Step): number =>
  row[at * STEP_COUNT + step] ?? Number.POSITIVE_INFINITY;

const openingCost = (last: Step, next: Step): number =>
  next === STEP.MATCH || next === last ? 0 : GAP_COST;

/** The last step before `next` that makes it cheapest. */
const cheapestBefore = (row: RowCosts, at: number, next: Step): Step => {
  let cheapest: Step = STEP.MATCH;
  let least = Number.POSITIVE_INFINITY;
  for (const step of STEPS) {
    const cost = costAt(row, at, step) + openingCost(step, next);
    if (cost < least) {
      cheapest = step;
      least = cost;
    }
  }
  return cheapest;
};

const emptyRow = (width: number): RowCosts =>
  new Float64Array(width * STEP_COUNT).fill(Number.POSITIVE_INFINITY);

/**
 * The partings of two stretches, or null past {@link MAX_EDITS} or the work.
 * Every pair of positions is read once, which is what it is charged.
 */
const partingsBetween = (
  holder: Tokens,
  text: Tokens,
  work: ColumnWork,
): Parting[] | null => {
  if (holder.length === 0 && text.length === 0) {
    return [];
  }
  if (holder.length === 0 || text.length === 0) {
    return [{ holder, text }];
  }
  const width = text.length + 1;
  const cells = (holder.length + 1) * width;
  if (!spendWork(work, cells)) {
    return null;
  }
  /** The step before each step, by position. */
  const before = new Uint8Array(cells * STEP_COUNT);
  let above = emptyRow(width);
  let row = emptyRow(width);
  const reach = (holderAt: number, at: number, next: Step) => {
    const from = next === STEP.TEXT ? row : above;
    const fromAt = next === STEP.HOLDER ? at : at - 1;
    const last = cheapestBefore(from, fromAt, next);
    row[at * STEP_COUNT + next] =
      costAt(from, fromAt, last) +
      openingCost(last, next) +
      (next === STEP.MATCH ? 0 : 1);
    before[(holderAt * width + at) * STEP_COUNT + next] = last;
  };
  for (let holderAt = 0; holderAt <= holder.length; holderAt += 1) {
    for (let at = 0; at < width; at += 1) {
      if (holderAt === 0 && at === 0) {
        row[STEP.MATCH] = 0;
        continue;
      }
      if (holderAt > 0 && at > 0 && holder[holderAt - 1] === text[at - 1]) {
        reach(holderAt, at, STEP.MATCH);
      }
      if (holderAt > 0) {
        reach(holderAt, at, STEP.HOLDER);
      }
      if (at > 0) {
        reach(holderAt, at, STEP.TEXT);
      }
    }
    above = row;
    row = emptyRow(width);
  }

  const partings: Parting[] = [];
  let holderAt = holder.length;
  let textAt = text.length;
  let step = cheapestBefore(above, textAt, STEP.MATCH);
  let edits = 0;
  // Where the parting being read ends, or null between two partings.
  let end: { readonly holder: number; readonly text: number } | null = null;
  const closeParting = () => {
    if (end !== null) {
      partings.push({
        holder: holder.slice(holderAt, end.holder),
        text: text.slice(textAt, end.text),
      });
      end = null;
    }
  };
  const stepBefore = (): Step => {
    const last = before[(holderAt * width + textAt) * STEP_COUNT + step];
    return (
      STEPS.find((each) => each === last) ??
      panic("An alignment step has none before it")
    );
  };
  while (holderAt > 0 || textAt > 0) {
    const last = stepBefore();
    if (step === STEP.MATCH) {
      closeParting();
    } else {
      end ??= { holder: holderAt, text: textAt };
      edits += last === step ? 0 : 1;
    }
    holderAt -= step === STEP.TEXT ? 0 : 1;
    textAt -= step === STEP.HOLDER ? 0 : 1;
    step = last;
  }
  closeParting();
  return edits > MAX_EDITS ? null : partings.toReversed();
};

/** Where `holder` and `text` part, or null past {@link MAX_EDITS} or the work. */
export const partingsOf = (options: AlignOptions): Parting[] | null => {
  const { holder, text, work } = options;
  const matches = sharedMatches(options);
  if (matches === null) {
    return null;
  }
  const partings: Parting[] = [];
  let holderAt = 0;
  let textAt = 0;
  const end: Match = { holder: holder.length, text: text.length, length: 0 };
  for (const match of [...matches, end]) {
    const between = partingsBetween(
      holder.slice(holderAt, match.holder),
      text.slice(textAt, match.text),
      work,
    );
    if (between === null) {
      return null;
    }
    partings.push(...between);
    holderAt = match.holder + match.length;
    textAt = match.text + match.length;
  }
  return partings;
};
