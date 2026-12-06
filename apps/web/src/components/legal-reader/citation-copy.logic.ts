import { panic } from "better-result";

import type { CaseLawJurisdiction } from "@stll/api-contract/case-law-jurisdictions";
import type { ReaderCopyMode } from "@stll/api-contract/legal-reader-annotations";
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
  COE: "en",
  CZE: "cs",
  DEU: "de",
  EST: "et",
  EU: "en",
  FRA: "fr",
  GBR: "en",
  HUN: "hu",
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
 * A quotation a source text may open with one mark and close with any of
 * `closes`. A single mark doubles as an apostrophe (`dogs’`, `'tis`), so a
 * single-mark quotation is taken for the passage's own only when it stands
 * on both edges.
 */
type SourceQuotation = {
  open: string;
  closes: readonly string[];
  edges: "both" | "either";
};

/**
 * Every way a source may quote, whatever its language: low-high and
 * low-right (`„…“`, `„…”`, `‚…‘`, `‚…’`), English (`“…”`, `‘…’`), both
 * guillemet directions and straight marks.
 */
const SOURCE_QUOTATIONS: readonly SourceQuotation[] = [
  { open: "„", closes: ["“", "”"], edges: "either" },
  { open: "“", closes: ["”"], edges: "either" },
  { open: "«", closes: ["»"], edges: "either" },
  { open: "»", closes: ["«"], edges: "either" },
  { open: '"', closes: ['"'], edges: "either" },
  { open: "‚", closes: ["‘", "’"], edges: "both" },
  { open: "‘", closes: ["’"], edges: "both" },
  { open: "‹", closes: ["›"], edges: "both" },
  { open: "›", closes: ["‹"], edges: "both" },
  { open: "'", closes: ["'"], edges: "both" },
];

/**
 * Whether `text` closes every quotation of this kind it opens and closes
 * none it did not open, read left to right. Where the opening and closing
 * mark are one character they cannot be told apart, so the text counts as
 * balanced only where the mark does not occur at all.
 */
const closesWhatItOpens = (
  text: string,
  { open, closes }: SourceQuotation,
): boolean => {
  if (closes.includes(open)) {
    return !text.includes(open);
  }
  let depth = 0;
  for (const character of text) {
    if (character === open) {
      depth += 1;
    } else if (closes.includes(character)) {
      depth -= 1;
      if (depth < 0) {
        return false;
      }
    }
  }
  return depth === 0;
};

/**
 * The text inside this kind of quotation's marks on the edges named, where
 * they are the text's outer marks; null where they are not.
 */
const insideOuterMarks = (
  text: string,
  quotation: SourceQuotation,
  edges: { open: boolean; close: boolean },
): string | null => {
  const opening = edges.open ? quotation.open : "";
  const closing = edges.close
    ? quotation.closes.find((close) => text.endsWith(close))
    : "";
  if (
    closing === undefined ||
    !text.startsWith(opening) ||
    text.length < opening.length + closing.length
  ) {
    return null;
  }
  const inner = text.slice(opening.length, text.length - closing.length);
  return closesWhatItOpens(inner, quotation) ? inner.trim() : null;
};

/** Punctuation a sentence closes on, after a quotation it carries. */
const TRAILING_SENTENCE_PUNCTUATION = /[\s.,;:!?…)\]]+$/u;

/**
 * The passage without the source's own outer quotation marks: a selection
 * that starts on the document's opening mark, ends on its closing mark, or
 * both, would otherwise be quoted twice (`„„…“`). A mark is dropped only where
 * it is the passage's outer one: an inner quotation (`„A“ a „B“`) and a mark
 * the passage still closes or opens inside stay. Both edges are tried before
 * either one.
 */
const withoutOuterQuotationMarks = (passage: string): string => {
  const text = passage.trim();
  // `„X“.`: a selection that runs past the closing mark into the sentence's
  // own punctuation. Czech practice sets that punctuation outside the quote,
  // so it belongs to the sentence the copy no longer sits in, and goes.
  const beforeSentencePunctuation = text.replace(
    TRAILING_SENTENCE_PUNCTUATION,
    "",
  );
  const tries = [
    { open: true, close: true },
    { open: true, close: false },
    { open: false, close: true },
  ] as const;
  for (const edges of tries) {
    for (const quotation of SOURCE_QUOTATIONS) {
      if (quotation.edges === "both" && !(edges.open && edges.close)) {
        continue;
      }
      const inner =
        insideOuterMarks(text, quotation, edges) ??
        (edges.close && beforeSentencePunctuation !== text
          ? insideOuterMarks(beforeSentencePunctuation, quotation, edges)
          : null);
      if (inner !== null) {
        return inner;
      }
    }
  }
  return text;
};

/** A passage quoted in `marks`, once, whatever marks it was selected with. */
export const quoteIn = (marks: QuotationMarks, passage: string): string =>
  `${marks.open}${withoutOuterQuotationMarks(passage)}${marks.close}`;

export const citationCopyText = (
  mode: ReaderCopyMode,
  {
    citation,
    marks,
    quote,
  }: { citation: string; marks: QuotationMarks; quote: string },
): string => {
  const quoted = quoteIn(marks, quote);
  switch (mode) {
    case "quoteWithCitation": {
      return `${quoted} ${citation}.`;
    }
    case "citationWithQuote": {
      return `${citation} (${quoted}).`;
    }
    case "blockQuoteWithCitation": {
      return `${quote}\n\n${citation}.`;
    }
    case "textOnly": {
      return quote;
    }
    case "citationOnly": {
      return `${citation}.`;
    }
    default: {
      mode satisfies never;
      return panic(`Unhandled citation copy mode: ${String(mode)}`);
    }
  }
};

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
