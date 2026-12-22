/**
 * Spells custom words and a matter's names the way they are written after a
 * transcript comes back. The twin of the desktop's local spelling pass
 * (`apps/desktop/src-tauri/src/dictation_spelling.rs`): both pass the cases
 * in `spelling.fixtures.json`, so the same words change the same way. A
 * Czech or Slovak case ending, or an English possessive, on a name keeps
 * the ending, so "plznaka" of "Plzňák" reads "Plzňáka".
 *
 * A word or phrase is replaced only when it is close to one custom word and
 * to no other: the same letters with other case, diacritics, apostrophes or
 * hyphens, or, in a longer word, one or two letters off. Whole words only,
 * and short words only when they differ in case or diacritics alone.
 *
 * A custom word may list forms it is misheard as; those are written as the
 * word first, matched the same way (`rewriteMisheard`).
 */

import { pushEach } from "@stll/collections";
import { normalizeUnicode } from "@stll/text-normalize";

/** Custom words shorter than this, in letters, are left alone: too many ordinary words are that close to them. */
const MIN_LETTERS = 4;
/** From this many letters on, one letter may differ. */
const ONE_OFF_LETTERS = 6;
/** From this many letters on, two letters may differ. */
const TWO_OFF_LETTERS = 10;

/**
 * Czech and Slovak case endings a name takes: after a word ending in a
 * consonant (Prvák, Prváka, Prvákovi), in place of a final -a, -o or -e
 * (Trubička, Trubičky), and in place of a final -ý or -í (Ponocný,
 * Ponocného). Any word takes the "s" of an English possessive. Written
 * with their accents where only one spelling exists, so an ending spoken
 * without them gets them back; an ending that could be either is kept as
 * spoken.
 */
const ENDINGS = {
  consonant: [
    "a",
    "u",
    "e",
    "ovi",
    "em",
    "om",
    "ové",
    "i",
    "y",
    "ům",
    "ech",
    "och",
    "ov",
    "ami",
  ],
  vowel: [
    "a",
    "y",
    "e",
    "u",
    "ou",
    "o",
    "ám",
    "ách",
    "ami",
    "em",
    "ech",
    "ům",
    "i",
  ],
  adjective: [
    "ého",
    "ému",
    "ým",
    "ých",
    "ými",
    "ího",
    "ímu",
    "ím",
    "á",
    "é",
    "ou",
  ],
  possessive: ["s"],
} as const satisfies Record<string, readonly string[]>;

/** The declension a stem's endings follow. */
type Declension = keyof typeof ENDINGS;

/** A stem of a custom word that takes case endings: folded, as written,
 *  the declension its endings follow, and whether it drops the "e" of a
 *  final -ek or -ec (Plzňáček, Plzňáčka). */
type Stem = {
  readonly stem: string;
  readonly written: string;
  readonly declension: Declension;
  readonly e: "kept" | "dropped";
};

/** A custom word, or one with the forms it is misheard as. */
type CustomWord =
  string | { readonly word: string; readonly misheard: readonly string[] };

/** A piece of the text: a word, or what lies between two words. */
type Piece = { readonly kind: "word" | "between"; readonly text: string };

/**
 * A custom word or phrase as compared: split into words and what lies
 * between them as the text is, its words also folded.
 */
type Target = {
  readonly pieces: readonly (
    | { readonly kind: "word"; readonly text: string; readonly folded: string }
    | { readonly kind: "between"; readonly text: string }
  )[];
  readonly words: number;
  readonly letters: number;
};

/** How one word of the text reads as one word of a custom word. */
type WordMatch = {
  readonly distance: number;
  /** The word as it should be written, its ending kept. */
  readonly spelled: string;
  readonly inflected: boolean;
};

/**
 * `text` with every misheard form of a custom word written as the word, then
 * every close miss of a custom word spelled as in `words`.
 */
export const respell = (text: string, words: readonly CustomWord[]): string =>
  respellWords(
    rewriteMisheard(text, words),
    words.map((word) => (typeof word === "string" ? word : word.word)),
  );

const respellWords = (text: string, words: readonly string[]): string => {
  // One target per spelling: the same name twice is no tie.
  const spellings = new Set(
    words.map((word) => normalizeUnicode(word, "NFC").trim()),
  );
  const targets = [...spellings].flatMap((word) => {
    const made = target(word);
    return made === undefined ? [] : [made];
  });
  if (targets.length === 0) {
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
    const match =
      piece.kind === "word" ? bestMatch(pieces, index, targets) : undefined;
    if (match === undefined) {
      out += piece.text;
      index += 1;
    } else {
      out += match.spelled;
      index += match.taken;
    }
  }
  return out;
};

/**
 * How many times the misheard forms are looked for in a text at most. A
 * rewrite can complete a longer form or custom word that starts with the
 * word written, so the text is read again until it stays; a second reading
 * settles every list but a contrived one.
 */
const MAX_MISHEARD_PASSES = 4;

/** A custom word as its misheard forms write it, and the forms. */
type MisheardEntry = {
  /** The word as `respellWords` compares it, so text closer to the word
   *  than to a form is left to it; a short word only as written, case and
   *  diacritics aside. */
  readonly word: Target;
  /** What stands before the word's first word, as the "#" of "#OpenAI". */
  readonly before: string;
  /** Everything from the first word to the last word, the last left out. */
  readonly beforeLast: string;
  readonly lastWord: string;
  /** What follows the last word, as the full stop of "s. r. o.". */
  readonly after: string;
  /** The stems the last word takes endings on; none for a number. */
  readonly stems: readonly Stem[];
  readonly forms: readonly HeardForm[];
};

/** A misheard form as compared: the punctuation before its first word, its
 *  words and what lies between them, and the punctuation after its last
 *  word, as the "++" of "C++". */
type HeardForm = {
  readonly lead: string;
  readonly target: Target;
  readonly trail: string;
};

/**
 * `text` with every misheard form of a custom word written as the word. A
 * form matches the way `respellWords` matches a custom word: whole words,
 * any case and diacritics, a longer form a letter or two off, a number
 * only as written, and the punctuation the form holds. A custom word as
 * close as a form of another word leaves that stretch of text alone, as
 * two forms of two words do, or two forms of one word written two ways; a
 * custom word closer than any form, short ones included, leaves it for
 * `respellWords`. A case ending or possessive on the form's last word goes
 * on the custom word's last word when that word takes the endings of the
 * same declension, dropping the "e" of -ek or -ec only where the form
 * dropped it; otherwise only the form without an ending matches.
 */
const rewriteMisheard = (
  text: string,
  words: readonly CustomWord[],
): string => {
  const entries = misheardEntries(words);
  if (entries.every(({ forms }) => forms.length === 0)) {
    return text;
  }
  let current = text;
  for (let pass = 0; pass < MAX_MISHEARD_PASSES; pass += 1) {
    const next = rewriteOnce(current, entries);
    if (next === current) {
      return current;
    }
    current = next;
  }
  // The last rewrite counts only once it settles; a chain of forms that
  // has not settled stays as dictated, as a partial rewrite would change
  // again the next time it is read.
  return rewriteOnce(current, entries) === current ? current : text;
};

/** What one place of the text is written as: the pieces it covers, and
 *  how many code units of the punctuation before it a form's leading
 *  punctuation took. */
type Rewrite = { written: string; taken: number; lead: number };

const rewriteOnce = (
  text: string,
  entries: readonly MisheardEntry[],
): string => {
  const pieces = splitWords(text);
  let out = "";
  let index = 0;
  // Whether the piece before stands as the text has it, so a form's
  // leading punctuation can be taken from it.
  let verbatim = false;
  for (
    let piece = pieces.at(0);
    piece !== undefined;
    piece = pieces.at(index)
  ) {
    const heard =
      piece.kind === "word"
        ? heardAt({ pieces, start: index, entries, verbatim })
        : undefined;
    if (heard === undefined) {
      out += piece.text;
      index += 1;
      verbatim = true;
    } else {
      out = `${out.slice(0, out.length - heard.lead)}${heard.written}`;
      index += heard.taken;
      verbatim = false;
    }
  }
  return out;
};

/** The custom words with forms, each spelling once with the forms of every
 *  copy of it. */
const misheardEntries = (words: readonly CustomWord[]): MisheardEntry[] => {
  const spellings = new Map<string, string[]>();
  for (const custom of words) {
    const { word, misheard } =
      typeof custom === "string" ? { word: custom, misheard: [] } : custom;
    const spelling = normalizeUnicode(word.trim(), "NFC");
    const forms = misheard.map((form) => normalizeUnicode(form.trim(), "NFC"));
    const known = spellings.get(spelling);
    if (known === undefined) {
      spellings.set(spelling, forms);
    } else {
      pushEach(known, forms);
    }
  }
  return [...spellings].flatMap(([spelling, forms]) => {
    const entry = misheardEntry(spelling, forms);
    return entry === undefined ? [] : [entry];
  });
};

const misheardEntry = (
  spelling: string,
  forms: readonly string[],
): MisheardEntry | undefined => {
  const split = splitWords(spelling);
  const span = wordSpan(split);
  if (span === undefined) {
    return undefined;
  }
  const lastWord = split[span.last]?.text ?? "";
  return {
    word: compared(spelling),
    before: joinPieces(split.slice(0, span.first)),
    beforeLast: joinPieces(split.slice(span.first, span.last)),
    lastWord,
    after: joinPieces(split.slice(span.last + 1)),
    // A number matches only as written, so it takes no ending.
    stems: /\p{N}/u.test(lastWord) ? [] : stems(lastWord, fold(lastWord)),
    forms: forms.flatMap((form) => {
      const made = heardForm(form);
      return made === undefined ? [] : [made];
    }),
  };
};

/** Where the first and the last word of `pieces` stand; none without a
 *  word. */
const wordSpan = (
  pieces: readonly Piece[],
): { first: number; last: number } | undefined => {
  const first = pieces.findIndex(({ kind }) => kind === "word");
  const last = pieces.findLastIndex(({ kind }) => kind === "word");
  return first === -1 ? undefined : { first, last };
};

/** A misheard form as compared. Composed by the caller. */
const heardForm = (form: string): HeardForm | undefined => {
  const split = splitWords(form);
  const span = wordSpan(split);
  if (span === undefined) {
    return undefined;
  }
  const pieces = split
    .slice(span.first, span.last + 1)
    .map((piece) =>
      piece.kind === "word"
        ? { kind: "word" as const, text: piece.text, folded: fold(piece.text) }
        : { kind: "between" as const, text: piece.text },
    );
  return {
    lead: joinPieces(split.slice(0, span.first)),
    target: {
      pieces,
      words: pieces.filter(({ kind }) => kind === "word").length,
      letters: pieces.reduce(
        (sum, piece) =>
          sum + (piece.kind === "word" ? Array.from(piece.folded).length : 0),
        0,
      ),
    },
    trail: joinPieces(split.slice(span.last + 1)),
  };
};

/** The closest candidate at one place in the forms pass. */
type Heard = {
  readonly entry: number;
  readonly rank: readonly number[];
  /** The custom word as written there; none for the word itself, which
   *  stays as it is. */
  readonly written: string | undefined;
  readonly taken: number;
  /** Code units of the punctuation before it the form's leading
   *  punctuation takes. */
  readonly lead: number;
};

type HeardAtOptions = {
  pieces: readonly Piece[];
  start: number;
  entries: readonly MisheardEntry[];
  /** The piece before stands as the text has it. */
  verbatim: boolean;
};

/**
 * What the text from `start` on is heard as, written, and how many pieces
 * it covers: a misheard form as its custom word, or a custom word itself,
 * left as it stands. The closest wins, then the one without an ending,
 * then the one with more words; a form wins over its own word. Two equally
 * close that write the text differently leave the longest stretch either
 * covers as it stands. A form with leading punctuation matches only where
 * the piece before stands as the text has it, and takes that punctuation.
 * None when nothing is close.
 */
const heardAt = ({
  pieces,
  start,
  entries,
  verbatim,
}: HeardAtOptions): Rewrite | undefined => {
  const found: { best: Heard | undefined; tied: number | undefined } = {
    best: undefined,
    tied: undefined,
  };
  const consider = (candidate: Heard) => {
    const { best } = found;
    if (best === undefined || compareRanks(candidate.rank, best.rank) < 0) {
      found.best = candidate;
      found.tied = undefined;
      return;
    }
    if (compareRanks(candidate.rank, best.rank) !== 0) {
      return;
    }
    const alike =
      best.entry === candidate.entry &&
      (best.written === undefined ||
        candidate.written === undefined ||
        best.written === candidate.written);
    if (!alike) {
      found.tied = Math.max(found.tied ?? best.taken, candidate.taken);
    } else if (best.written === undefined && candidate.written !== undefined) {
      found.best = candidate;
    }
  };
  const textAt = (at: number) => pieces.at(at)?.text ?? "";
  for (const [id, entry] of entries.entries()) {
    const aligned = align(pieces, start, entry.word);
    if (
      aligned !== undefined &&
      aligned.distance <= allowed(entry.word.letters)
    ) {
      consider({
        entry: id,
        rank: [aligned.distance, aligned.inflected, -entry.word.words],
        written: undefined,
        taken: aligned.taken,
        lead: 0,
      });
    }
    for (const form of entry.forms) {
      if (form.lead !== "" && !verbatim) {
        continue;
      }
      const heard = alignHeard(pieces, start, form, entry.stems);
      if (
        heard === undefined ||
        heard.distance > allowed(form.target.letters)
      ) {
        continue;
      }
      // The text's own punctuation stands where the word starts or ends
      // with it; a form's leading punctuation is the form's, not the
      // text's.
      const preceding = start > 0 ? textAt(start - 1) : "";
      const before = preceding
        .slice(0, preceding.length - form.lead.length)
        .endsWith(entry.before)
        ? ""
        : entry.before;
      const following = heard.rest ?? textAt(start + heard.taken);
      const after =
        entry.after !== "" && following.startsWith(entry.after)
          ? ""
          : entry.after;
      consider({
        entry: id,
        rank: [
          heard.distance,
          heard.carried === undefined ? 0 : 1,
          -form.target.words,
        ],
        written: casedLike(
          `${before}${entry.beforeLast}${heard.carried ?? entry.lastWord}${after}${heard.rest ?? ""}`,
          joinPieces(pieces.slice(start, start + heard.taken)),
        ),
        taken: heard.taken,
        lead: form.lead.length,
      });
    }
  }
  const { best, tied } = found;
  if (tied !== undefined) {
    return {
      written: joinPieces(pieces.slice(start, start + tied)),
      taken: tied,
      lead: 0,
    };
  }
  return best === undefined
    ? undefined
    : {
        written:
          best.written ?? joinPieces(pieces.slice(start, start + best.taken)),
        taken: best.taken,
        lead: best.lead,
      };
};

/**
 * How the pieces from `start` on read as a misheard form: its leading
 * punctuation just before them, each word close to its word, spaces where
 * it has spaces and the same punctuation elsewhere, and its trailing
 * punctuation where the text's starts with it. Only the last word may
 * carry an ending, and only one of a declension the custom word's last
 * word takes too (`wordStems`): the edits apart, that last word with the
 * ending, the pieces covered and what is left of the text after the
 * form's trailing punctuation. None when the pieces do not line up.
 */
const alignHeard = (
  pieces: readonly Piece[],
  start: number,
  { lead, target: { pieces: wanted }, trail }: HeardForm,
  wordStems: readonly Stem[],
):
  | {
      distance: number;
      carried: string | undefined;
      taken: number;
      rest: string | undefined;
    }
  | undefined => {
  if (lead !== "") {
    const preceding = start > 0 ? pieces.at(start - 1) : undefined;
    if (preceding?.kind !== "between" || !preceding.text.endsWith(lead)) {
      return undefined;
    }
  }
  let distance = 0;
  let carried: string | undefined;
  for (const [index, want] of wanted.entries()) {
    const piece = pieces.at(start + index);
    if (piece === undefined || piece.kind !== want.kind) {
      return undefined;
    }
    if (want.kind === "word") {
      const heard = hearWord(
        piece.text,
        want.text,
        want.folded,
        index === wanted.length - 1 ? wordStems : [],
      );
      if (heard === undefined) {
        return undefined;
      }
      distance += heard.distance;
      carried = heard.carried;
    } else if (
      /^\s+$/u.test(want.text)
        ? !/^ +$/u.test(piece.text)
        : piece.text !== want.text
    ) {
      return undefined;
    }
  }
  if (trail === "") {
    return { distance, carried, taken: wanted.length, rest: undefined };
  }
  const next = pieces.at(start + wanted.length);
  if (next?.kind !== "between" || !next.text.startsWith(trail)) {
    return undefined;
  }
  const rest = next.text.slice(trail.length);
  // Taking all of the punctuation would join the word written to the next
  // word, as "C++17" would read "C Plus Plus17".
  if (rest === "" && pieces.at(start + wanted.length + 1) !== undefined) {
    return undefined;
  }
  return { distance, carried, taken: wanted.length + 1, rest };
};

/**
 * How `word` reads as one word of a misheard form: the edits apart, and,
 * when it carries an ending the custom word's `wordStems` take, the custom
 * word's last word with it. None when the two differ in a word with
 * digits, which must match exactly, and when the word is the form with an
 * ending the custom word cannot take: it is no close miss of the form
 * then, and writing the word would drop the ending.
 */
const hearWord = (
  word: string,
  spelling: string,
  form: string,
  wordStems: readonly Stem[],
): { distance: number; carried: string | undefined } | undefined => {
  if (/\p{N}/u.test(`${word}${spelling}`)) {
    return word.toLowerCase() === spelling.toLowerCase()
      ? { distance: 0, carried: undefined }
      : undefined;
  }
  const folded = fold(word);
  let best: { distance: number; carried: string | undefined } = {
    distance: distance(folded, form),
    carried: undefined,
  };
  if (best.distance === 0) {
    return best;
  }
  let foreignEnding = false;
  for (const { stem, declension, e } of stems(spelling, form)) {
    // The "e" of -ek or -ec drops where the form dropped it, as the speaker
    // said it; a word without such a stem keeps it.
    const written =
      wordStems.find((its) => its.declension === declension && its.e === e) ??
      wordStems.find((its) => its.declension === declension);
    for (const ending of ENDINGS[declension]) {
      const rest = withoutEnding(folded, ending);
      if (rest === undefined) {
        continue;
      }
      const apart = distance(rest, stem);
      if (written === undefined) {
        foreignEnding ||= apart === 0;
      } else if (apart < best.distance) {
        best = {
          distance: apart,
          carried: `${written.written}${spokenEnding(word, ending)}`,
        };
      }
    }
  }
  return foreignEnding && best.distance > 0 ? undefined : best;
};

/** A custom word as `respellWords` compares it: none shorter than
 *  `MIN_LETTERS`. */
const target = (spelling: string): Target | undefined => {
  const made = compared(spelling);
  return made.letters >= MIN_LETTERS ? made : undefined;
};

/**
 * A custom word as compared, composed (NFC) so its last letter is one
 * character, from its first word on; what follows its last word stays
 * only when it is no space, as the full stop of "s.r.o.".
 */
const compared = (spelling: string): Target => {
  const split = splitWords(normalizeUnicode(spelling, "NFC").trim());
  const start = split.findIndex(({ kind }) => kind === "word");
  const pieces = split
    .slice(Math.max(start, 0))
    .map((piece) =>
      piece.kind === "word"
        ? { kind: "word" as const, text: piece.text, folded: fold(piece.text) }
        : { kind: "between" as const, text: piece.text },
    );
  const letters = pieces.reduce(
    (sum, piece) =>
      sum + (piece.kind === "word" ? Array.from(piece.folded).length : 0),
    0,
  );
  return {
    pieces,
    words: pieces.filter(({ kind }) => kind === "word").length,
    letters,
  };
};

const isWordCharacter = (character: string): boolean =>
  /^[\p{L}\p{N}]$/u.test(character);

/**
 * Splits `text` into words and what lies between them. A word is a run of
 * letters and digits, with an apostrophe or a hyphen inside it and the
 * combining accents that follow its letters.
 */
export const splitWords = (text: string): Piece[] => {
  const characters = Array.from(text);
  const pieces: Piece[] = [];
  let current = "";
  let inWord = false;
  for (const [position, character] of characters.entries()) {
    const next = characters.at(position + 1);
    // Annotated: `inWord` narrows through its own update in this loop.
    const joins: boolean =
      inWord &&
      JOINERS.has(character) &&
      next !== undefined &&
      isWordCharacter(next);
    const wordlike: boolean =
      isWordCharacter(character) || joins || (inWord && isCombining(character));
    if (wordlike !== inWord && current !== "") {
      pieces.push({ kind: inWord ? "word" : "between", text: current });
      current = "";
    }
    current += character;
    inWord = wordlike;
  }
  if (current !== "") {
    pieces.push({ kind: inWord ? "word" : "between", text: current });
  }
  return pieces;
};

const JOINERS = new Set(["'", "’", "-"]);

/**
 * The custom word the words from `start` on are a close miss of, spelled,
 * and how many pieces it covers; the closest wins, then the one without
 * endings, then the longest phrase. A match already spelled right is still
 * returned, so its words are not matched again one by one. None when none
 * is close or when two are equally close.
 */
const bestMatch = (
  pieces: readonly Piece[],
  start: number,
  targets: readonly Target[],
): { spelled: string; taken: number } | undefined => {
  let best:
    { spelled: string; taken: number; rank: readonly number[] } | undefined;
  let tied = false;
  for (const candidate of targets) {
    const aligned = align(pieces, start, candidate);
    if (
      aligned === undefined ||
      aligned.distance > allowed(candidate.letters)
    ) {
      continue;
    }
    const rank = [aligned.distance, aligned.inflected, -candidate.words];
    const order = best === undefined ? -1 : compareRanks(rank, best.rank);
    if (order === 0) {
      tied = true;
    } else if (order < 0) {
      const original = joinPieces(pieces.slice(start, start + aligned.taken));
      best = {
        spelled: casedLike(aligned.spelled, original),
        taken: aligned.taken,
        rank,
      };
      tied = false;
    }
  }
  return best === undefined || tied
    ? undefined
    : { spelled: best.spelled, taken: best.taken };
};

const compareRanks = (
  left: readonly number[],
  right: readonly number[],
): number => {
  for (const [index, value] of left.entries()) {
    const other = right.at(index) ?? 0;
    if (value !== other) {
      return value - other;
    }
  }
  return 0;
};

const joinPieces = (pieces: readonly Piece[]): string =>
  pieces.map(({ text }) => text).join("");

/**
 * How the pieces at the start of `pieces` read as the custom word: each
 * word close to its word, spaces where it has spaces and the same
 * punctuation where it has punctuation; a full stop it ends with may be
 * followed by more. The custom word as it should be written there, how
 * many pieces it covers, how far off its words are and how many took an
 * ending. None when the pieces do not line up.
 */
const align = (
  pieces: readonly Piece[],
  start: number,
  { pieces: wanted }: Target,
):
  | { spelled: string; taken: number; distance: number; inflected: number }
  | undefined => {
  let spelled = "";
  let distance = 0;
  let inflected = 0;
  for (const [index, want] of wanted.entries()) {
    const piece = pieces.at(start + index);
    if (piece === undefined || piece.kind !== want.kind) {
      return undefined;
    }
    if (want.kind === "word") {
      const match = matchWord(piece.text, want.text, want.folded);
      if (match === undefined) {
        return undefined;
      }
      spelled += match.spelled;
      distance += match.distance;
      inflected += match.inflected ? 1 : 0;
    } else if (/^\s+$/u.test(want.text)) {
      if (!/^ +$/u.test(piece.text)) {
        return undefined;
      }
      spelled += want.text;
    } else if (
      index === wanted.length - 1 &&
      piece.text.startsWith(want.text)
    ) {
      spelled += piece.text;
    } else if (piece.text === want.text) {
      spelled += want.text;
    } else {
      return undefined;
    }
  }
  return { spelled, taken: wanted.length, distance, inflected };
};

/**
 * How `word` reads as one word of a custom word: as it stands, or as its
 * stem with a case ending. None when the two differ in a word with digits,
 * such as a section or standard number, which must match exactly.
 */
const matchWord = (
  word: string,
  spelling: string,
  custom: string,
): WordMatch | undefined => {
  // A number, as of a section or a standard, matches only as written:
  // folding would drop the hyphen of "27-001".
  if (/\p{N}/u.test(`${word}${spelling}`)) {
    return word.toLowerCase() === spelling.toLowerCase()
      ? { distance: 0, spelled: spelling, inflected: false }
      : undefined;
  }
  const folded = fold(word);
  const plain = distance(folded, custom);
  let best: WordMatch = {
    distance: plain,
    spelled: spelling,
    inflected: false,
  };
  if (plain === 0) {
    return best;
  }
  for (const { stem, written, declension } of stems(spelling, custom)) {
    for (const ending of ENDINGS[declension]) {
      const rest = withoutEnding(folded, ending);
      if (rest === undefined) {
        continue;
      }
      const apart = distance(rest, stem);
      if (apart < best.distance) {
        best = {
          distance: apart,
          spelled: `${written}${spokenEnding(word, ending)}`,
          inflected: true,
        };
      }
    }
  }
  return best;
};

/** The folded letters of a word before `ending`, when the word ends with it
 *  and has more letters. */
const withoutEnding = (folded: string, ending: string): string | undefined => {
  const key = fold(ending);
  return folded.endsWith(key) && folded.length > key.length
    ? folded.slice(0, -key.length)
    : undefined;
};

/**
 * The stems a custom word takes endings on: the whole word after a
 * consonant or before a possessive, the word without its final vowel, and
 * the word without the "e" of a final -ek or -ec (Plzňáček, Plzňáčka).
 * Only stems of at least `MIN_LETTERS` letters, so a short word does not
 * become an ending away from ordinary words.
 */
const stems = (spelling: string, custom: string): Stem[] => {
  const letters = Array.from(spelling);
  const last = custom.at(-1) ?? "";
  const found: Stem[] = [
    { stem: custom, written: spelling, declension: "possessive", e: "kept" },
  ];
  if (/[aeo]/u.test(last)) {
    found.push({
      stem: custom.slice(0, -1),
      written: letters.slice(0, -1).join(""),
      declension: "vowel",
      e: "kept",
    });
  } else if (/[yi]/u.test(last)) {
    found.push({
      stem: custom.slice(0, -1),
      written: letters.slice(0, -1).join(""),
      declension: "adjective",
      e: "kept",
    });
  } else if (/\p{L}/u.test(last)) {
    found.push({
      stem: custom,
      written: spelling,
      declension: "consonant",
      e: "kept",
    });
    if (/e[kc]$/u.test(custom) && fold(letters.at(-2) ?? "") === "e") {
      found.push({
        stem: `${custom.slice(0, -2)}${last}`,
        written: `${letters.slice(0, -2).join("")}${letters.at(-1) ?? ""}`,
        declension: "consonant",
        e: "dropped",
      });
    }
  }
  return found.filter(({ stem }) => Array.from(stem).length >= MIN_LETTERS);
};

/**
 * The ending of `word` as spoken, with the apostrophe before an English
 * "s"; spoken without accents, as written in `ending`, in the case spoken.
 */
const spokenEnding = (word: string, ending: string): string => {
  const spoken = lastLetters(word, Array.from(fold(ending)).length);
  // Accents or an apostrophe: the ending was spoken in full.
  if (fold(spoken) !== spoken.toLowerCase()) {
    return spoken;
  }
  return spoken === spoken.toUpperCase() && spoken !== spoken.toLowerCase()
    ? ending.toUpperCase()
    : ending;
};

/** The last `letters` letters of `word`, with their accents and the apostrophe or hyphen before them. */
const lastLetters = (word: string, letters: number): string => {
  const characters = Array.from(word);
  let start = characters.length;
  let counted = 0;
  while (start > 0 && counted < letters) {
    start -= 1;
    const character = characters[start] ?? "";
    if (!isCombining(character) && !JOINERS.has(character)) {
      counted += 1;
    }
  }
  while (start > 0 && JOINERS.has(characters[start - 1] ?? "")) {
    start -= 1;
  }
  return characters.slice(start).join("");
};

/** How many letters may differ in a custom word of `letters` letters. */
const allowed = (letters: number): number => {
  if (letters >= TWO_OFF_LETTERS) {
    return 2;
  }
  return letters >= ONE_OFF_LETTERS ? 1 : 0;
};

/**
 * `spelling` as written, with a capital first letter when the replaced text
 * had one and the custom word starts in lower case, as at the start of a
 * sentence.
 */
export const casedLike = (spelling: string, original: string): string => {
  const first = Array.from(spelling).at(0) ?? "";
  const originalFirst = Array.from(original).at(0) ?? "";
  const upper = (character: string) =>
    character !== character.toLowerCase() &&
    character === character.toUpperCase();
  const lower = (character: string) =>
    character !== character.toUpperCase() &&
    character === character.toLowerCase();
  return upper(originalFirst) && lower(first)
    ? `${first.toUpperCase()}${spelling.slice(first.length)}`
    : spelling;
};

/** Lower case, without diacritics and without apostrophes or hyphens. */
export const fold = (word: string): string =>
  Array.from(word)
    .filter((character) => !JOINERS.has(character) && !isCombining(character))
    .map((character) =>
      Array.from(character.toLowerCase())
        .map((letter) => BASE_LETTERS[letter] ?? letter)
        .join(""),
    )
    .join("");

/** A combining accent, written after the letter it belongs to. */
const isCombining = (character: string): boolean => {
  const code = character.codePointAt(0) ?? 0;
  return (
    (code >= 0x03_00 && code <= 0x03_6f) ||
    (code >= 0x1a_b0 && code <= 0x1a_ff) ||
    (code >= 0x1d_c0 && code <= 0x1d_ff) ||
    (code >= 0x20_d0 && code <= 0x20_ff) ||
    (code >= 0xfe_20 && code <= 0xfe_2f)
  );
};

/** The letter without its diacritic, for the Latin letters the dictation languages use. */
const BASE_LETTERS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries({
    a: "áàâäãåāąă",
    c: "čćç",
    d: "ďđ",
    e: "éèêëěēęė",
    g: "ģ",
    i: "íìîïīį",
    k: "ķ",
    l: "ĺľłļ",
    n: "ňńñņ",
    o: "óòôöõőøō",
    r: "ŕř",
    s: "šśşș",
    t: "ťţț",
    u: "úùûüůűūų",
    y: "ýÿ",
    z: "žźż",
  }).flatMap(([base, letters]) =>
    Array.from(letters).map((letter) => [letter, base]),
  ),
);

/** Edits between two words, a swap of neighbouring letters counted once. */
export const distance = (left: string, right: string): number => {
  const a = Array.from(left);
  const b = Array.from(right);
  const width = b.length + 1;
  // The first row and column count the edits from an empty word.
  const table = Array.from({ length: (a.length + 1) * width }, (_, cell) => {
    if (cell < width) {
      return cell;
    }
    return cell % width === 0 ? cell / width : 0;
  });
  const at = (row: number, column: number) => table[row * width + column] ?? 0;
  for (let row = 1; row <= a.length; row += 1) {
    for (let column = 1; column <= b.length; column += 1) {
      const cost = a[row - 1] === b[column - 1] ? 0 : 1;
      let best = Math.min(
        at(row - 1, column) + 1,
        at(row, column - 1) + 1,
        at(row - 1, column - 1) + cost,
      );
      if (
        row > 1 &&
        column > 1 &&
        a[row - 1] === b[column - 2] &&
        a[row - 2] === b[column - 1]
      ) {
        best = Math.min(best, at(row - 2, column - 2) + 1);
      }
      table[row * width + column] = best;
    }
  }
  return at(a.length, b.length);
};
