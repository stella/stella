import type { CaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import type { UiLanguageCode } from "@stll/locales";

export type QuotationMarks = { close: string; open: string };

const ENGLISH_MARKS = { close: "”", open: "“" } as const;
const LOW_HIGH_MARKS = { close: "“", open: "„" } as const;
const LOW_RIGHT_MARKS = { close: "”", open: "„" } as const;
const ANGLE_MARKS = { close: "»", open: "«" } as const;
// French sets its guillemets apart with a narrow no-break space (U+202F).
const SPACED_ANGLE_MARKS = { close: " »", open: "« " } as const;

/**
 * Each language's primary quotation marks, total over the UI languages so a
 * new one cannot ship without a decision. A quoted passage stays in the
 * source's language, so it takes that language's marks, not the reader's
 * interface language: Czech text is quoted „…“ in an English UI too.
 */
const MARKS_BY_LANGUAGE = {
  // Arabic typesetting quotes with guillemets (“…” also occurs). Stored in
  // logical order; the bidi algorithm mirrors them in right-to-left text.
  ar: ANGLE_MARKS,
  // ČSN 01 6910 and Pravidla českého pravopisu.
  cs: LOW_HIGH_MARKS,
  // Duden, for Germany and Austria; book typography also uses »…«, and
  // Swiss German «…».
  de: LOW_HIGH_MARKS,
  // US and most legal usage; British house styles often prefer ‘…’.
  en: ENGLISH_MARKS,
  // RAE, Ortografía de la lengua española (2010): angular quotes first, then
  // “…”, then ‘…’; Latin American practice often starts with “…”.
  es: ANGLE_MARKS,
  // Eesti keele käsiraamat.
  et: LOW_HIGH_MARKS,
  // Imprimerie nationale, Lexique des règles typographiques; some publishers
  // space with U+00A0 instead, and Swiss French sets «…» unspaced.
  fr: SPACED_ANGLE_MARKS,
  // A magyar helyesírás szabályai (AkH. 12).
  hu: LOW_RIGHT_MARKS,
  // Italian typography (Treccani; UNI guidance); “…” marks a nested quotation.
  it: ANGLE_MARKS,
  // Valstybinė lietuvių kalbos komisija.
  lt: LOW_HIGH_MARKS,
  // Latvian usage; «…» is also common.
  lv: LOW_HIGH_MARKS,
  // PWN, Wielki słownik ortograficzny; «…» marks a quotation nested inside.
  pl: LOW_RIGHT_MARKS,
  // Brazilian usage, as the UI ships pt-BR; European Portuguese prefers «…».
  pt: ENGLISH_MARKS,
  // Pravidlá slovenského pravopisu.
  sk: LOW_HIGH_MARKS,
} as const satisfies Record<UiLanguageCode, QuotationMarks>;

const isQuotedLanguage = (language: string): language is UiLanguageCode =>
  Object.hasOwn(MARKS_BY_LANGUAGE, language);

/**
 * A court's working language, for a document whose own is not known. Total
 * over the case-law jurisdictions, and each value must have marks above. The
 * EU courts publish in every official language; a document declaring none is
 * quoted in English marks.
 */
const LANGUAGE_BY_COUNTRY = {
  AUT: "de",
  BRA: "pt",
  ESP: "es",
  COE: "en",
  CZE: "cs",
  DEU: "de",
  EST: "et",
  EU: "en",
  FRA: "fr",
  GBR: "en",
  HUN: "hu",
  ITA: "it",
  LTU: "lt",
  LVA: "lv",
  POL: "pl",
  SVK: "sk",
  USA: "en",
} as const satisfies Record<CaseLawJurisdiction, UiLanguageCode> &
  Readonly<Record<string, UiLanguageCode>>;

const isQuotedCountry = (
  country: string,
): country is keyof typeof LANGUAGE_BY_COUNTRY =>
  Object.hasOwn(LANGUAGE_BY_COUNTRY, country);

/**
 * The marks to quote a passage in: by the document's language when it is
 * known, else by the working language of its court's country (ISO 3166-1
 * alpha-3, or `EU`); English marks otherwise (a language the app ships no UI
 * for, or a country without a declared language).
 */
export const quotationMarksFor = ({
  country,
  language,
}: {
  country: string | null;
  language: string | null;
}): QuotationMarks => {
  if (language !== null) {
    const base = language.split("-").at(0)?.toLowerCase() ?? "";
    return isQuotedLanguage(base) ? MARKS_BY_LANGUAGE[base] : ENGLISH_MARKS;
  }
  const corpusCountry = country?.toUpperCase() ?? "";
  return isQuotedCountry(corpusCountry)
    ? MARKS_BY_LANGUAGE[LANGUAGE_BY_COUNTRY[corpusCountry]]
    : ENGLISH_MARKS;
};

/**
 * Each opening quotation mark a source may use, whatever its language, with
 * the marks that close it: low-high and low-right (`„…“`, `„…”`, `‚…‘`,
 * `‚…’`), English (`“…”`, `‘…’`), both guillemet directions and straight
 * marks.
 */
const CLOSES_BY_OPEN: ReadonlyMap<string, string> = new Map([
  ["„", "“”"],
  ["“", "”"],
  ["«", "»"],
  ["»", "«"],
  ['"', '"'],
  ["‚", "‘’"],
  ["‘", "’"],
  ["‹", "›"],
  ["›", "‹"],
  ["'", "'"],
]);

/** The marks that close a quotation `open` begins; none for any other mark. */
const closesOf = (open: string): string => CLOSES_BY_OPEN.get(open) ?? "";

/**
 * The two kinds of quotation marks. A double mark at a selection's edge is
 * the source's quotation by position; a single mark doubles as an apostrophe
 * (`dogs’`, `'tis`) and a straight mark as an inch sign (`12"`), so those
 * count only as a pair standing on both edges.
 */
const QUOTATION_KINDS = [
  { marks: '„“”«»"', loneOpens: "„“«»", loneCloses: "“”»«" },
  { marks: "‚‘’‹›'", loneOpens: "", loneCloses: "" },
] as const;

const LETTER = /\p{L}/u;
const DIGIT = /\p{N}/u;

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** `text` as user-perceived characters, so a combined mark stays whole. */
const graphemesOf = (text: string): string[] =>
  Array.from(segmenter.segment(text), ({ segment }) => segment);

/** The quotation marks of a kind in `text`, an apostrophe inside a word not. */
const marksIn = (text: string, marks: string): string[] => {
  const characters = graphemesOf(text);
  return characters.filter(
    (character, index) =>
      marks.includes(character) &&
      !(
        LETTER.test(characters[index - 1] ?? "") &&
        LETTER.test(characters[index + 1] ?? "")
      ),
  );
};

/**
 * Whether `text` closes every quotation `open` begins in it and closes none
 * it did not begin. Where the two marks cannot be told apart (straight marks,
 * or one mark closing another kind's opening), it counts as balanced only
 * where it carries no mark of the kind at all.
 */
const balanced = (
  text: string,
  kind: string,
  open: string,
  close: string,
): boolean => {
  const found = marksIn(text, kind);
  const closes = closesOf(open);
  if (open === close || !closes.includes(close)) {
    return found.length === 0;
  }
  let depth = 0;
  for (const mark of found) {
    if (mark === open) {
      depth += 1;
    } else if (closes.includes(mark)) {
      depth -= 1;
      if (depth < 0) {
        return false;
      }
    }
  }
  return depth === 0;
};

/** Punctuation a sentence closes on, after a quotation it carries. */
const SENTENCE_PUNCTUATION = /[\s.,;:!?…)\]]/u;

/** `text` without the sentence punctuation it ends on, scanned from the end. */
const withoutTrailingSentencePunctuation = (text: string): string => {
  const characters = graphemesOf(text);
  let end = characters.length;
  while (end > 0 && SENTENCE_PUNCTUATION.test(characters[end - 1] ?? "")) {
    end -= 1;
  }
  return characters.slice(0, end).join("");
};

/**
 * The passage without the source's own outer quotation marks: a selection
 * that starts on the document's opening mark, ends on its closing mark, or
 * both, would otherwise be quoted twice (`„„…“`). A mark goes only where it
 * is the passage's outer one and words remain inside it: an inner quotation
 * (`„A“ a „B“`) and a mark the passage still closes or opens inside stay.
 * A pair on both edges goes together, mixed (`„…"`) or not; a lone double
 * mark goes by position, unless a digit before it makes it an inch sign.
 */
const withoutOuterQuotationMarks = (passage: string): string => {
  const text = passage.trim();
  // `„X“.`: a selection that runs past the closing mark into the sentence's
  // own punctuation. Czech practice sets that punctuation outside the quote,
  // so it belongs to the sentence the copy no longer sits in, and goes.
  const unpunctuated = withoutTrailingSentencePunctuation(text);
  const closed = QUOTATION_KINDS.some(({ marks }) =>
    marks.includes(unpunctuated.at(-1) ?? ""),
  )
    ? unpunctuated
    : text;
  const characters = graphemesOf(closed);
  const first = characters.at(0) ?? "";
  const last = characters.at(-1) ?? "";
  const inside = (from: number, to: number) =>
    characters
      .slice(from, characters.length - to)
      .join("")
      .trim();
  for (const { marks } of QUOTATION_KINDS) {
    const inner = inside(1, 1);
    if (
      characters.length > 2 &&
      marks.includes(first) &&
      marks.includes(last) &&
      inner !== "" &&
      balanced(inner, marks, first, last)
    ) {
      return inner;
    }
  }
  for (const { marks, loneOpens, loneCloses } of QUOTATION_KINDS) {
    const afterOpen = inside(1, 0);
    if (
      loneOpens.includes(first) &&
      afterOpen !== "" &&
      balanced(afterOpen, marks, first, closesOf(first).at(0) ?? first)
    ) {
      return afterOpen;
    }
    const beforeClose = inside(0, 1);
    const opens = [...CLOSES_BY_OPEN.keys()].filter(
      (open) => open !== last && closesOf(open).includes(last),
    );
    if (
      loneCloses.includes(last) &&
      beforeClose !== "" &&
      !DIGIT.test(characters.at(-2) ?? "") &&
      opens.every((open) => balanced(beforeClose, marks, open, last))
    ) {
      return beforeClose;
    }
  }
  return text;
};

/** A passage quoted in `marks`, once, whatever marks it was selected with. */
export const quoteIn = (marks: QuotationMarks, passage: string): string =>
  `${marks.open}${withoutOuterQuotationMarks(passage)}${marks.close}`;

/** How much of a long quotation a copy preview shows before trimming. */
export const PREVIEW_QUOTE_CHARS = 220;

/**
 * The quotation a copy preview shows. A preview demonstrates where each
 * choice puts the words and the citation, so a long passage is trimmed and
 * the citation stays a short scroll away. The cut falls after a whole word,
 * unless the passage has no break in the second half of the budget (one long
 * token), where it falls at the budget. Only the preview is trimmed; the copy
 * itself always carries the full quotation.
 */
export const previewQuotation = (quote: string): string => {
  if (quote.length <= PREVIEW_QUOTE_CHARS) {
    return quote;
  }
  // One character past the budget, so a break right at the budget counts.
  const head = quote.slice(0, PREVIEW_QUOTE_CHARS + 1);
  const lastBreak = head.search(/\s\S*$/u);
  const cut =
    lastBreak >= PREVIEW_QUOTE_CHARS / 2
      ? head.slice(0, lastBreak)
      : quote.slice(0, PREVIEW_QUOTE_CHARS);
  return `${cut.trimEnd()}…`;
};
