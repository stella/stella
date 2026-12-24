// parser-output-unchanged: [sk-us] only adds isSkVerdictFormulaLine, which only the structure-fidelity guard calls; this source's lines are read as before.
// parser-output-unchanged: [sk-us] only adds isSkReasoningTitle, which this source's reader never calls; its lines are read as before.
// parser-output-unchanged: [sk-courts] only adds isSkVerdictFormulaLine, which only the structure-fidelity guard calls; this source's lines are read as before.
import { collapseSpacedLetters } from "@stll/text-normalize";

import { caseLawSectionHeading } from "./case-law-heading";

/**
 * How a Slovak court decision names its own parts.
 *
 * Shared because one court publishes the same decision twice, as a file and
 * as markup, and the two renderings carry the same words with different
 * typography: the file spaces a section marker out with bold glyphs, the
 * markup spaces it out with literal spaces. A parser per rendering that
 * spelled the vocabulary itself would drift the day a court added a form of
 * words, and only one of the two would learn it.
 *
 * Every predicate takes a line as printed and reads it with its spacing
 * removed, so `r o z h o d o l :`, `rozh od ol :` and `rozhodol:` are one
 * marker. Both renderings space these words out, and neither does it a
 * letter at a time: the file and the markup are justified text, and the
 * gaps fall wherever the line needed them.
 */

/**
 * Decision type names that appear as a standalone title line, spelled the
 * way {@link normalized} reads a line: the comparison is against a line
 * with its spacing removed, so the vocabulary carries none either.
 */
const DECISION_TITLES = new Set([
  // The Constitutional Court's ruling on the merits.
  "nález",
  "uznesenie",
  "rozsudok",
  "rozsudokbezodôvodnenia",
  "trestnýrozkaz",
  "príkaz",
  "rozhodnutie",
  "uzneseniebezodôvodnenia",
]);

const HOLDING_MARKERS = ["rozhodol:", "rozhodla:", "rozhodlo:"];

const REASONING_MARKER = "odôvodnenie:";

const INSTRUCTION_MARKER = "poučenie:";

/**
 * A holding marker is the only one matched at the end of a line rather
 * than anchored at its start, so it is the only one that needs a length to
 * bound it: the court closes its preamble with `… takto` and prints the
 * marker on the next line, and a paragraph quoting the word would
 * otherwise read as a heading.
 */
const MARKER_LINE_MAX_CHARS = 40;

const normalized = (text: string): string =>
  collapseSpacedLetters(text.toLowerCase()).replaceAll(/\s+/gu, "");

export const isSkDecisionTitle = (text: string): boolean =>
  DECISION_TITLES.has(normalized(text));

/**
 * The formula a court decides under, printed with the title in the same
 * type (`ROZSUDOK` / `V MENE SLOVENSKEJ REPUBLIKY`). It is the court's
 * words, not its title, so it is never part of the `decision-title`; every
 * Slovak reader gives it the `opening-formula` role.
 */
const OPENING_FORMULAE: ReadonlySet<string> = new Set([
  "vmeneslovenskejrepubliky",
  "vmenerepubliky",
]);

export const isSkOpeningFormula = (text: string): boolean =>
  OPENING_FORMULAE.has(normalized(text));

/**
 * The state a court decides for, printed alone above the title
 * (`SLOVENSKÁ REPUBLIKA`). Read as the opening formula only above the title:
 * the same words on a line of their own further on are a party or a
 * sentence the layout broke there.
 */
export const isSkStateLine = (text: string): boolean =>
  normalized(text) === "slovenskárepublika";

/**
 * A row of the box the court portal prints at the head of every decision
 * file (`Súd: …`, `Spisová značka: …`, `ECLI: …`): the record's metadata
 * repeated, not the court's words, so never body text.
 */
const PORTAL_METADATA_ROW_RE =
  /^(?:Súd|Spisová značka|Identifikačné číslo súdneho spisu|Dátum vydania rozhodnutia|Meno a priezvisko sudcu, VSÚ|ECLI):/u;

export const isSkPortalMetadataRow = (text: string): boolean =>
  PORTAL_METADATA_ROW_RE.test(text.trim());

/**
 * A title line run on into the formula, as the court sets them in one type
 * (`ROZSUDOK V MENE` / `SLOVENSKEJ REPUBLIKY`): the offset in `text` where
 * the formula's first word begins, or nothing when the line is not that run.
 */
export const skTitleFormulaStart = (text: string): number | undefined => {
  const starts = [...text.matchAll(/\S+/gu)].map((word) => word.index);
  for (const start of starts.slice(1)) {
    if (
      isSkDecisionTitle(text.slice(0, start)) &&
      isSkOpeningFormula(text.slice(start))
    ) {
      return start;
    }
  }
  return undefined;
};

export const isSkHoldingMarker = (text: string): boolean => {
  if (text.trim().length > MARKER_LINE_MAX_CHARS) {
    return false;
  }
  const norm = normalized(text);
  return HOLDING_MARKERS.some((marker) => norm.endsWith(marker));
};

export const isSkReasoningMarker = (text: string): boolean =>
  normalized(text) === REASONING_MARKER;

/**
 * The marker as a court's own template sets it, a title without its colon:
 * `Odôvodnenie`, `ODÔVODNENIE`, `o d ô v o d n e n i e`. The whole line is the
 * word, and it is capitalized or spaced out: a lone lower-case `odôvodnenie`
 * is a sentence's last word on its own line. For a reader that also sees the
 * line set as a heading; without that the word alone says nothing.
 */
export const isSkReasoningTitle = (text: string): boolean => {
  const line = text.trim();
  return (
    `${normalized(line)}:` === REASONING_MARKER &&
    (line.startsWith("O") || /\s/u.test(line))
  );
};

/**
 * `startsWith`: this court prints `Poučenie:` with its sentence on the
 * same line rather than as a heading of its own.
 */
export const isSkInstructionMarker = (text: string): boolean =>
  normalized(text).startsWith(INSTRUCTION_MARKER);

/** Whether the instruction marker stands alone, with no sentence after it. */
export const isSkStandaloneInstructionMarker = (text: string): boolean =>
  normalized(text) === INSTRUCTION_MARKER;

/**
 * Closing formula:
 *   `V {City} dňa ...`   (obcan.justice.sk)
 *   `V {City} {date}`    (ustavnysud.sk, no `dňa`)
 *   `Vo {City} ...`      (locative variant)
 */
export const SK_CLOSING_RE = /^Vo?\s+\p{Lu}\p{Ll}+\s+(?:dňa\s|\d{1,2}\.\s)/u;

/** Judge signature: an academic title opens the line. */
export const SK_JUDGE_TITLE_RE =
  /^(?:JUDr\.|Mgr\.|doc\.|Ing\.|PhDr\.|RNDr\.|MUDr\.|PaedDr\.)\s/u;

/** A standalone Roman numeral, which this court uses as a part divider. */
export const SK_ROMAN_DIVIDER_RE = /^(?=[IVX])X{0,3}(?:IX|IV|V?I{0,3})\.$/u;

export type SkDocumentSection =
  "preamble" | "holding" | "reasoning" | "instruction" | "closing";

/** Roman dividers are structural everywhere; titled sections belong to reasoning. */
export const skSectionHeading = (text: string, section: SkDocumentSection) => {
  const trimmed = text.trim();
  if (SK_ROMAN_DIVIDER_RE.test(trimmed)) {
    return { level: 3 } as const;
  }
  if (section !== "reasoning") {
    return null;
  }
  // A cited constitutional docket is prose, even at the start of a line.
  if (/^[IVX]+\.\s+ÚS\b/u.test(trimmed)) {
    return null;
  }
  return caseLawSectionHeading(trimmed);
};

/**
 * The lines a criminal verdict prints between the parts of its ruling, each
 * on its own line: `uznáva sa za vinného, že`, `teda`, `čím spáchal`,
 * `pričom`, `za to mu súd ukladá`. The verdict's sentence runs on across
 * them by the court's own layout, not where a line or a page ended.
 */
const VERDICT_FORMULA_RE =
  /^(?:uznáva sa za vinn\p{Ll}+,? že|teda|čím spáchal\p{Ll}*|pričom|za to (?:mu|jej|im) súd ukladá)(?!\p{L})/iu;

/** Whether a line opens one of a criminal verdict's formula lines. */
export const isSkVerdictFormulaLine = (text: string): boolean =>
  VERDICT_FORMULA_RE.test(
    collapseSpacedLetters(text.trim()).replaceAll(/\s+/gu, " "),
  );
