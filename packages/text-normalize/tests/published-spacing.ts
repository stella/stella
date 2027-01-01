/**
 * The spacing rule published pages were stored and drawn with, copied from
 * ab05fc966a with the options its page reader never set left out.
 *
 * A test compares the `published` reading with this copy, never with itself:
 * stored text cannot be rewritten, so the reading may not move at all. Do not
 * edit it along with `letter-spacing.ts`.
 */

type Token = {
  readonly text: string;
  readonly gap: string;
};

const LETTER_RE = /^\p{L}\p{M}*$/u;
const MARKED_LETTER_RE = /^\p{L}\p{M}*[.,:;!?]+$/u;
const TRAILING_MARK_RE = /^[.,:;!?]+$/u;
const MARKS_RE = /[.,:;!?]/gu;
const LETTER_GAP = " ";
const STRONG_RUN_LETTERS = 4;
const WEAK_RUN_LETTERS = 2;
const LOWERCASE_LETTER_RE = /^\p{Ll}\p{M}*$/u;
const MAY_HOLD_RUN_RE = /(?<!\S)\p{L}\p{M}* \p{L}/u;

const ONE_LETTER_WORDS = new Set(["a", "i", "k", "o", "s", "u", "v", "w", "z"]);
const ONE_LETTER_CONJUNCTIONS = new Set(["a", "i"]);

type Run = {
  readonly start: number;
  readonly end: number;
  readonly letters: number;
  readonly marked: boolean;
};

const tokensOf = (text: string): { tokens: Token[]; tail: string } => {
  const tokens: Token[] = [];
  let gap = "";
  for (const match of text.matchAll(/\s+|\S+/gu)) {
    const [part] = match;
    if (/^\s/u.test(part)) {
      gap = part;
      continue;
    }
    tokens.push({ text: part, gap });
    gap = "";
  }
  return { tokens, tail: gap };
};

const isWideGap = (gap: string | undefined): boolean =>
  gap === undefined || gap !== LETTER_GAP;

const runsOf = (tokens: readonly Token[]): Run[] => {
  const runs: Run[] = [];
  let index = 0;
  while (index < tokens.length) {
    if (!LETTER_RE.test(tokens[index]?.text ?? "")) {
      index += 1;
      continue;
    }
    const start = index;
    let letters = 1;
    let marked = false;
    index += 1;
    while (
      index < tokens.length &&
      LETTER_RE.test(tokens[index]?.text ?? "") &&
      tokens[index]?.gap === LETTER_GAP
    ) {
      letters += 1;
      index += 1;
    }
    const last = tokens[index];
    if (last?.gap === LETTER_GAP) {
      if (MARKED_LETTER_RE.test(last.text)) {
        letters += 1;
        index += 1;
        marked = true;
      } else if (TRAILING_MARK_RE.test(last.text)) {
        index += 1;
        marked = true;
      }
    }
    if (letters >= WEAK_RUN_LETTERS) {
      runs.push({ start, end: index, letters, marked });
    }
  }
  return runs;
};

const lettersOf = (tokens: readonly Token[], run: Run): string[] =>
  tokens
    .slice(run.start, run.start + run.letters)
    .map(({ text }) => text.replaceAll(MARKS_RE, "").toLowerCase());

const isRowOfWords = (letters: readonly string[]): boolean =>
  letters.every(
    (letter, index) =>
      ONE_LETTER_WORDS.has(letter) &&
      (index === letters.length - 1 || ONE_LETTER_CONJUNCTIONS.has(letter)),
  );

const isShortRunOfSpacedText = (tokens: readonly Token[], run: Run): boolean =>
  !run.marked &&
  (isWideGap(run.start === 0 ? undefined : tokens[run.start]?.gap) ||
    isWideGap(tokens[run.end]?.gap)) &&
  tokens
    .slice(run.start, run.start + run.letters)
    .every(({ text }) => LOWERCASE_LETTER_RE.test(text)) &&
  !isRowOfWords(lettersOf(tokens, run));

const MAX_WORDS_TO_SPACED_WORD = 2;

const inSpacedPhrase = (
  run: Run,
  tokens: readonly Token[],
  strongTokens: ReadonlySet<number>,
): boolean => {
  if (
    run.marked ||
    run.end === tokens.length ||
    (run.start > 0 && !isWideGap(tokens[run.start]?.gap)) ||
    !isWideGap(tokens[run.end]?.gap)
  ) {
    return false;
  }
  for (
    let index = run.end;
    index < tokens.length && index <= run.end + MAX_WORDS_TO_SPACED_WORD;
    index++
  ) {
    if (!isWideGap(tokens[index]?.gap)) {
      break;
    }
    if (strongTokens.has(index)) {
      return true;
    }
  }
  for (
    let index = run.start;
    index > 0 && index >= run.start - MAX_WORDS_TO_SPACED_WORD;
    index--
  ) {
    if (!isWideGap(tokens[index]?.gap)) {
      break;
    }
    if (strongTokens.has(index - 1)) {
      return true;
    }
  }
  return false;
};

const spacedRunsOf = (
  tokens: readonly Token[],
  runs: readonly Run[],
): Run[] => {
  const hasOrdinaryWords = tokens.some(
    ({ text }) =>
      !LETTER_RE.test(text) &&
      !MARKED_LETTER_RE.test(text) &&
      !TRAILING_MARK_RE.test(text),
  );
  const ordinaryRuns = new Set(
    hasOrdinaryWords
      ? runs.filter((run) => isRowOfWords(lettersOf(tokens, run)))
      : [],
  );
  const strongRuns = runs.filter(
    (run) => run.letters >= STRONG_RUN_LETTERS && !ordinaryRuns.has(run),
  );
  const strongTokens = new Set(
    strongRuns.flatMap((run) =>
      Array.from({ length: run.end - run.start }, (_, i) => run.start + i),
    ),
  );
  const spacesWords = strongRuns.length > 0;
  const spaced = runs.map(
    (run) =>
      !ordinaryRuns.has(run) &&
      (run.letters >= STRONG_RUN_LETTERS ||
        inSpacedPhrase(run, tokens, strongTokens) ||
        (spacesWords && isShortRunOfSpacedText(tokens, run))),
  );
  const joinsNeighbour = (index: number, neighbour: number): boolean => {
    const run = runs[index];
    const other = runs[neighbour];
    if (
      run === undefined ||
      other === undefined ||
      spaced[neighbour] !== true ||
      ordinaryRuns.has(run)
    ) {
      return false;
    }
    const [left, right] = neighbour < index ? [other, run] : [run, other];
    return left.end === right.start && isWideGap(tokens[right.start]?.gap);
  };
  for (let index = 1; index < runs.length; index++) {
    if (spaced[index] !== true && joinsNeighbour(index, index - 1)) {
      spaced[index] = true;
    }
  }
  for (let index = runs.length - 2; index >= 0; index--) {
    if (spaced[index] !== true && joinsNeighbour(index, index + 1)) {
      spaced[index] = true;
    }
  }
  return runs.filter((_, index) => spaced[index] === true);
};

const wordGap = (gap: string): string => (/^ +$/u.test(gap) ? " " : gap);

const collapseLetterSpacing = (text: string): string => {
  if (!MAY_HOLD_RUN_RE.test(text)) {
    return text;
  }
  const { tokens, tail } = tokensOf(text);
  const spaced = spacedRunsOf(tokens, runsOf(tokens));
  if (spaced.length === 0) {
    return text;
  }
  const runAt = new Map(spaced.map((run) => [run.start, run]));
  const runEnds = new Set(spaced.map((run) => run.end));
  let result = "";
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === undefined) {
      break;
    }
    const run = runAt.get(index);
    const gap =
      (run !== undefined || runEnds.has(index)) && token.gap !== ""
        ? wordGap(token.gap)
        : token.gap;
    if (run === undefined) {
      result += `${gap}${token.text}`;
      index += 1;
      continue;
    }
    result += `${gap}${tokens
      .slice(run.start, run.end)
      .map(({ text: letter }) => letter)
      .join("")}`;
    index = run.end;
  }
  return `${result}${tail}`;
};

const foldPass = (text: string): string =>
  collapseLetterSpacing(text).replaceAll(/ {2,}/gu, " ");

/** The published projection of a text. */
export const publishedSpacing = (text: string): string => {
  let result = text;
  for (;;) {
    const next = foldPass(result);
    if (next === result) {
      break;
    }
    result = next;
  }
  return result;
};

const WHITESPACE_RE = /\s/u;

/** The whitespace a published page leaves out, by index. */
export const publishedSpacingJoins = (text: string): number[] => {
  const folded = publishedSpacing(text);
  if (folded === text) {
    return [];
  }
  const joins: number[] = [];
  let source = 0;
  let target = 0;
  while (source < text.length) {
    if (!WHITESPACE_RE.test(text.charAt(source))) {
      source += 1;
      target += 1;
      continue;
    }
    const gapStart = source;
    while (source < text.length && WHITESPACE_RE.test(text.charAt(source))) {
      source += 1;
    }
    let kept = 0;
    while (
      target < folded.length &&
      WHITESPACE_RE.test(folded.charAt(target))
    ) {
      target += 1;
      kept += 1;
    }
    if (kept === 0) {
      for (let index = gapStart; index < source; index += 1) {
        joins.push(index);
      }
    }
  }
  return joins;
};
