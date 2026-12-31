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
 * reading with every run of spaces squeezed, and the reader and find-in-page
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
 * - Four letters qualify a run for inspection. It needs its own boundaries,
 *   an intact witness or a recognized court word. A rejected long run
 *   cannot lend evidence to a short one or inherit it from a neighbour.
 * - A shorter run (`s e`) is a spaced word beside one, across wide gaps, or
 *   when a reflexive particle is set apart from a spaced verb elsewhere,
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

import { COURT_WORDS } from "./court-words.js";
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
  /** The source can retain its published reading until the next parser revision. */
  readonly reading?: "word-evidence" | "cz-us-v53";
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

// These words also occur inside a sentence without any change of type.
// Match the entire run: a further letter may start the following clause.
const INLINE_WORDS = new Set([
  "rozhodl",
  "rozhodol",
  "odôvodnenie",
  "zastavuje",
  "pozastavuje",
  "nepřiznává",
  "nepriznáva",
  "priznáva",
  "povinný",
  "povinná",
  "povinní",
  "zamieta",
  "odmieta",
  "potvrdzuje",
  "schvaľuje",
  "ukladá",
  "rozvádza",
  "určuje",
  "vracia",
  "mení",
  "zaväzuje",
  "obmedzuje",
  "ustanovuje",
  "upúšťa",
  "ruší",
  "zveruje",
  "neupravuje",
  "odkazuje",
  "postupuje",
  "uznáva",
  "poučuje",
  "nariaďuje",
  "povoľuje",
  "vyhlasuje",
  "nemá",
  "možno",
  "ítéli",
  "takto",
  "zamítá",
  "odmítá",
  "zrušuje",
  "odstavce",
  "oddala",
  "oddalił",
  "postanawia",
  "uchylił",
  "teda",
  "důvodů",
  "odsudzuje",
  "sprawa",
  "práva",
  "veci",
  "zasada",
]);

const WHOLE_WORDS = new Set<string>(Object.values(COURT_WORDS).flat());

const HEADING_WORDS = new Set(["decisão", "despacho", "usnesení", "rozsudek"]);

const LATIN_POINT_LABELS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

// A continuous line of letters can be a whole passage with
// its word gaps lost. Beyond this bound require independent evidence.
const MAX_UNWITNESSED_LINE = 20;

// Isolated queries can be excerpts from a list of parties or points.
const PARTY_LETTERS =
  /^(?:[wz]?\p{Lu}(?:[aix][wz]?\p{Lu})+[aiswz]?|\p{Lu}{2,}[ai][wz])$/u;
const POINT_LETTERS = /^\p{Ll}i\p{Ll}[iwz]$/u;
const TITLE_SEQUENCE = /^(?:\p{Lu}\p{Ll}{2,}){2,}$/u;
// A missing gap after an auxiliary or a formula opener is ambiguous even
// on a line of its own. Refuse the run without inferring a split point.
const CLAUSE =
  /^(?:čím|tým|podmienečne|zatosa|zatomu)\p{Ll}{4}|\p{Ll}{4}saza\p{Ll}{3}/u;
const PREDICATE =
  /^(?:je(?:povinn|vinn)|súvinn|(?:nieje|bolo)prípust|sa(?:zastav|zamiet|zruš|vrac|uznáv))\p{Ll}+$/u;

// With the word gap lost, a preposition and adjective, two auxiliaries
// or a court word and a conjunction can look like one spaced heading.
const hasExtraWord = (key: string): boolean => {
  const prefix = key.slice(0, -1);
  return (
    /^(?:zane.+[áéý]|nie(?:je|sú)|nemá(?:právo|nárok))$/u.test(key) ||
    CLAUSE.test(key) ||
    PREDICATE.test(key) ||
    HEADING_WORDS.has(prefix) ||
    HEADING_WORDS.has(key.slice(1)) ||
    (INLINE_WORDS.has(prefix) && ONE_LETTER_WORDS.has(key.slice(-1)))
  );
};

const isSingleHeading = (word: string): boolean =>
  !LATIN_POINT_LABELS.includes(word) &&
  !TITLE_SEQUENCE.test(word) &&
  !PARTY_LETTERS.test(word) &&
  !POINT_LETTERS.test(word);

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
  // A quoted initial letter still belongs to this run. Joining only the
  // tail would make a new word without its first letter.
  if (
    !left &&
    /^[„“«"‘(]\p{L}\p{M}*$/u.test(tokens[run.start - 1]?.text ?? "")
  ) {
    return "none";
  }
  if (hasExtraWord(key)) {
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
  if (word === word.toUpperCase()) {
    return headingEvidence(tokens, run, key);
  }
  // A capital inside the run is an initial or another word.
  if (!/^\p{Lu}?[\p{Ll}\p{M}]+$/u.test(word)) {
    return "none";
  }
  if (
    INLINE_WORDS.has(key) ||
    witnessed ||
    separated ||
    hasInlineEmphasis(tokens, run, word)
  ) {
    return "strong";
  }
  return WHOLE_WORDS.has(key) ? "retained" : "none";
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

/** Runs selected by typography alone, as in the published cz-us reading. */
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
  if (options.reading === "cz-us-v53") {
    return typographicRunsOf(tokens, runs, options);
  }
  const hasOrdinaryWords = containsOrdinaryWords(tokens);
  const ordinaryRuns = new Set<Run>();
  const strongRuns = new Set<Run>();
  // Typography already joined every non-list run of four or more letters.
  // Restore only the run itself, after its neighbours have been decided.
  const retained: Run[] = [];
  for (const run of runs) {
    if (
      (hasOrdinaryWords || options.setApart === true) &&
      isRowOfWords(lettersOf(tokens, run))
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
      !/^(?:se|sa|nie|je|sú|že)$/u.test(lettersOf(tokens, run).join(""))
    ) {
      // A neighbouring spaced word cannot supply the missing boundary
      // between an arbitrary short run and the prose that follows.
      ordinaryRuns.add(run);
    }
  }
  const strongTokens = new Set(
    [...strongRuns].flatMap((run) => [run.start, run.end - 1]),
  );
  const spaced = runs.map(
    (run) =>
      !ordinaryRuns.has(run) &&
      (strongRuns.has(run) ||
        (tokens[run.start - 1]?.text.endsWith(",") === true &&
          lettersOf(tokens, run).join("") === "že") ||
        options.emphasis === true ||
        inSpacedPhrase(run, tokens, strongTokens) ||
        // A digraph can interrupt tracking. Retain the short ending
        // only after a tracked stem and the printed digraph itself.
        (tokens[run.start - 1]?.text === "ch" &&
          tokens[run.start - 1]?.gap === LETTER_GAP &&
          tokens[run.start]?.gap === LETTER_GAP &&
          strongTokens.has(run.start - 2) &&
          isShortRunOfSpacedText(tokens, run)) ||
        // Reflexive particles can precede their spaced verb by a clause.
        (strongRuns.size > 0 &&
          !run.marked &&
          isWideGap(tokens[run.start]?.gap) &&
          /^s[ae]$/u.test(lettersOf(tokens, run).join(""))) ||
        (options.setApart === true && isSetApartRun(tokens, run))),
  );
  const selected = includeNeighbours({ runs, tokens, spaced, ordinaryRuns });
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
  reading === "cz-us-v53"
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
    (reading === "cz-us-v53"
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
      ((((options.reading === "cz-us-v53" && fragments > 0) ||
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
  const uniform = new Set(
    runsOf(tokens)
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
      (options.reading === "cz-us-v53" ||
        (!(
          first.gap === LETTER_GAP &&
          LETTER_RE.test(first.text) &&
          LETTER_RE.test(tokens[start - 1]?.text ?? "")
        ) &&
          !chunks.some((_, index) => uniform.has(start + index))));
    let end = unattested ? start + chunks.length - 1 : attestedEnd;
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
export const collapseLetterSpacing = (
  text: string,
  options: LetterSpacingOptions = {},
): string => {
  // The opening quote may share its token with the first letter. Only
  // an entire vocabulary word can justify removing that first gap too.
  const quoted =
    options.reading !== "cz-us-v53" && /[„“«"‘(]\p{L} /u.test(text)
      ? text.replaceAll(
          /(?<=[„“«"‘(])\p{L}(?: \p{Ll}){3,63}(?=[.,:;!?]|\s|$)/gu,
          (run) => {
            const word = run.replaceAll(" ", "");
            return INLINE_WORDS.has(wordKey(word)) ? word : run;
          },
        )
      : text;
  const uneven =
    options.chunks === "uniform" ||
    (options.documentWords === undefined && options.spacedWords === undefined)
      ? quoted
      : collapseUnevenChunks(quoted, options);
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

/**
 * Whether a text is letter-spaced as a whole: single letters apart, the
 * last perhaps with its punctuation (`n e p ř i z n á v á .`, `s e`).
 * Callers read a node of the source this way to pass
 * {@link LetterSpacingOptions.emphasis}.
 */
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

/** A wrap only separates tracked words when each side has tracking. */
export const printedWordGap = (left: string, right: string): " " | "  " =>
  /(?:^|\s)\p{L}\p{M}* \p{L}\p{M}*$/u.test(left) &&
  /^\p{L}\p{M}* \p{L}\p{M}*(?:[.,:;!?]|\s|$)/u.test(right)
    ? "  "
    : " ";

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

// Squeezing can expose an apparent new word made of short fragments
// ("a b   c d"). Apply that reading only within the printed boundaries,
// so the next fold sees "ab cd" and cannot join across the word gap.
const renderGaps = (text: string): string => {
  if (!text.includes("  ")) {
    return text;
  }
  const squeezed = text.replaceAll(SPACES_RE, " ");
  const folded = collapseLetterSpacing(squeezed);
  if (folded === squeezed) {
    return squeezed;
  }
  const joins = new Set(removedWhitespace({ text, folded }));
  return text.replaceAll(/ +/gu, (gap, offset: number) =>
    gap === LETTER_GAP && joins.has(offset) ? "" : LETTER_GAP,
  );
};

const foldPass = (text: string): string => {
  // These short words and the digraph ch do not make a four-letter
  // run. Read only the complete formula with its printed boundary.
  const phrases = text.includes("  ")
    ? text
        .replaceAll(/(?<!\S)n i e {2,}j e(?!\S)/gu, "nie je")
        .replaceAll(/(?<!\S)n i e {2,}s ú(?!\S)/gu, "nie sú")
        .replaceAll(
          /(?<!\S)Z a {2,}t o {2,}m u {2,}s ú d(?!\S)/gu,
          "Za to mu súd",
        )
        .replaceAll(/(?<!\S)č í m {2,}s p á ch a l(?!\S)/gu, "čím spáchal")
    : text;
  return renderGaps(collapseLetterSpacing(phrases));
};

// Single-entry cache: the role vocabularies re-fold the same line text in
// sequence while classifying it. A pure function, so caching only the most
// recent call is always correct.
let lastInput: string | undefined;
let lastResult: string | undefined;

/**
 * The search and comparison form of a text: {@link collapseLetterSpacing}
 * with layout spaces squeezed after reading the printed boundaries.
 *
 * Applied to a fixpoint, so `f(f(x)) === f(x)`: the
 * index side and the query side are folded at different times, the query
 * side often over text the index side already folded.
 */
export const collapseSpacedLetters = (
  text: string,
  reading?: LetterSpacingOptions["reading"],
): string => {
  if (reading === "cz-us-v53") {
    let current = text;
    for (;;) {
      const next = collapseLetterSpacing(current, { reading }).replaceAll(
        SPACES_RE,
        " ",
      );
      if (next === current) {
        return next;
      }
      current = next;
    }
  }
  if (text === lastInput && lastResult !== undefined) {
    return lastResult;
  }
  let result = relativeTracking(text);
  for (;;) {
    const next = foldPass(result);
    // Terminates: a pass that changes anything strictly shortens the text.
    if (next === result) {
      break;
    }
    result = next;
  }
  lastInput = text;
  lastResult = result;
  return result;
};

/** Read printed tracking before rendering horizontal layout whitespace.
 * A PDF can use NBSP throughout a tracked word, or as a word separator
 * between ASCII-tracked words. Only the former has consecutive hard gaps.
 */
export const collapsePrintedSpacing = (
  text: string,
  options?: LetterSpacingOptions,
): string => {
  // Some type layers switch between hard and ordinary tracking within
  // one word. Read through that switch only for a complete court word.
  // Detect the tracking before converting any word. A short neighbour
  // (s NBSP e) can depend on the longer word for that evidence.
  const hardTracking =
    options?.emphasis === true || /\p{L}\u00a0\p{L}\u00a0\p{L}/u.test(text);
  const known = text.includes("\u00a0")
    ? text.replaceAll(
        /(?<!\S)\p{L}(?:[ \u00a0]\p{Ll}){3,63}(?=[.,:;!?]|\s|$)/gu,
        (run) =>
          INLINE_WORDS.has(wordKey(run.replaceAll(/[ \u00a0]/gu, "")))
            ? run.replaceAll("\u00a0", " ")
            : run,
      )
    : text;
  // Hard tracking in one word says nothing about a preposition later
  // on the line. Convert only a continuous run, or its short reflexive.
  const printed = hardTracking
    ? known
        .replaceAll(/\u00a0(?=[.,:;!?])/gu, " ")
        .replaceAll(
          /(?<!\S)\p{L}(?:[ \u00a0]\p{L})+(?=[.,:;!?]|\s|$)/gu,
          (run) => {
            if (options?.emphasis === true || /^s\u00a0[ae]$/u.test(run)) {
              return run.replaceAll("\u00a0", " ");
            }
            if (
              !/\p{L}\u00a0\p{L}\u00a0\p{L}/u.test(run) ||
              (/\p{Lu}/u.test(run.slice(1)) && /\p{Ll}/u.test(run))
            ) {
              return run;
            }
            return run.replaceAll(
              /(?<!\p{L} \p{L})\u00a0|\u00a0(?!\p{L} \p{L})/gu,
              " ",
            );
          },
        )
    : known;
  const read =
    options === undefined ? printed : collapseLetterSpacing(printed, options);
  const folded = collapseSpacedLetters(read);
  if (!folded.includes("\u00a0")) {
    return folded;
  }
  // An unresolved hard space is a word boundary even when rendering it
  // as an ordinary blank would expose another run of single letters.
  return collapseSpacedLetters(
    renderGaps(
      folded.replaceAll(/[ \u00a0]+/gu, (gap) =>
        gap === LETTER_GAP ? gap : "  ",
      ),
    ),
  );
};

const WHITESPACE_RE = /\s/u;

/**
 * The indices of `text` whose whitespace {@link collapseSpacedLetters}
 * removes outright: the gaps inside letter-spaced words, in order. A reader
 * that leaves these undrawn, and squeezes the rest as a browser does, draws
 * the folded text; find-in-page reads them as joins rather than as word
 * boundaries.
 */
export const letterSpacingJoins = (text: string): number[] =>
  removedWhitespace({ text, folded: collapseSpacedLetters(text) });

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
