/**
 * Learns the fixes a person makes to dictated text. What a dictation put in
 * a field is compared, word by word, with the text the person finally sent
 * or saved; a word or short phrase they replaced with a close spelling is a
 * correction. One seen twice the same way, and never taken back, becomes a
 * fix applied to every later dictation. Pure: no storage, no clock.
 *
 * Only small fixes count: at most three words on either side, and only a
 * plausible slip of the dictated words, never other words the person chose
 * (`isPlausibleSlip`). A dictation rewritten for more than half of its words
 * teaches nothing.
 *
 * The desktop learns on its own (dictation_corrections.rs, dictation_learned.rs);
 * both pass the cases in `corrections.fixtures.json`.
 */
import { isPlausibleSlip, learnedFixKey } from "./learned-fixes";
import type { LearnedFix, LearnedFixChange } from "./learned-fixes";
import { casedLike, splitWords } from "./spelling";

export {
  LEARNED_FIX_LIMIT,
  LEARNED_FIX_STATUSES,
  type LearnedFix,
  type LearnedFixStatus,
} from "./learned-fixes";

/** The longest side of a fix, in UTF-16 units. */
export const LEARNED_FIX_TEXT_LIMIT = 48;
/** The most words on either side of one fix. */
const MAX_FIX_WORDS = 3;
/** Larger comparisons are skipped: no learning beats a slow send. */
const MAX_DIFF_CELLS = 250_000;

/** A field's text right after a dictation went in, and where it went. */
export type DictatedSpan = {
  readonly text: string;
  /** Where the dictated text starts in `text`, in UTF-16 units. */
  readonly start: number;
  readonly end: number;
};

/** A word or short phrase the person replaced with a close spelling. */
export type Correction = { readonly from: string; readonly to: string };

/** What the person did to one dictation. */
export type DictationEdits = {
  /** Words they replaced with a close spelling. */
  readonly corrections: readonly Correction[];
  /**
   * Runs of dictated words, as written, they left alone in a dictation
   * they otherwise edited: words they read and kept. Empty when they
   * changed nothing, since then they may not have read it.
   */
  readonly kept: readonly (readonly string[])[];
};

const NO_EDITS: DictationEdits = { corrections: [], kept: [] };

/** What became of the dictated words of `span` in `final`, the text sent or saved. */
export const editsOf = (span: DictatedSpan, final: string): DictationEdits => {
  const before = wordsOf(span.text);
  const first = before.findIndex(({ start }) => start >= span.start);
  const end = before.filter(({ end: wordEnd }) => wordEnd <= span.end).length;
  if (first === -1 || end <= first) {
    return NO_EDITS;
  }
  const after = wordsOf(final);
  // Compared as written, so a capital inside a word ("DevOps") counts.
  const hunks = wordHunks(
    before.map(({ exact }) => exact),
    after.map(({ exact }) => exact),
  );
  if (hunks === undefined) {
    return NO_EDITS;
  }
  const inside = hunks.filter(
    ({ old }) =>
      (old.start < end && old.end > first) ||
      (old.start === old.end && old.start > first && old.start < end),
  );
  if (inside.length === 0) {
    return NO_EDITS;
  }
  const count = end - first;
  const changed = inside.reduce(
    (sum, { old, next }) =>
      sum + Math.max(old.end - old.start, next.end - next.start),
    0,
  );
  if (changed > Math.max(1, Math.floor(count / 2))) {
    return NO_EDITS;
  }
  const corrections = inside.flatMap(({ old, next }) => {
    const oldCount = old.end - old.start;
    const nextCount = next.end - next.start;
    if (
      old.start < first ||
      old.end > end ||
      oldCount === 0 ||
      nextCount === 0 ||
      oldCount > MAX_FIX_WORDS ||
      nextCount > MAX_FIX_WORDS
    ) {
      return [];
    }
    const from = asWritten(before.slice(old.start, old.end), span.text);
    const to = asWritten(after.slice(next.start, next.end), final);
    return isCorrection(from, to) ? [{ from, to }] : [];
  });
  return { corrections, kept: keptRuns(before, inside, { first, end }) };
};

/**
 * The changes that teach stella what the person did to one dictation, given
 * the fixes learned so far: each distinct correction, then every fix whose
 * dictated words they left alone. Applied with `applyLearnedFixChanges`, on
 * this device or by the server for another device.
 */
export const learnedFixChangesOf = (
  fixes: readonly LearnedFix[],
  { corrections, kept }: DictationEdits,
): LearnedFixChange[] => {
  // The same correction twice in one dictation is one sighting.
  const distinct = [
    ...new Map(
      corrections.map((correction) => [
        `${correction.from}\u0000${correction.to}`,
        correction,
      ]),
    ).values(),
  ];
  const corrected = distinct.map(({ from, to }): LearnedFixChange => ({
    type: "corrected",
    from,
    to,
  }));
  if (kept.length === 0) {
    return corrected;
  }
  // A correction's words make a new fix unless one is known for them.
  const known = new Set(fixes.map(({ from }) => learnedFixKey(from)));
  const candidates = [
    ...fixes,
    ...distinct
      .filter(({ from }) => !known.has(learnedFixKey(from)))
      .map(({ from, to }) => ({ from, to })),
  ];
  const keptFixes = candidates.filter((fix) =>
    kept.some((run) => keptAsDictated(run, fix)),
  );
  return [
    ...corrected,
    ...[...new Set(keptFixes.map(({ from }) => from))].map(
      (from): LearnedFixChange => ({ type: "kept", from }),
    ),
  ];
};

/** `text` with the words of every fix that is on written as the person writes them. */
export const applyLearnedFixes = (
  text: string,
  fixes: readonly LearnedFix[],
): string => {
  const active = fixes
    .filter(({ status, from }) => status === "on" && wordsOnly(from))
    .map(({ from, to }) => ({ keys: phraseKey(from).split(" "), to }))
    // The longest phrase first, so it wins over one of its words.
    .sort((left, right) => right.keys.length - left.keys.length);
  if (active.length === 0) {
    return text;
  }
  const pieces = splitWords(text);
  let out = "";
  let index = 0;
  for (
    let piece = pieces.at(0);
    piece !== undefined;
    piece = pieces.at(index)
  ) {
    // Only a word starts a match: what lies before it stays.
    const match =
      piece.kind === "word" ? fixAt(pieces, index, active) : undefined;
    if (match === undefined) {
      out += piece.text;
      index += 1;
    } else {
      const original = pieces
        .slice(index, index + match.taken)
        .map(({ text: written }) => written)
        .join("");
      out += casedLike(match.to, original);
      index += match.taken;
    }
  }
  return out;
};

/**
 * Whether a fix's dictated words are words apart only by spaces: dictated
 * words with punctuation, as `C++`, would otherwise match their words alone.
 */
const wordsOnly = (phrase: string): boolean => {
  const pieces = splitWords(phrase);
  return (
    pieces.some(({ kind }) => kind === "word") &&
    pieces.every(({ kind, text }) => kind === "word" || /^ +$/u.test(text))
  );
};

/** The first fix, longest first, whose words start at `start`, and how many pieces they cover. */
const fixAt = (
  pieces: Pieces,
  start: number,
  active: readonly { keys: readonly string[]; to: string }[],
): { to: string; taken: number } | undefined => {
  for (const { keys, to } of active) {
    const leading = leadingWords(pieces, start, keys.length);
    if (leading?.words.every((word, at) => wordKey(word) === keys[at])) {
      return { to, taken: leading.taken };
    }
  }
  return undefined;
};

/** Whether a fix changes only case, as "Devops" to "DevOps". */
const caseOnly = (fix: { from: string; to: string }): boolean =>
  phraseKey(fix.from) === phraseKey(fix.to);

/** Whether a run of words kept as dictated holds a fix's dictated words. */
const keptAsDictated = (
  run: readonly string[],
  fix: { readonly from: string; readonly to: string },
): boolean => {
  if (caseOnly(fix)) {
    return containsRun(run, exactPhrase(fix.from).split(" "));
  }
  return containsRun(run.map(wordKey), phraseKey(fix.from).split(" "));
};

const exactPhrase = (phrase: string): string =>
  wordsOf(phrase)
    .map(({ exact }) => exact)
    .join(" ");

type Word = {
  readonly text: string;
  /** As written, curly apostrophes made straight. */
  readonly exact: string;
  readonly key: string;
  readonly start: number;
  readonly end: number;
};

const wordsOf = (text: string): Word[] => {
  const words: Word[] = [];
  let offset = 0;
  for (const piece of splitWords(text)) {
    if (piece.kind === "word") {
      words.push({
        text: piece.text,
        exact: piece.text.replaceAll("’", "'"),
        key: wordKey(piece.text),
        start: offset,
        end: offset + piece.text.length,
      });
    }
    offset += piece.text.length;
  }
  return words;
};

/** How two words compare: in lower case, with curly apostrophes made straight. */
const wordKey = (word: string): string =>
  word.toLowerCase().replaceAll("’", "'");

const phraseKey = (phrase: string): string =>
  wordsOf(phrase)
    .map(({ key }) => key)
    .join(" ");

/**
 * Words as they read in `text`, joined by single spaces. A capital that
 * only marks the start of a sentence is not part of the spelling.
 */
/** The first letter, as one code point, and the rest. */
const splitInitial = (text: string): [string, string] => {
  const head = Array.from(text).at(0) ?? "";
  return [head, text.slice(head.length)];
};

const asWritten = (words: readonly Word[], text: string): string => {
  const phrase = words.map(({ text: word }) => word).join(" ");
  const first = words.at(0);
  if (first === undefined || !startsSentence(text, first.start)) {
    return phrase;
  }
  const [head, rest] = splitInitial(phrase);
  return head !== head.toLowerCase() && rest === rest.toLowerCase()
    ? `${head.toLowerCase()}${rest}`
    : phrase;
};

/** Quotes, brackets and spaces between a sentence's end and its first word. */
const SKIPPED_BEFORE_WORD = /^["'“”„‘’«»([\s]$/u;

/** Whether the word at `offset` begins a sentence: at the start, after a line break or a sentence's end. */
const startsSentence = (text: string, offset: number): boolean => {
  let end = offset;
  while (end > 0 && SKIPPED_BEFORE_WORD.test(text.charAt(end - 1))) {
    end -= 1;
  }
  const before = text.slice(0, end);
  return (
    before === "" ||
    /[.!?…]$/u.test(before) ||
    /\n/u.test(text.slice(before.length, offset))
  );
};

/**
 * Whether `to` is a spelling fix of `from` (`isPlausibleSlip`) and more
 * than a change of the first letter's case.
 */
const isCorrection = (from: string, to: string): boolean =>
  from !== to &&
  from.length <= LEARNED_FIX_TEXT_LIMIT &&
  to.length <= LEARNED_FIX_TEXT_LIMIT &&
  !(
    splitInitial(from)[1] === splitInitial(to)[1] &&
    splitInitial(from)[0].toLowerCase() === splitInitial(to)[0].toLowerCase()
  ) &&
  isPlausibleSlip(from, to);

/** Runs of dictated word keys outside every edit, when there was an edit. */
const keptRuns = (
  words: readonly Word[],
  hunks: readonly Hunk[],
  { first, end }: { first: number; end: number },
): string[][] => {
  const runs: string[][] = [];
  let run: string[] = [];
  for (let index = first; index < end; index += 1) {
    // Words put in before this one part it from the words before.
    if (hunks.some(({ old }) => old.start === index && old.end === index)) {
      runs.push(run);
      run = [];
    }
    const edited = hunks.some(
      ({ old }) => old.start <= index && index < old.end,
    );
    if (edited) {
      runs.push(run);
      run = [];
    } else {
      run.push(words[index]?.exact ?? "");
    }
  }
  runs.push(run);
  return runs.filter((kept) => kept.length > 0);
};

type Pieces = ReturnType<typeof splitWords>;

/**
 * The first `count` words of `pieces` from `start` on when only spaces
 * separate them, and how many pieces they span.
 */
const leadingWords = (
  pieces: Pieces,
  start: number,
  count: number,
): { words: string[]; taken: number } | undefined => {
  const words: string[] = [];
  for (let index = 0; start + index < pieces.length; index += 1) {
    const piece = pieces.at(start + index);
    if (piece === undefined) {
      return undefined;
    }
    if (piece.kind === "word") {
      words.push(piece.text);
    } else if (!/^ +$/u.test(piece.text)) {
      return undefined;
    }
    if (words.length === count) {
      return { words, taken: index + 1 };
    }
  }
  return undefined;
};

const containsRun = (
  words: readonly string[],
  run: readonly string[],
): boolean =>
  run.length > 0 &&
  words.some((_, start) =>
    run.every((word, offset) => words[start + offset] === word),
  );

type Range = { readonly start: number; readonly end: number };
/** A run of old words replaced by a run of new ones; either may be empty. */
type Hunk = { readonly old: Range; readonly next: Range };

/**
 * The changes from `old` to `next`, by the longest common subsequence of
 * whole words; undefined when the texts are too long to compare.
 */
const wordHunks = (
  old: readonly string[],
  next: readonly string[],
): Hunk[] | undefined => {
  let prefix = 0;
  while (
    prefix < old.length &&
    prefix < next.length &&
    old[prefix] === next[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < old.length - prefix &&
    suffix < next.length - prefix &&
    old[old.length - 1 - suffix] === next[next.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const a = old.slice(prefix, old.length - suffix);
  const b = next.slice(prefix, next.length - suffix);
  if (a.length === 0 && b.length === 0) {
    return [];
  }
  const whole = {
    old: { start: prefix, end: prefix + a.length },
    next: { start: prefix, end: prefix + b.length },
  };
  if (a.length === 0 || b.length === 0) {
    return [whole];
  }
  if (a.length * b.length > MAX_DIFF_CELLS) {
    return undefined;
  }
  // `common[i][j]`: the longest common subsequence of a[i..] and b[j..].
  const width = b.length + 1;
  const common = Array.from({ length: (a.length + 1) * width }, () => 0);
  const at = (i: number, j: number) => common[i * width + j] ?? 0;
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      common[i * width + j] =
        a[i] === b[j]
          ? at(i + 1, j + 1) + 1
          : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  let open: { i: number; j: number } | undefined;
  const close = () => {
    if (open !== undefined) {
      hunks.push({
        old: { start: prefix + open.i, end: prefix + i },
        next: { start: prefix + open.j, end: prefix + j },
      });
      open = undefined;
    }
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      close();
      i += 1;
      j += 1;
    } else {
      open ??= { i, j };
      if (j >= b.length || (i < a.length && at(i + 1, j) >= at(i, j + 1))) {
        i += 1;
      } else {
        j += 1;
      }
    }
  }
  close();
  return hunks;
};

const LINE_BREAK = /\r?\n/u;

const nonEmptyLines = (text: string) =>
  text.split(LINE_BREAK).filter((line) => line.trim().length > 0);

/**
 * By the words, whatever their case: a sentence's first word is read without
 * its capital, and the same word inside one keeps it.
 */
const eachOnce = (corrections: readonly Correction[]): Correction[] => {
  const found = new Map<string, Correction>();
  for (const correction of corrections) {
    const key = `${correction.from}\u0000${correction.to}`.toLowerCase();
    const known = found.get(key);
    if (known === undefined || known.to === known.to.toLowerCase()) {
      found.set(key, correction);
    }
  }
  return [...found.values()];
};

/**
 * The words the person corrected in a text edited as a whole, each once: a
 * cleaned-up dictation in its editor, `base` as it was given to them. Lines
 * are compared with their own lines while there are as many as before, so a
 * long text is not skipped for its length; a line only moved is no correction.
 */
export const correctionsBetween = (
  base: string,
  edited: string,
): readonly Correction[] => {
  if (base === edited || base.length === 0 || edited.length === 0) {
    return [];
  }
  const baseBlocks = nonEmptyLines(base);
  const editedBlocks = nonEmptyLines(edited);
  if (baseBlocks.length > 1 && baseBlocks.length === editedBlocks.length) {
    const unmatchedBase = new Set<string>();
    const unmatchedEdited = new Set<string>();
    const diffs: (readonly [string, string])[] = [];
    for (const [index, before] of baseBlocks.entries()) {
      const after = editedBlocks.at(index);
      if (after === undefined || before === after) {
        continue;
      }
      unmatchedBase.add(before);
      unmatchedEdited.add(after);
      diffs.push([before, after]);
    }
    return eachOnce(
      diffs.flatMap(([before, after]) =>
        unmatchedEdited.has(before) || unmatchedBase.has(after)
          ? []
          : editsOf({ text: before, start: 0, end: before.length }, after)
              .corrections,
      ),
    );
  }
  return eachOnce(
    editsOf({ text: base, start: 0, end: base.length }, edited).corrections,
  );
};
