// parser-output-unchanged: the judge name helpers moved to lib/case-law with the same behavior.
import { stripUnicodeMarks } from "@stll/text-normalize";

/**
 * NFD, then every `\p{Diacritic}` removed, spacing ones (`´`, `ʼ`, `^`)
 * included. `stripDiacritics` keeps spacing characters for search, but name
 * keys are persisted in `case_law_judges.name_key` and decision-judge rows
 * and are never re-keyed, so this fold stays pinned to the one they were
 * minted with.
 */
const stripNameKeyDiacritics = (text: string): string =>
  stripUnicodeMarks(text, { form: "NFD", markClass: "diacritic" });

/**
 * Academic titles a court prints around a judge's name, folded the way
 * {@link titleShape} folds a token: lowercase, diacritics and punctuation
 * removed. The same person is printed with different titles by different
 * publishers and gains titles over a career, so they are never part of the
 * identity the roster is matched on.
 *
 * `et` joins two titles ("JUDr. et Mgr."); it is a connector between the
 * tokens above and never a name part.
 */
const ACADEMIC_TITLE_SHAPES: ReadonlySet<string> = new Set([
  "bc",
  "csc",
  "doc",
  "dr",
  "drsc",
  "dsc",
  "et",
  "ing",
  "judr",
  "llm",
  "mgr",
  "mudr",
  "paeddr",
  "phd",
  "phdr",
  "prof",
  "rndr",
  "sjd",
]);

/**
 * `dr. h. c.` is three tokens, and `h` and `c` are only titles inside it, so
 * the phrase is removed before the string is tokenized. Spacing and the final
 * full stop vary between publishers.
 */
const HONORARY_DOCTORATE_PATTERN = /\bdr\s*\.\s*h\s*\.\s*c\s*\.?/giu;

/**
 * `Univ. Priv. Prof.`, an Austrian habilitation title, is removed as a
 * phrase for the same reason: `univ` and `priv` are titles only
 * inside it.
 */
const PRIVATE_DOCENT_PATTERN = /\buniv\s*\.\s*priv\s*\.\s*prof\s*\.?/giu;

const WHITESPACE_PATTERN = /\s+/u;
const NON_ALPHANUMERIC_PATTERN = /[^\p{L}\p{N}]+/gu;
const NON_LETTER_PATTERN = /[^\p{L}]/gu;
/**
 * The lookbehind pins the trailing alternative to the first character of the
 * run. Without it the scan retries `[\s,]+$` at every position inside a run
 * of separators, which costs time quadratic in that run's length.
 */
const DANGLING_SEPARATOR_PATTERN = /^[\s,]+|(?<![\s,])[\s,]+$/gu;
const REPEATED_SEPARATOR_PATTERN = /,(?:\s*,)+/gu;

/** The comparable shape of one printed token: `Ph.D.,` and `phd` agree here. */
const titleShape = (token: string): string =>
  stripNameKeyDiacritics(token).toLowerCase().replace(NON_LETTER_PATTERN, "");

/**
 * The name without the titles the publisher printed around it.
 *
 * Casing, diacritics and word order are the court's; only the title tokens
 * and the punctuation they leave behind are removed.
 */
export const stripAcademicTitles = (printed: string): string =>
  printed
    .replace(HONORARY_DOCTORATE_PATTERN, " ")
    .replace(PRIVATE_DOCENT_PATTERN, " ")
    .split(WHITESPACE_PATTERN)
    .filter((token) => !ACADEMIC_TITLE_SHAPES.has(titleShape(token)))
    .join(" ")
    .replace(REPEATED_SEPARATOR_PATTERN, ",")
    .replace(DANGLING_SEPARATOR_PATTERN, "");

/**
 * The key a printed name and a roster row are matched on.
 *
 * Two spellings of one judge (with or without titles, with or without
 * diacritics, spaced or punctuated differently) produce one key, and the key
 * is its own input: keying a key returns it unchanged.
 *
 * Word order is dropped because one court prints one judge both ways: the
 * Czech Constitutional Court's record card gives `Surname Firstname` while
 * its roster pages give `Firstname Surname`, and a key that kept the order
 * would leave every decision's bench unmatched.
 */
export const judgeNameKey = (printed: string): string =>
  stripNameKeyDiacritics(stripAcademicTitles(printed))
    .toLowerCase()
    .replace(NON_ALPHANUMERIC_PATTERN, " ")
    .trim()
    .split(WHITESPACE_PATTERN)
    .filter((part) => part.length > 0)
    .toSorted()
    .join("-");
