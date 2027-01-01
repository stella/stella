// parser-output-unchanged: Recorded outputs keep their text where a short word spaced beside other spaced words is joined, for sources keeping their versions.
// parser-output-unchanged: [case-law-citations] The recorded citation stream is the same with short spaced words joined.
// parser-output-unchanged: [case-law-reviews] The recorded review stream is the same with short spaced words joined.
// parser-output-unchanged: Recorded outputs retain identical letter spacing for sources keeping their versions.
// parser-output-unchanged: [case-law-citations] Replay preserves the derived citation stream across the spacing changes.
// parser-output-unchanged: [case-law-reviews] Replay preserves the derived review stream across the spacing changes.
/**
 * Letter-spaced emphasis read back as the words it spells.
 *
 * Courts emphasise operative words by spacing their letters:
 * `N á v r h   s e   z a m í t á .`, `t a k t o :`, `S T A N O V I S K O`,
 * `p o s t a n a w i a`. The narrowest space separates letters, a wider gap separates
 * words. Read as text, every letter is a word of its own; collapsed blindly,
 * the words weld together (`Návrhsezamítá`). Both lose what the court wrote.
 *
 * This module is the one reading of that typography. Parsers repair stored
 * text with {@link collapseLetterSpacing}; search, role vocabularies and the
 * reader fold text with {@link collapseSpacedLetters}, which is the same
 * reading with insignificant spaces squeezed, and the reader and find-in-page
 * hide exactly the gaps {@link letterSpacingJoins} names. A second rule
 * anywhere else would read one heading two ways.
 *
 * Only an ASCII space joins two letters. A wider gap, a tab or a no-break
 * space separates words: a no-break space is how a court binds a one-letter
 * word to the next (`v` and `Praze`), and the files that set every word gap
 * as a no-break space do so between spaced words too.
 *
 * The rules, each on evidence the text itself carries:
 *
 * - Four letters qualify a run for inspection. Regular words of five or
 *   more letters keep their join unless they spell a phrase. A retained run
 *   cannot inherit evidence from a neighbour.
 * - A shorter run (`s e`) is a spaced word beside one, across wide gaps, or
 *   when its letters can spell a word and the text spaces a longer one,
 *   unless it is a row of words a sentence writes (`i o`, `a v`): the
 *   one-letter words are conjunctions and prepositions, and a preposition
 *   takes an object, so it never stands before another one-letter word
 *   (`s a` is the spaced `sa`).
 * - Punctuation spaced after the last letter belongs to the word.
 * - With {@link LetterSpacingOptions.setApart}, a short lowercase run set
 *   apart by wide gaps on both sides is a spaced word on its own when one of
 *   its letters is not a word (`zákonov   n i e   j e   v`).
 * - With {@link LetterSpacingOptions.documentWords}, letters split into
 *   uneven chunks (`m ů že`, `p ri k azu je`) read as one word when the
 *   document prints that word whole elsewhere, or when the chunks carry a
 *   letter that is no word and pieces the document prints nowhere else, up
 *   to the gap or mark that ends the word.
 */

import { courtWordsIn, WHOLE_WORDS } from "./court-words.js";
import { normalizeUnicode } from "./unicode.js";

type Token = {
  readonly text: string;
  /** Whitespace before the token; empty only at the start of the text. */
  readonly gap: string;
};

const LETTER_RE = /^\p{L}\p{M}*$/u;
/** The last letter with the word's punctuation set against it ("á."). */
const MARKED_LETTER_RE = /^\p{L}\p{M}*[.,:;!?]+$/u;
/** Punctuation spaced like one more letter ("á ."). */
const TRAILING_MARK_RE = /^[.,:;!?]+$/u;
const MARKS_RE = /[.,:;!?]/gu;
/** The one gap that joins two letters of a spaced word. */
const LETTER_GAP = " ";
const STRONG_RUN_LETTERS = 4;
const WEAK_RUN_LETTERS = 2;
const LOWERCASE_LETTER_RE = /^\p{Ll}\p{M}*$/u;
/** Bound lookahead even for a corrupted source or an unusually long token. */
const MAX_SPACED_WORD_LENGTH = 64;
/** A single letter, then one space, then a letter: where every run starts. */
const MAY_HOLD_RUN_RE = /(?<!\S)\p{L}\p{M}* \p{L}/u;

/**
 * The words of one letter Czech, Slovak and Polish write: the conjunctions
 * `a` and `i`, and the prepositions.
 */
const ONE_LETTER_WORDS = new Set(["a", "i", "k", "o", "s", "u", "v", "w", "z"]);
/** The one-letter words that may stand before another one-letter word. */
const ONE_LETTER_CONJUNCTIONS = new Set(["a", "i"]);

export type LetterSpacingOptions = {
  /** The published reading reconstructs text omitted by older wire encoders. */
  readonly reading?: "word-evidence" | "published";
  /**
   * How many times the document prints each word, lowercased in NFC (see
   * {@link documentWordCounts}). Permits uneven chunks; never a dictionary
   * guess.
   */
  readonly documentWords?: ReadonlyMap<string, number>;
  /** Plain text can attest entire runs without licensing repair of split chunks. */
  readonly chunks?: "uniform" | "uneven";
  /** Words independently recognized as section markers by the caller. */
  readonly spacedWords?: ReadonlySet<string>;
  /**
   * Read a short lowercase run set apart by wide gaps, with a letter no
   * one-letter word has, as a spaced word on its own.
   */
  readonly setApart?: boolean;
  /**
   * The source sets this text apart as letter-spaced emphasis as a whole
   * (one formatting node per letter). This also admits short words.
   * See {@link isLetterSpacedEmphasis}.
   */
  readonly emphasis?: boolean;
};

type Run = {
  /** First token of the run. */
  readonly start: number;
  /** One past the last token, trailing punctuation included. */
  readonly end: number;
  readonly letters: number;
  /** Whether the run's last letter or a token after it is punctuation. */
  readonly marked: boolean;
};

const wordKey = (word: string): string =>
  normalizeUnicode(word, "NFC").toLowerCase();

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

/** A gap other than the one between two letters, or the edge of the text. */
const isWideGap = (gap: string | undefined): boolean =>
  gap === undefined || gap !== LETTER_GAP;

/** Maximal runs of single letters joined by single spaces. */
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

/**
 * Whether a run's letters are words a sentence writes in a row: one-letter
 * words, each but the last a conjunction (`a v`, `i o`, `a i v`).
 */
const isRowOfWords = (letters: readonly string[]): boolean =>
  letters.every(
    (letter, index) =>
      ONE_LETTER_WORDS.has(letter) &&
      (index === letters.length - 1 || ONE_LETTER_CONJUNCTIONS.has(letter)),
  );

/**
 * A short run that wide gaps set apart and that no row of words spells: in
 * lowercase, since a capital is an initial (`v L.`), and with no mark on
 * its last letter, since that is an abbreviation (`a č.`).
 */
const isSetApartRun = (tokens: readonly Token[], run: Run): boolean => {
  const letters = lettersOf(tokens, run);
  return (
    isWideGap(run.start === 0 ? undefined : tokens[run.start]?.gap) &&
    isWideGap(tokens[run.end]?.gap) &&
    !run.marked &&
    tokens
      .slice(run.start, run.start + run.letters)
      .every(({ text }) => LOWERCASE_LETTER_RE.test(text)) &&
    letters.some((letter) => !ONE_LETTER_WORDS.has(letter))
  );
};

/**
 * A short run in a text that spaces a long word elsewhere: lowercase, no
 * mark on its last letter, a wide gap on at least one side, and not a row
 * of words. A file's text layer keeps the gaps only roughly (`Žalobcovi
 * s a náhrada …  n e p r i z n á v a.`), so one side is enough.
 */
const isShortRunOfSpacedText = (tokens: readonly Token[], run: Run): boolean =>
  !run.marked &&
  (isWideGap(run.start === 0 ? undefined : tokens[run.start]?.gap) ||
    isWideGap(tokens[run.end]?.gap)) &&
  tokens
    .slice(run.start, run.start + run.letters)
    .every(({ text }) => LOWERCASE_LETTER_RE.test(text)) &&
  !isRowOfWords(lettersOf(tokens, run));

const HEADING_WORDS = new Set(["decisão", "despacho", "usnesení", "rozsudek"]);

const LATIN_POINT_LABELS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

// A continuous line of letters can be a whole passage with
// its word gaps lost. Beyond this bound, longer than the compounds courts
// write, require independent evidence.
const MAX_UNWITNESSED_LINE = 30;

// Isolated queries can be excerpts from a list of parties or points.
const PARTY_LETTERS =
  /^(?:[wz]?\p{Lu}(?:[aix][wz]?\p{Lu})+[aiswz]?|\p{Lu}{2,}[ai][wz])$/u;
const POINT_LETTERS = /^(?<first>[a-h])i(?<second>[a-h])[iwz]$/u;

/** Two points of a list in order and the word after them (`b i d w`). */
const isPointRow = (word: string): boolean => {
  const { first, second } = POINT_LETTERS.exec(word)?.groups ?? {};
  return first !== undefined && second !== undefined && first < second;
};

const TITLE_SEQUENCE = /^(?:\p{Lu}\p{Ll}{2,}){2,}$/u;

// Words that link the parts of a Slovak, Czech or Polish court formula. None
// begins or ends an ordinary word built on a court word, but for the `je` of
// verb endings (`wyrok·uje`, `uznáva·je`), which splitAfter tells apart.
const LINKS: ReadonlySet<string> = new Set(
  courtWordsIn(`je sa sú čím tým má majú bolo súd podľa alebo podmienečne
    neodkladne aby jest są się oraz`),
);
// These also begin or end ordinary words (`na·řízení`, `výrok·u`), so they
// carry a split on but never prove one.
const AFFIXES: ReadonlySet<string> = new Set([
  ...ONE_LETTER_WORDS,
  ...courtWordsIn("nie proti bez na za do od po vo so ku ke se si"),
]);
// These end ordinary words (`proto·že`, `winne·mu`) but begin none.
const ENDINGS: ReadonlySet<string> = new Set(["že", "mu"]);
// `nie je`, and `za vinného` (guilty): the ordinary word for fault is written
// with one n (`zavinený`, `zaviněný`).
const LOST_GAP = /^(?:nie(?:je|sú)|zavinn\p{L}+)$/u;
// Prepositions no court word takes as an ending. A `k` ends nouns and verbs
// after these vowels (`vinník`, `kötelezik`, `bírók`).
const FINAL_PREPOSITION = /(?:(?<![iíóé])k|[vz])$/u;
// No ending of the three languages is an `a` after another vowel.
const FINAL_CONJUNCTION = /[aáeéěiíoóuúůyý]a$/u;

/** What a split has shown so far. Two words, one a court word, prove it. */
type Split = "none" | "link" | "court" | "proved";

const AFTER_LINK = {
  none: "link",
  link: "link",
  court: "proved",
  proved: "proved",
} as const satisfies Record<Split, Split>;

type PieceOptions = {
  split: Split;
  piece: string;
  start: number;
  /** Whether the letters before the piece end a verb stem (`-uje`, `-vaje`). */
  afterStem: boolean;
};

/** The split after one more piece, or null where the piece is no known word. */
const splitAfter = ({
  split,
  piece,
  start,
  afterStem,
}: PieceOptions): Split | null => {
  if (WHOLE_WORDS.has(piece)) {
    // A prefix stands before a verb or noun, never before its negation.
    return split === "none" && !(start > 0 && piece.startsWith("ne"))
      ? "court"
      : "proved";
  }
  // The `je` of a verb ending carries a split on but proves none.
  if (piece === "je" && afterStem) {
    return split;
  }
  if (LINKS.has(piece) || (start === 0 && ENDINGS.has(piece))) {
    return AFTER_LINK[split];
  }
  return AFFIXES.has(piece) || ENDINGS.has(piece) ? split : null;
};

/**
 * Whether a run is several words whose gaps the print lost. Checks every
 * split of its at most 64 letters and never cuts a known inflection.
 */
export const readsAsSeveralWords = (
  key: string,
  wideRight: boolean,
): boolean => {
  if (key.length > MAX_SPACED_WORD_LENGTH || WHOLE_WORDS.has(key)) {
    return false;
  }
  if (LOST_GAP.test(key)) {
    return true;
  }
  if (WHOLE_WORDS.has(key.slice(0, -1))) {
    if (FINAL_CONJUNCTION.test(key)) {
      return true;
    }
    if (FINAL_PREPOSITION.test(key)) {
      return !wideRight;
    }
  }
  const splits: Set<Split>[] = [new Set(["none"])];
  for (let start = 0; start < key.length; start++) {
    for (const split of splits[start] ?? []) {
      for (let end = start + 1; end <= key.length; end++) {
        const next = splitAfter({
          split,
          piece: key.slice(start, end),
          start,
          // A noun in `-áva` before `je` is a sentence (`práva je`).
          afterStem: /(?:u|(?<!r[aá])va)$/u.test(key.slice(0, start)),
        });
        if (next !== null) {
          splits[end] = (splits[end] ?? new Set()).add(next);
        }
      }
    }
  }
  return splits[key.length]?.has("proved") === true;
};

const isSingleHeading = (word: string): boolean =>
  !LATIN_POINT_LABELS.includes(word) &&
  !TITLE_SEQUENCE.test(word) &&
  !PARTY_LETTERS.test(word) &&
  !isPointRow(word);

const hasInlineEmphasis = (
  tokens: readonly Token[],
  run: Run,
  word: string,
): boolean => {
  const key = word.toLowerCase();
  const after = tokens[run.end];
  const left = isWideGap(tokens[run.start]?.gap);
  const right = isWideGap(after?.gap);
  // A comma or stop spaced as another letter closes emphasis. An
  // attached stop alone is also common on initials and abbreviations.
  const last = tokens[run.end - 1]?.text ?? "";
  const spacedMark = /^[.,]$/u.test(last);
  return (
    (!left && spacedMark && !ONE_LETTER_WORDS.has(key.slice(-1))) ||
    (right &&
      last.endsWith(".") &&
      /\p{M}$/u.test(normalizeUnicode(key, "NFD"))) ||
    (/^\p{Lu}/u.test(word) && (right || run.marked)) ||
    (left && (last.endsWith(":") || after?.text.startsWith(":") === true))
  );
};

const hasPrintedGap = (gap: string | undefined): boolean =>
  gap !== undefined && isWideGap(gap) && !gap.includes("\n");

const isAttested = (
  key: string,
  { spacedWords, documentWords }: LetterSpacingOptions,
): boolean =>
  spacedWords?.has(key) === true || (documentWords?.get(key) ?? 0) > 0;

type WordEvidence = "strong" | "retained" | "none";

// A heading may run straight into the first sentence. In prose a colon
// distinguishes an attested heading from a row of initials.
const headingEvidence = (
  tokens: readonly Token[],
  run: Run,
  key: string,
): WordEvidence => {
  const next = tokens[run.end]?.text ?? "";
  if (
    (HEADING_WORDS.has(key) && /^\p{Lu}/u.test(next)) ||
    (isWideGap(tokens[run.start]?.gap) && /^[–—-]$/u.test(next))
  ) {
    return "strong";
  }
  return WHOLE_WORDS.has(key) && tokens[run.end - 1]?.text.endsWith(":")
    ? "retained"
    : "none";
};

// No word of two letters is written without a vowel; an abbreviation is.
const CONSONANT_PAIR = /^[^\P{Ll}aáąäeéęěiíoóôöőuúůüűyý]{2}$/u;

const interruptsTracking = (
  tokens: readonly Token[],
  run: Run,
  key: string,
) => {
  if (WHOLE_WORDS.has(key)) {
    return false;
  }
  // Only a letter gap leaves the run and its neighbour one word.
  const closeBefore = tokens[run.start]?.gap === LETTER_GAP;
  const closeAfter = !run.marked && tokens[run.end]?.gap === LETTER_GAP;
  // The run is the rest of a court word its neighbour begins or ends, as in
  // `Od ů v o d n ě n í`: joined alone it would spell no word.
  const before = wordKey(tokens[run.start - 1]?.text ?? "");
  const after = wordKey(tokens[run.end]?.text ?? "");
  if (
    (closeBefore && WHOLE_WORDS.has(before + key)) ||
    (closeAfter && WHOLE_WORDS.has(key + after))
  ) {
    return true;
  }
  // A pair between tracked fragments can interrupt one word (spá ch al). The
  // letters behind it are its fragment unless they are words of their own
  // (`smlouvy čl a text`, `smlouvy čl a v Praze`). A wide gap ends the word.
  const goesOn = (pair: number, step: -1 | 1): boolean => {
    for (const index of [pair + step, pair + 2 * step]) {
      const letter = tokens[index]?.text ?? "";
      const gap = tokens[step === 1 ? index : index + 1]?.gap;
      if (gap !== LETTER_GAP || !LOWERCASE_LETTER_RE.test(letter)) {
        return false;
      }
      if (!ONE_LETTER_WORDS.has(letter)) {
        return true;
      }
    }
    return false;
  };
  const isPair = (index: number) =>
    CONSONANT_PAIR.test(tokens[index]?.text ?? "");
  return (
    (closeAfter && isPair(run.end) && goesOn(run.end, 1)) ||
    (closeBefore && isPair(run.start - 1) && goesOn(run.start - 1, -1))
  );
};

const VOWEL = /[aeiouy]/iu;
/** An `r` or `l` between consonants carries a syllable (`ČTVRT`). */
const SYLLABIC = /[^aeiouy][rl][^aeiouy]/iu;

/**
 * Points of a list in order: with gaps (`a b d e`), or without one round a
 * conjunction (`a i b c`). `bieg` rises too, but leaves letters out.
 */
const isRisingPoints = (word: string): boolean => {
  const lower = word.toLowerCase();
  const letters = lower.replaceAll("i", "");
  const points = Array.from(letters);
  return (
    (letters === lower || LATIN_POINT_LABELS.includes(letters.toUpperCase())) &&
    points.length >= 3 &&
    points.every(
      (point, index) =>
        /^[a-h]$/u.test(point) && point > (points[index - 1] ?? ""),
    )
  );
};

/** Two function words whose gap the print lost (`je to`, `že sa`). */
const FUNCTION_PAIR = /^(je|sa|se|sú|to|že)(?!\1)(?:je|sa|se|sú|to|že)$/u;

/**
 * Capitals tracked unevenly (`H A T Á R O ZA T`): the run is a word's part. A
 * lone letter beyond the short piece tells it from an abbreviation (`ČR`).
 */
const besideCapitalPiece = (tokens: readonly Token[], run: Run): boolean =>
  (
    [
      [run.end, run.end + 1, run.end, run.end + 1],
      [run.start - 1, run.start - 2, run.start, run.start - 1],
    ] as const
  ).some(
    ([piece, letter, nearGap, farGap]) =>
      /^\p{Lu}{2,3}$/u.test(tokens[piece]?.text ?? "") &&
      /^\p{Lu}\p{M}*[.,:;]?$/u.test(tokens[letter]?.text ?? "") &&
      tokens[nearGap]?.gap === LETTER_GAP &&
      tokens[farGap]?.gap === LETTER_GAP,
  );

// Up to five capitals between narrow gaps are as likely the initials of
// parties; a wide gap or the block's edge sets a word apart.
const MIN_CAPITAL_WORD = 6;

/**
 * Whether the letters can be one word. Rows of initials, point labels and
 * one-letter words spell none; whatever else the published reading joined
 * stays joined.
 */
const spellsWord = (word: string): boolean => {
  const letters = normalizeUnicode(word, "NFD").replaceAll(/\p{M}/gu, "");
  const voweled = VOWEL.test(letters);
  // Four letters are as often variables (`x y z q`); only the longer runs
  // join on their length.
  const plausible =
    word.length > STRONG_RUN_LETTERS
      ? voweled || SYLLABIC.test(letters) || word !== word.toUpperCase()
      : voweled &&
        !/q/iu.test(word) &&
        !LATIN_POINT_LABELS.includes(word.toUpperCase()) &&
        !FUNCTION_PAIR.test(word);
  return (
    plausible &&
    !isRisingPoints(word) &&
    isSingleHeading(word) &&
    !isRowOfWords(Array.from(word.toLowerCase()))
  );
};

/**
 * Titles, companies, courts and codes with a capital inside, in the one
 * spelling they are printed in. Any other inner capital begins a word.
 */
const MIXED_CASE_WORDS: ReadonlySet<string> = new Set([
  "ArbGG",
  "BGBl",
  "BVerfG",
  "BVerwG",
  "BayObLG",
  "DrSc",
  "EStG",
  "GmbH",
  "ICDr",
  "JUDr",
  "KGaA",
  "KSčM",
  "MUDr",
  "MVDr",
  "PaedDr",
  "PhDr",
  "PhMr",
  "PharmDr",
  "RNDr",
  "RSDr",
  "StGB",
  "ThDr",
  "ThLic",
  "VwGO",
]);

type CapitalRun = {
  tokens: readonly Token[];
  run: Run;
  word: string;
  /** Whether a wide gap or the block's edge is on one side at least. */
  apart: boolean;
};

const capitalEvidence = ({
  tokens,
  run,
  word,
  apart,
}: CapitalRun): WordEvidence => {
  const key = word.toLowerCase();
  const heading = headingEvidence(tokens, run, key);
  if (heading !== "none" || interruptsTracking(tokens, run, key)) {
    return heading;
  }
  if (WHOLE_WORDS.has(key)) {
    return "retained";
  }
  // The last capital can begin the prose after a heading (`DECISÃO A parte`).
  const headingAndLetter =
    /[aeio]$/u.test(key) && HEADING_WORDS.has(key.slice(0, -1));
  return (run.letters >= MIN_CAPITAL_WORD || apart) &&
    spellsWord(word) &&
    !headingAndLetter &&
    !besideCapitalPiece(tokens, run)
    ? "retained"
    : "none";
};

const wordEvidence = (
  tokens: readonly Token[],
  run: Run,
  options: LetterSpacingOptions,
): WordEvidence => {
  if (run.letters > MAX_SPACED_WORD_LENGTH) {
    return "none";
  }
  const word = normalizeUnicode(
    tokens
      .slice(run.start, run.start + run.letters)
      .map(({ text }) => text)
      .join("")
      .replaceAll(MARKS_RE, ""),
    "NFC",
  );
  const key = word.toLowerCase();
  const before = tokens[run.start]?.gap;
  const after = tokens[run.end];
  const left = isWideGap(before);
  const right = isWideGap(after?.gap);
  const separated =
    (run.start > 0 && hasPrintedGap(before)) || hasPrintedGap(after?.gap);
  if (readsAsSeveralWords(key, right)) {
    return "none";
  }
  const witnessed = isAttested(key, options);
  if (left && right) {
    return separated ||
      ((run.letters <= MAX_UNWITNESSED_LINE || witnessed) &&
        isSingleHeading(word))
      ? "strong"
      : "none";
  }
  if (MIXED_CASE_WORDS.has(word)) {
    return "retained";
  }
  if (word === word.toUpperCase()) {
    return capitalEvidence({ tokens, run, word, apart: left || right });
  }
  // A capital inside the run is an initial or another word.
  if (!/^\p{Lu}?[\p{Ll}\p{M}]+$/u.test(word)) {
    return "none";
  }
  if (witnessed || separated || hasInlineEmphasis(tokens, run, word)) {
    return "strong";
  }
  return WHOLE_WORDS.has(key) ||
    (spellsWord(word) && !interruptsTracking(tokens, run, key))
    ? "retained"
    : "none";
};

/**
 * One word's capitals: none, all, or the first alone. A letter without case
 * (`Srª`) fits each, and `ß` stands among capitals as well (`DAß`).
 */
const ONE_WORD_CASE = /^(?:\p{Lu}?[\p{Ll}\p{Lo}]+|[\p{Lu}\p{Lo}ß]+)$/u;

/**
 * Two points and their conjunction (`z punktów a i b`). `die` and `fig` have
 * the same shape and are words.
 */
const JOINED_POINTS: ReadonlySet<string> = new Set(["aib", "bic", "cid"]);

/**
 * Whether a run of two or three letters can be one word (`má`, `že`, `trh`):
 * a word has a vowel or a syllabic `r` or `l` and the capitals of one word
 * (`Č R v` has not), and the first points of a list (`a b`, `a b c`) spell
 * none.
 */
const spellsShortWord = (tokens: readonly Token[], run: Run): boolean => {
  const printed = tokens
    .slice(run.start, run.start + run.letters)
    .map(({ text }) => text.replaceAll(MARKS_RE, ""))
    .join("");
  const word = printed.toLowerCase();
  const letters = normalizeUnicode(word, "NFD").replaceAll(/\p{M}/gu, "");
  return (
    ONE_WORD_CASE.test(normalizeUnicode(printed, "NFC")) &&
    (VOWEL.test(letters) || SYLLABIC.test(letters)) &&
    word !== "ab" &&
    !JOINED_POINTS.has(printed) &&
    !isRisingPoints(word)
  );
};

/**
 * Most words a short run may sit from a long spaced word, every gap between
 * them wide: `s e   mu   v r a c í` is one spaced phrase.
 */
const MAX_WORDS_TO_SPACED_WORD = 2;

/**
 * Whether a short run belongs to the spaced phrase of a long spaced word:
 * no mark on its last letter (`v r.` is an abbreviation), wide gaps on both
 * of its sides, and a chain of wide gaps over at most
 * {@link MAX_WORDS_TO_SPACED_WORD} words to a long spaced word.
 */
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

const containsOrdinaryWords = (tokens: readonly Token[]): boolean =>
  tokens.some(
    ({ text }) =>
      !LETTER_RE.test(text) &&
      !MARKED_LETTER_RE.test(text) &&
      !TRAILING_MARK_RE.test(text),
  );

type NeighbourOptions = {
  runs: readonly Run[];
  tokens: readonly Token[];
  spaced: boolean[];
  ordinaryRuns: ReadonlySet<Run>;
};

const includeNeighbours = ({
  runs,
  tokens,
  spaced,
  ordinaryRuns,
}: NeighbourOptions): Run[] => {
  // A run right beside a spaced word, across a wide gap, is part of the
  // spaced phrase. One pass each way reaches every chain.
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

/** Runs selected by typography alone, as in the published reading. */
const typographicRunsOf = (
  tokens: readonly Token[],
  runs: readonly Run[],
  options: LetterSpacingOptions,
): Run[] => {
  const hasOrdinaryWords = containsOrdinaryWords(tokens);
  // In a text that is all single letters there is no prose to protect.
  const ordinaryRuns = new Set(
    hasOrdinaryWords || options.setApart === true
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
      options.emphasis === true ||
      (!ordinaryRuns.has(run) &&
        (run.letters >= STRONG_RUN_LETTERS ||
          inSpacedPhrase(run, tokens, strongTokens) ||
          (spacesWords && isShortRunOfSpacedText(tokens, run)) ||
          (options.setApart === true && isSetApartRun(tokens, run)))),
  );
  return includeNeighbours({ runs, tokens, spaced, ordinaryRuns });
};

/** The runs that are spaced words. */
const spacedRunsOf = (
  tokens: readonly Token[],
  runs: readonly Run[],
  options: LetterSpacingOptions,
): Run[] => {
  if (options.reading === "published") {
    return typographicRunsOf(tokens, runs, options);
  }
  // Evidence can veto only complete runs selected by the published reader.
  const candidates = typographicRunsOf(tokens, runs, options);
  const ordinaryRuns = new Set<Run>();
  const strongRuns = new Set<Run>();
  // Typography already joined every non-list run of four or more letters.
  // Restore only the run itself, after its neighbours have been decided.
  const retained: Run[] = [];
  for (const run of candidates) {
    // A quote attached to either end can hide a letter from the tokenizer.
    const after = tokens[run.end];
    if (
      (tokens[run.start]?.gap === LETTER_GAP &&
        /^[„“«"‘(]\p{L}\p{M}*$/u.test(tokens[run.start - 1]?.text ?? "")) ||
      (after?.gap === LETTER_GAP && /^\p{L}\p{M}*[“”»"’)]/u.test(after.text))
    ) {
      ordinaryRuns.add(run);
    } else if (run.letters >= STRONG_RUN_LETTERS) {
      const evidence = wordEvidence(tokens, run, options);
      switch (evidence) {
        case "strong":
          strongRuns.add(run);
          break;
        case "retained":
          retained.push(run);
          ordinaryRuns.add(run);
          break;
        case "none":
          ordinaryRuns.add(run);
          break;
      }
    } else if (
      tokens[run.end]?.gap === LETTER_GAP &&
      !spellsShortWord(tokens, run)
    ) {
      // A neighbouring spaced word cannot supply the missing boundary
      // between an arbitrary short run and the prose that follows.
      ordinaryRuns.add(run);
    }
  }
  const strongTokens = new Set(
    [...strongRuns].flatMap((run) => [run.start, run.end - 1]),
  );
  const retainedTokens = new Set(
    retained.flatMap((run) => [run.start, run.end - 1]),
  );
  // A retained word keeps its own join whatever stands beside it. What it
  // lends a short run is only what a word can take: letters that spell one.
  const besideRetained = (run: Run): boolean =>
    spellsShortWord(tokens, run) &&
    (inSpacedPhrase(run, tokens, retainedTokens) ||
      (isWideGap(tokens[run.end]?.gap) && retainedTokens.has(run.end)) ||
      (isWideGap(tokens[run.start]?.gap) && retainedTokens.has(run.start - 1)));
  const spaced = candidates.map(
    (run) =>
      !ordinaryRuns.has(run) &&
      (strongRuns.has(run) ||
        options.emphasis === true ||
        inSpacedPhrase(run, tokens, strongTokens) ||
        besideRetained(run) ||
        // A digraph can interrupt tracking. Retain the short ending
        // only after a tracked stem and the printed digraph itself.
        (tokens[run.start - 1]?.text === "ch" &&
          tokens[run.start - 1]?.gap === LETTER_GAP &&
          tokens[run.start]?.gap === LETTER_GAP &&
          strongTokens.has(run.start - 2) &&
          isShortRunOfSpacedText(tokens, run)) ||
        // A text that spaces one word can space a short one any number of
        // words away (`m á  voči žalovanému  n á r o k`).
        (strongRuns.size + retained.length > 0 &&
          isShortRunOfSpacedText(tokens, run) &&
          spellsShortWord(tokens, run)) ||
        (options.setApart === true && isSetApartRun(tokens, run))),
  );
  const selected = includeNeighbours({
    runs: candidates,
    tokens,
    spaced,
    ordinaryRuns,
  });
  return retained.length === 0 ? selected : selected.concat(retained);
};

const CHUNK_RE = /^(?<letters>\p{L}[\p{L}\p{M}]*)(?<mark>[.,:;!?]*)$/u;

type Chunk = { readonly letters: string; readonly mark: string };

const chunkOf = (token: Token | undefined): Chunk | undefined => {
  const groups = CHUNK_RE.exec(token?.text ?? "")?.groups;
  const letters = groups?.["letters"];
  return letters === undefined
    ? undefined
    : { letters, mark: groups?.["mark"] ?? "" };
};

/** Letters, not code units: a decomposed `ú` is one letter. */
const letterCount = (text: string): number =>
  text.match(/\p{L}/gu)?.length ?? 0;

/** A letter standing alone that no one-letter word spells: a piece of one. */
const isFragment = (letters: string): boolean =>
  LOWERCASE_LETTER_RE.test(letters) && !ONE_LETTER_WORDS.has(wordKey(letters));

// The published witness rule also accepts uncased single letters.
const isWitnessFragment = (
  normalized: string,
  reading: LetterSpacingOptions["reading"],
) =>
  reading === "published"
    ? LETTER_RE.test(normalized) && !ONE_LETTER_WORDS.has(normalized)
    : isFragment(normalized);

/** Fewest chunks an unattested uneven word has; `x denně` is two words. */
const MIN_UNATTESTED_CHUNKS = 3;

/**
 * Most letters one piece of an unattested uneven word has. The pieces a
 * file's text layer cuts a spaced word into are short (`azu`, `evyh`,
 * `ôvod`); a longer word the document prints once is ordinary prose.
 */
const MAX_UNATTESTED_PIECE_LETTERS = 5;

/** Most letters the first piece has when it is not a fragment (`Pou`). */
const MAX_LEADING_PIECE_LETTERS = 3;

/**
 * Whether the chunks read as one word the document never prints whole:
 * they carry a fragment, at least two pieces are fragments or printed
 * nowhere else, every piece is short and every piece longer than two
 * letters is printed nowhere else, and the first piece is no word of the
 * document. The caller has checked that a gap or a mark ends them.
 */
const isUnattestedSpacedWord = (
  chunks: readonly Chunk[],
  reading: LetterSpacingOptions["reading"],
  counts: ReadonlyMap<string, number>,
): boolean => {
  const rare = (letters: string) => (counts.get(wordKey(letters)) ?? 0) <= 1;
  const size = letterCount;
  const [first] = chunks;
  if (first === undefined || chunks.length < MIN_UNATTESTED_CHUNKS) {
    return false;
  }
  const fragments = chunks.filter(({ letters }) => isFragment(letters));
  const pieces = chunks.filter(
    ({ letters }) =>
      isFragment(letters) || (size(letters) > 1 && rare(letters)),
  );
  return (
    chunks.some(({ letters }) => size(letters) > 1) &&
    pieces.length >= 2 &&
    // A single interior label beside ordinary words remains a label,
    // even if the whole string also happens to be a word (je n a tom).
    (reading === "published"
      ? fragments.length > 0
      : isFragment(first.letters) || fragments.length >= 2) &&
    chunks.every(
      ({ letters }) =>
        size(letters) <= MAX_UNATTESTED_PIECE_LETTERS &&
        (size(letters) <= 2 || rare(letters)),
    ) &&
    (isFragment(first.letters) ||
      (size(first.letters) > 1 &&
        size(first.letters) <= MAX_LEADING_PIECE_LETTERS &&
        rare(first.letters))) &&
    chunks.reduce((sum, { letters }) => sum + size(letters), 0) >=
      STRONG_RUN_LETTERS
  );
};

/**
 * Whether a word starts at `start`: at the edge of the text, after a wide
 * gap or a mark, or after a word the document prints more than once. A
 * piece the document prints nowhere else before it (`poru šen é`) means the
 * word started earlier.
 */
const opensWord = (
  tokens: readonly Token[],
  start: number,
  counts: ReadonlyMap<string, number>,
): boolean => {
  const previous = chunkOf(tokens[start - 1]);
  return (
    start === 0 ||
    tokens[start]?.gap !== LETTER_GAP ||
    previous?.mark !== "" ||
    (counts.get(wordKey(previous.letters)) ?? 0) > 1
  );
};

type ChunkRead = {
  readonly chunks: readonly Chunk[];
  /** The last chunk of the longest attested reading; `start` when none. */
  readonly attestedEnd: number;
  /** Whether a gap, a mark or the end of the text ends the chunks. */
  readonly closed: boolean;
};

/** The chunks joined by single spaces from `start`, as far as one word goes. */
const readChunks = (
  tokens: readonly Token[],
  start: number,
  options: LetterSpacingOptions,
): ChunkRead => {
  const chunks: Chunk[] = [];
  let joined = "";
  let markedFragment = false;
  let fragments = 0;
  let hasChunk = false;
  let attestedEnd = start;
  for (let index = start; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined || (index > start && token.gap !== LETTER_GAP)) {
      return { chunks, attestedEnd, closed: true };
    }
    const chunk = chunkOf(token);
    if (
      chunk === undefined ||
      (index > start && !/^\p{Ll}/u.test(chunk.letters))
    ) {
      // A trailing mark set one space apart still ends the word.
      return { chunks, attestedEnd, closed: TRAILING_MARK_RE.test(token.text) };
    }
    chunks.push(chunk);
    const normalized = wordKey(chunk.letters);
    // A witness can coincide with two words or a point label and a
    // word (lit. c oraz / coraz). Require a marked fragment (m ů že)
    // or multiple fragments (sú l ad e). A single fragment can also
    // open a tracked word ending in a separate vowel (b ol o).
    if (isWitnessFragment(normalized, options.reading)) {
      fragments++;
    }
    markedFragment ||=
      isFragment(normalized) &&
      /\p{M}/u.test(normalizeUnicode(normalized, "NFD"));
    hasChunk ||= !LETTER_RE.test(normalized);
    joined += normalized;
    if (joined.length > MAX_SPACED_WORD_LENGTH) {
      return { chunks, attestedEnd, closed: false };
    }
    if (
      index > start &&
      hasChunk &&
      ((((options.reading === "published" && fragments > 0) ||
        markedFragment ||
        fragments >= 2 ||
        (chunks.length >= 3 &&
          isFragment(chunks.at(0)?.letters ?? "") &&
          LETTER_RE.test(normalized))) &&
        (options.documentWords?.get(joined) ?? 0) > 0) ||
        options.spacedWords?.has(joined) === true)
    ) {
      attestedEnd = index;
    }
    if (chunk.mark !== "") {
      return { chunks, attestedEnd, closed: true };
    }
  }
  return { chunks, attestedEnd, closed: true };
};

/**
 * Uneven chunks need an intact witness and fragment evidence, an
 * independently recognized section marker, or the shape of
 * {@link isUnattestedSpacedWord}. Leave all-single-letter runs to the run
 * reader: repairing their prefixes first would hide the evidence for the
 * rest of that run.
 */
const collapseUnevenChunks = (
  text: string,
  options: LetterSpacingOptions,
): string => {
  const { tokens, tail } = tokensOf(text);
  // A rare piece next to a row of single letters is not evidence that
  // the row belongs to it. Only an intact witness can bridge that edge.
  const runs = runsOf(tokens);
  const interior = new Set(
    runs.flatMap(({ start, letters }) =>
      Array.from({ length: letters - 1 }, (_, index) => start + index + 1),
    ),
  );
  const uniform = new Set(
    runs
      .filter(({ letters }) => letters >= STRONG_RUN_LETTERS)
      .flatMap(({ start, letters }) =>
        Array.from({ length: letters }, (_, i) => start + i),
      ),
  );
  const counts = options.documentWords;
  let result = "";
  for (let start = 0; start < tokens.length; start += 1) {
    const first = tokens[start];
    if (first === undefined) {
      continue;
    }
    const { chunks, attestedEnd, closed } = readChunks(tokens, start, options);
    // The whole word up to the gap or mark that ends it, over a short
    // attested prefix (`p ri k azu je` is `prikazuje`, not `pri k azu je`);
    // a whole word the document prints (`m ů že` is `může`) stands.
    const attestedLetters = chunks
      .slice(0, attestedEnd - start + 1)
      .reduce((sum, { letters }) => sum + letterCount(letters), 0);
    const unattested =
      counts !== undefined &&
      closed &&
      (attestedEnd === start || attestedLetters < STRONG_RUN_LETTERS) &&
      opensWord(tokens, start, counts) &&
      isUnattestedSpacedWord(chunks, options.reading, counts) &&
      (options.reading === "published" ||
        (!(
          first.gap === LETTER_GAP &&
          LETTER_RE.test(first.text) &&
          LETTER_RE.test(tokens[start - 1]?.text ?? "")
        ) &&
          !chunks.some((_, index) => uniform.has(start + index))));
    let end = unattested ? start + chunks.length - 1 : attestedEnd;
    // Even an intact witness can spell a prefix of a longer tracked word.
    if (
      options.reading !== "published" &&
      (interior.has(start) || interior.has(end + 1))
    ) {
      end = start;
    }
    result += first.gap;
    result += tokens
      .slice(start, end + 1)
      .map(({ text: chunk }) => chunk)
      .join("");
    const punctuation = tokens[end + 1];
    if (
      end > start &&
      punctuation?.gap === LETTER_GAP &&
      TRAILING_MARK_RE.test(punctuation.text)
    ) {
      result += punctuation.text;
      end += 1;
    }
    start = end;
  }
  return result + tail;
};

/**
 * Whitespace beside a spaced word is one word gap. Only a gap of plain
 * spaces narrows: a tab or a no-break space is kept as printed.
 */
const wordGap = (gap: string): string => (/^ +$/u.test(gap) ? " " : gap);

/**
 * The text with every letter-spaced word read as the word it spells. Only
 * whitespace changes: a gap inside a spaced word is removed, a run of spaces
 * beside one becomes one space.
 */
const readSpacing = (
  text: string,
  options: LetterSpacingOptions = {},
): string => {
  const uneven =
    options.chunks === "uniform" ||
    (options.documentWords === undefined && options.spacedWords === undefined)
      ? text
      : collapseUnevenChunks(text, options);
  if (!MAY_HOLD_RUN_RE.test(uneven)) {
    return uneven;
  }
  const { tokens, tail } = tokensOf(uneven);
  const spaced = spacedRunsOf(tokens, runsOf(tokens), options);
  if (spaced.length === 0) {
    return uneven;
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

// A stricter chunk decision can expose other letters to the run reader.
// Reject a conflicting reading as a unit, never trim it at an allowed gap.
const respectsJoins = (text: string, candidate: string, published: string) => {
  if (candidate === published || candidate === text) {
    return true;
  }
  const allowed = new Set(removedWhitespace({ text, folded: published }));
  return removedWhitespace({ text, folded: candidate }).every((index) =>
    allowed.has(index),
  );
};

export const collapseLetterSpacing = (
  text: string,
  options: LetterSpacingOptions = {},
): string => {
  const result = readSpacing(text, options);
  if (
    result === text ||
    options.reading === "published" ||
    (options.documentWords === undefined && options.spacedWords === undefined)
  ) {
    return result;
  }
  const published = readSpacing(text, {
    ...options,
    reading: "published",
    chunks: "uneven",
  });
  return respectsJoins(text, result, published) ? result : text;
};

/** Whether a source node consists entirely of letter-spaced emphasis. */
export const isLetterSpacedEmphasis = (text: string): boolean => {
  const { tokens } = tokensOf(text);
  const last = tokens.at(-1);
  const letters =
    last !== undefined && TRAILING_MARK_RE.test(last.text)
      ? tokens.slice(0, -1)
      : tokens;
  return (
    letters.length >= WEAK_RUN_LETTERS &&
    letters.every(
      ({ text: token }, index) =>
        LETTER_RE.test(token) ||
        (index === letters.length - 1 && MARKED_LETTER_RE.test(token)),
    )
  );
};

/**
 * How many times the texts print each word, lowercased in NFC: the evidence
 * {@link LetterSpacingOptions.documentWords} reads.
 */
export const documentWordCounts = (
  texts: Iterable<string>,
): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const text of texts) {
    for (const [word] of text.matchAll(/\p{L}[\p{L}\p{M}]*/gu)) {
      const key = wordKey(word);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  return counts;
};

/** A gap between two letters, and which space sets it. */
const LETTER_GAP_RE = /\p{L}\p{M}*(?<gap>[ \u00a0])(?=\p{L})/gu;

/**
 * How many gaps between two letters the texts set as a plain space, and how
 * many as a no-break space: a file that sets its word gaps as no-break
 * spaces tells itself apart this way (see {@link joinWordSeams}).
 */
export const letterGapCounts = (
  texts: Iterable<string>,
): { plain: number; noBreak: number } => {
  let plain = 0;
  let noBreak = 0;
  for (const text of texts) {
    for (const match of text.matchAll(LETTER_GAP_RE)) {
      if (match.groups?.["gap"] === " ") {
        plain += 1;
      } else {
        noBreak += 1;
      }
    }
  }
  return { plain, noBreak };
};

/**
 * A seam inside a word: a letter (with at most a few combining marks), then
 * the lowercase rest of the word. Bounded repeats keep every match linear.
 */
const WORD_SEAM_RE = /(?<=\p{L}\p{M}{0,4}) (?=\p{Ll})/gu;

/** The word that ends a text, and the one that opens it, at most 64 letters. */
const LAST_WORD_RE = /\p{L}[\p{L}\p{M}]{0,63}$/u;
const FIRST_WORD_RE = /^\p{L}[\p{L}\p{M}]{0,63}/u;

/**
 * A text with each plain space inside a word removed, for a file that sets
 * every word gap as a no-break space: there a plain space is a seam where
 * the text layer joined two runs of one spaced word (`zru šuje`, `Pou
 * čenie:`). A plain space between two words the file prints whole
 * (`wholeWords`, lowercased in NFC) is a gap the court set (`v súde`), and
 * stays.
 */
export const joinWordSeams = (
  text: string,
  wholeWords: ReadonlySet<string>,
): string => {
  // Leave the interior and both edges of uniform runs to the run reader.
  const protectedGaps = new Set<number>();
  if (MAY_HOLD_RUN_RE.test(text)) {
    const { tokens } = tokensOf(text);
    const gaps = new Set(
      runsOf(tokens).flatMap(({ start, letters }) =>
        Array.from({ length: letters + 1 }, (_, index) => start + index),
      ),
    );
    let offset = 0;
    for (const [index, token] of tokens.entries()) {
      if (gaps.has(index)) {
        protectedGaps.add(offset);
      }
      offset += token.gap.length + token.text.length;
    }
  }
  return text.replaceAll(WORD_SEAM_RE, (seam: string, offset: number) => {
    if (protectedGaps.has(offset)) {
      return seam;
    }
    const before = LAST_WORD_RE.exec(
      text.slice(Math.max(0, offset - 64), offset),
    );
    const after = FIRST_WORD_RE.exec(text.slice(offset + 1, offset + 65));
    return before !== null &&
      after !== null &&
      wholeWords.has(wordKey(before[0])) &&
      wholeWords.has(wordKey(after[0]))
      ? seam
      : "";
  });
};

const SPACES_RE = / {2,}/gu;

// Measure each continuous sequence independently. A publisher can use
// several spaces for tracking and still leave a wider gap between words.
const relativeTracking = (text: string): string =>
  text.includes("  ")
    ? text.replaceAll(
        /(?<!\S)\p{L}\p{M}*(?: +\p{L}\p{M}*){3,}(?=[.,:;!?]|\s|$)/gu,
        (run) => {
          let width = Infinity;
          for (const [gap] of run.matchAll(/ +/gu)) {
            if (gap.length === 1) {
              return run;
            }
            width = Math.min(width, gap.length);
          }
          return run.replaceAll(/ +/gu, (gap) =>
            gap.length === width ? LETTER_GAP : gap,
          );
        },
      )
    : text;

// Squeezing "b u  d e" would make the next reader see a different word.
// Keep the boundary when the squeezed form would invite a new join.
const renderGaps = (text: string): string => {
  if (!text.includes("  ")) {
    return text;
  }
  const squeezed = text.replaceAll(SPACES_RE, " ");
  return collapseLetterSpacing(squeezed) === squeezed ? squeezed : text;
};

// Increasing tracking widths can expose just one group per pass. Keep
// the original if the reading has not stabilized, so re-folding is safe.
const MAX_TRACKING_PASSES = 4;

// Single-entry cache: the role vocabularies re-fold the same line text in
// sequence while classifying it. A pure function, so caching only the most
// recent call is always correct.
let lastInput: string | undefined;
let lastResult: string | undefined;
let lastPublishedInput: string | undefined;
let lastPublishedResult: string | undefined;

/** The published fold, repeated until it changes nothing. */
const collapsePublishedLetters = (text: string): string => {
  if (text === lastPublishedInput && lastPublishedResult !== undefined) {
    return lastPublishedResult;
  }
  let current = text;
  for (;;) {
    const next = collapseLetterSpacing(current, {
      reading: "published",
    }).replaceAll(SPACES_RE, " ");
    if (next === current) {
      break;
    }
    current = next;
  }
  lastPublishedInput = text;
  lastPublishedResult = current;
  return current;
};

/**
 * The search and comparison form of a text: {@link collapseLetterSpacing}
 * with layout spaces squeezed after reading the printed boundaries.
 *
 * A significant wide gap survives so a subsequent fold sees the same words.
 */
export const collapseSpacedLetters = (
  text: string,
  reading?: LetterSpacingOptions["reading"],
): string => {
  if (reading === "published") {
    return collapsePublishedLetters(text);
  }
  if (text === lastInput && lastResult !== undefined) {
    return lastResult;
  }
  let result = text;
  for (let pass = 1; pass <= MAX_TRACKING_PASSES; pass++) {
    const next = renderGaps(collapseLetterSpacing(relativeTracking(result)));
    if (next === result) {
      break;
    }
    result = pass === MAX_TRACKING_PASSES ? text : next;
  }
  // With mixed tracking widths a later pass can expose different runs.
  // The published fold bounds the whole reading, including those passes.
  if (
    text.includes("  ") &&
    result !== text &&
    !respectsJoins(text, result, collapsePublishedLetters(text))
  ) {
    result = text;
  }
  lastInput = text;
  lastResult = result;
  return lastResult;
};

/** Parser evidence is available only at ingestion. The default projection
 * uses exactly the search fold, then renders hard spaces as word separators.
 */
export const collapsePrintedSpacing = (
  text: string,
  options?: LetterSpacingOptions,
): string => {
  const folded =
    options === undefined
      ? collapseSpacedLetters(text)
      : renderGaps(collapseLetterSpacing(text, options));
  if (!folded.includes("\u00a0")) {
    return folded;
  }
  const rendered = folded.replaceAll(/[ \u00a0]+/gu, " ");
  return collapseSpacedLetters(rendered) === rendered ? rendered : folded;
};

const WHITESPACE_RE = /\s/u;

/**
 * The indices of `text` whose whitespace {@link collapseSpacedLetters}
 * removes outright: the gaps inside letter-spaced words, in order. A reader
 * that leaves these undrawn, and squeezes the rest as a browser does, draws
 * the folded text; find-in-page reads them as joins rather than as word
 * boundaries.
 */
export const letterSpacingJoins = (
  text: string,
  reading?: LetterSpacingOptions["reading"],
): number[] =>
  removedWhitespace({ text, folded: collapseSpacedLetters(text, reading) });

type RemovedWhitespaceOptions = { text: string; folded: string };

const removedWhitespace = ({
  text,
  folded,
}: RemovedWhitespaceOptions): number[] => {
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
