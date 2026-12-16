// parser-output-unchanged: parser primitives moved to @stll/legal-ast without behavior changes.
/**
 * Printed-page structure that survived into a decision's blocks.
 *
 * A decision that reaches its publisher as a printed page carries the
 * page's own layout: page numbers between paragraphs, sentences cut where a
 * line or a page ended, a number pushed to the start of the next line. A
 * parser that reads those lines without the shared owners (the line reflow
 * in `hard-wrapped-lines.ts`, the page furniture in `page-furniture.ts`)
 * stores the layout as structure, and every reader of the blocks (the
 * reader's paragraphs, search, citation extraction, the AI pipeline) takes
 * it for the court's.
 *
 * The specific defect is always a parser's and is fixed there, through the
 * owners. This is the class-level guard, like `markup-residue.ts`: one scan
 * over the blocks every source produces, whatever its jurisdiction or
 * format. It runs inside `validateAst` for parsed decisions, and the
 * structure-fidelity guard test runs it over every adapter's recorded
 * fixtures against a shrink-only baseline.
 *
 * The printed-page rules are language-agnostic and read only what the
 * blocks state: their order, type, role and text. The role rules read a line
 * through its language's role grammar (`@stll/legal-ast/decision-role-grammar`),
 * the same owner every parser of that language calls, so a check and a
 * parser can never read a signature or a reasons heading differently.
 */

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import {
  type DecisionRoleGrammar,
  decisionRoleGrammarOf,
} from "@stll/legal-ast/decision-role-grammar";
// parser-output-unchanged: imports the document AST from its package owner
import type { Block, ParagraphBlock } from "@stll/legal-ast/document-ast";
import {
  continuesAcrossPageBreak,
  isPageNumberLine,
} from "@stll/legal-ast/page-furniture";
import {
  PRINTED_LABEL_KIND,
  readPrintedLabel,
} from "@stll/legal-ast/printed-paragraph-labels";

import { inDocumentLinkTargets } from "./note-call-links";

export const STRUCTURE_FIDELITY_RULES = {
  /** A paragraph that is only a page number: the page's, not the court's. */
  PAGE_NUMBER_BLOCK: "page-number-block",
  /** A sentence that goes on in the next paragraph of the same role. */
  SENTENCE_CUT: "sentence-cut",
  /**
   * A paragraph opening on a bare number and a word: a page number or a
   * superscript the line above lost (`art. 479` / `45 wzorców`), or a
   * date cut off its sentence (`dnia` / `22 marca 2018 r.`).
   */
  STRAY_LEADING_NUMBER: "stray-leading-number",
  /**
   * Holding after the signatures: the operative part ends before the
   * judges sign, so a role carried past them was never closed.
   */
  HOLDING_AFTER_SIGNATURE: "holding-after-signature",
  /**
   * A line the decision is signed with, read as its ruling: the parser
   * carried the operative part past the end of it.
   */
  SIGNATURE_AS_HOLDING: "signature-as-holding",
  /**
   * Holding after the reasons heading: the ruling precedes the reasons, so
   * a parser that did not see the heading read the reasons as the ruling.
   */
  HOLDING_AFTER_REASONS: "holding-after-reasons",
  /**
   * The recital or the legal basis before the ruling, read as the ruling:
   * the parser opened the operative part before its first operative line.
   */
  RECITAL_AS_HOLDING: "recital-as-holding",
  /**
   * A decision that opens a ruling before its reasons and holds no holding
   * block: the parser read the ruling as head matter or as reasons.
   */
  RULING_WITHOUT_HOLDING: "ruling-without-holding",
  /**
   * The instruction on the remedy against the decision, read as its ruling:
   * the parser carried the operative part on past the ruling's end.
   */
  INSTRUCTION_AS_HOLDING: "instruction-as-holding",
  /**
   * A labelled note no in-document link reaches: the parser read the
   * note but dropped the call that points to it, so a reader meets the
   * mark in the text and cannot reach what it marks.
   */
  UNCALLED_NOTE: "uncalled-note",
  /**
   * An in-document link to an anchor no block of the document carries:
   * the reader's jump lands nowhere.
   */
  DANGLING_LINK: "dangling-link",
} as const;

type StructureFidelityRule =
  (typeof STRUCTURE_FIDELITY_RULES)[keyof typeof STRUCTURE_FIDELITY_RULES];

export type StructureFidelityFinding = {
  rule: StructureFidelityRule;
  anchorId: string;
  excerpt: string;
};

const EXCERPT_CHARS = 120;

/**
 * A number, then a lower-case word: not a list item (`2.`, `2)`), not a
 * year or an amount (four digits and more), not a docket or a reporter
 * citation (`23 Cdo 3470/2015`, `322 U.S. 385`), whose next word is
 * capitalised.
 */
const STRAY_LEADING_NUMBER_RE = /^\d{1,3}\s+\p{Ll}/u;

/**
 * A paragraph opening on a short label (`žalobce:`, `orzeka:`, `písm. b):`):
 * head matter and enumerations set apart by the court, whose clauses run on
 * from the paragraph before by design.
 */
const OPENS_ON_LABEL_RE = /^[^:\n]{1,25}:/u;

/**
 * One word and no punctuation, between two labelled lines: the separator a
 * court sets on its own line between parties (`žalobce: …` / `proti` /
 * `žalovaná: …`), not the rest of a cut sentence.
 */
const SEPARATOR_WORD_RE = /^\p{L}+$/u;

const separatesLabelledLines = (
  nextText: string,
  afterNext: Block | undefined,
): boolean =>
  SEPARATOR_WORD_RE.test(nextText) &&
  afterNext?.type === "paragraph" &&
  OPENS_ON_LABEL_RE.test(afterNext.plainText.trim());

/** The labels a list's points open on: `2.`, `2)`, `b)`, `5.5.`. */
const LIST_POINT_KINDS: ReadonlySet<string> = new Set([
  PRINTED_LABEL_KIND.NUMBER,
  PRINTED_LABEL_KIND.SUBNUMBER,
  PRINTED_LABEL_KIND.LETTER,
]);

/** A list point a sentence names before its label (`v bode 2) …`). */
const NAMED_POINT_PREFIX = "v bode ";

/**
 * Whether a paragraph is a point of a list the sentence runs on into,
 * opening on its label as the printed-label grammar reads it (`b) …`,
 * `v bode 2) …`): the list's own paragraph, not the rest of a cut sentence.
 */
const opensListPoint = (text: string): boolean => {
  const point = text.startsWith(NAMED_POINT_PREFIX)
    ? text.slice(NAMED_POINT_PREFIX.length)
    : text;
  const label = readPrintedLabel(point);
  return label !== null && LIST_POINT_KINDS.has(label.kind);
};

/**
 * Whether a paragraph break inside a criminal verdict's ruling falls at one
 * of the verdict's formula lines (`uznáva sa za vinného, že`, `teda`), which
 * the court prints on lines of their own.
 */
const breaksAtVerdictFormula = (
  grammar: DecisionRoleGrammar | undefined,
  role: string | undefined,
  text: string,
  nextText: string,
): boolean =>
  role === "holding" &&
  grammar?.isVerdictFormulaLine !== undefined &&
  (grammar.isVerdictFormulaLine(text) ||
    grammar.isVerdictFormulaLine(nextText));

/**
 * A party's line in the Court of Justice's list of appearances, ended with a
 * comma: set on a dash (`– w imieniu Komisji Europejskiej – B.-R. Killmann
 * oraz W. Roels, w charakterze pełnomocników,`) or naming the party's agents
 * (`…, by E. Montaguti and F. Wilman, acting as Agents,`).
 */
const DASH_BULLET_RE = /^[-–—]\s/u;
const AGENTS_ENDING_RE =
  /(?:acting as Agents?|w charakterze pełnomocnik(?:a|ów))$/u;

const isPartyLine = (text: string): boolean => {
  if (!text.endsWith(",")) {
    return false;
  }
  const withoutComma = text.slice(0, -1).trimEnd();
  return DASH_BULLET_RE.test(text) || AGENTS_ENDING_RE.test(withoutComma);
};

/**
 * The recital the Court of Justice runs on in a paragraph of its own after
 * its list of appearances: `podjąwszy …`, `after hearing the Opinion …`.
 */
const RECITAL_OPENING_RE =
  /^(?:podjąwszy|po wysłuchaniu|po zapoznaniu się|after hearing|having regard|having considered)(?=[\s,])/u;

/**
 * The formula the Court of Justice sets on a line of its own in an
 * operative part, after the provision it interprets: `należy interpretować
 * w ten sposób, że:`, `must be interpreted as …`.
 */
const INTERPRETATION_FORMULA_RE =
  /^(?:należy interpretować (?:w ten sposób|jako)|must be interpreted as)(?=[\s,:])/u;

/** Whether a paragraph break is a court's own layout, not a cut sentence. */
const breaksAtCourtLayout = (text: string, nextText: string): boolean =>
  (isPartyLine(text) && RECITAL_OPENING_RE.test(nextText)) ||
  INTERPRETATION_FORMULA_RE.test(nextText);

/**
 * A quotation closed on a finished sentence (`… thereof.’`, `… blocage […]”`,
 * `… non-alpha).’`), whichever marks the language quotes with.
 */
const CLOSED_QUOTATION_RE =
  /(?:[.!?…]|\[(?:…|\.{3})\])[\p{Pe}\p{Pf}“"']*[\p{Pf}“"']$/u;

/** A contents line: a title, then the page the heading is printed on. */
const CONTENTS_LINE_RE = /\S\s+\d{1,4}$/u;
/** The lower-case roman point a contents line opens on: `ii) …`. */
const ROMAN_POINT_RE = /^[ivxl]+\)\s/u;

/** A printed paragraph number, then a sentence of its own: `321 Nevertheless`. */
const PRINTED_NUMBER_RE = /^(?<number>\d{1,4})\s+[^\p{Ll}\d\s]/u;

/** A paragraph's number: the one its source states, else the one it prints. */
const paragraphNumber = (
  { number }: ParagraphBlock,
  text: string,
): number | undefined => {
  const printed = PRINTED_NUMBER_RE.exec(text)?.groups?.["number"];
  if (number !== undefined || printed === undefined) {
    return number;
  }
  return parseIntegerToken(printed).unwrapOr(undefined);
};

/**
 * A paragraph that goes on in lower case, past a number it prints: the rest
 * of the sentence before it, even where the court numbers both.
 */
const GOES_ON_IN_LOWER_CASE_RE = /^(?:\d{1,4}\s+)?\p{Ll}/u;

/**
 * Whether a paragraph break is one the document's own structure states: a
 * sentence the court numbered, after a finished quotation or after the
 * paragraph numbered before it (which the court may print with no full
 * stop), or one line of the publisher's table of contents after another.
 */
const breaksAtStatedStructure = (
  block: ParagraphBlock,
  next: ParagraphBlock,
  text: string,
  nextText: string,
): boolean => {
  const nextNumber = GOES_ON_IN_LOWER_CASE_RE.test(nextText)
    ? undefined
    : paragraphNumber(next, nextText);
  return (
    (nextNumber !== undefined &&
      (CLOSED_QUOTATION_RE.test(text) ||
        paragraphNumber(block, text) === nextNumber - 1)) ||
    (block.role === "publisher-note" &&
      CONTENTS_LINE_RE.test(text) &&
      CONTENTS_LINE_RE.test(nextText) &&
      ROMAN_POINT_RE.test(nextText))
  );
};

/**
 * A paragraph opening on a full date (`1 lipca 2024 r. …`, `22 March
 * 2018 …`): after a sentence that ended, a sentence that opens on its date,
 * not a date cut off the line above.
 */
const OPENS_ON_FULL_DATE_RE = /^\d{1,2}\s+\p{L}+\s+\d{4}\b/u;
const ENDS_SENTENCE_RE = /[.!?…]$/u;

/** Units a table row prints beside its figures, compared lowercased. */
const TABLE_UNITS: ReadonlySet<string> = new Set([
  "%",
  "‰",
  "°",
  "°c",
  "m",
  "cm",
  "mm",
  "km",
  "m2",
  "m3",
  "m/s",
  "km/h",
  "kg",
  "g",
  "mg",
  "t",
  "l",
  "ml",
  "s",
  "min",
  "h",
  "kw",
  "mw",
  "kwh",
  "mwh",
  "db",
  "pa",
  "hz",
]);
/** Tokens carrying a digit a row needs before it can be a table row. */
const TABLE_MIN_FIGURES = 3;
/**
 * Share of a row's tokens that must be figures or units, strictly above:
 * a citation of a provision (`§ 75 Abs. 1 und 75 Abs. 2 der GewO 1994`)
 * stays at half and is prose.
 */
const TABLE_FIGURE_SHARE = 0.5;
const TRAILING_PUNCTUATION_RE = /[,;.)]$/u;

/**
 * A printed table row, not prose: it carries no sentence a page could cut,
 * so neither it nor its neighbour is judged for one.
 */
const isTableRow = (text: string): boolean => {
  const tokens = text.split(/\s+/u).filter((token) => token.length > 0);
  const figures = tokens.filter((token) => /\d/u.test(token)).length;
  const units = tokens.filter((token) =>
    TABLE_UNITS.has(token.toLowerCase().replace(TRAILING_PUNCTUATION_RE, "")),
  ).length;
  return (
    figures >= TABLE_MIN_FIGURES &&
    (figures + units) / tokens.length > TABLE_FIGURE_SHARE
  );
};

const excerptOf = (text: string): string => text.slice(0, EXCERPT_CHARS);

type RoleReading = {
  grammar: DecisionRoleGrammar | undefined;
  reasoned: boolean;
  /** Whether a line that rules has been read: the head matter is over. */
  ruled: boolean;
  /** The first block before the reasons that opens a ruling. */
  rulingOpening: Block | undefined;
  /** Whether any paragraph is the decision's holding. */
  held: boolean;
};

/** Whether a block opens the reasons, by the language's grammar. */
const opensReasons = (
  grammar: DecisionRoleGrammar | undefined,
  block: Block,
): boolean =>
  grammar !== undefined &&
  (block.type === "heading" || block.type === "paragraph") &&
  grammar.isReasonsHeading(block.plainText);

/** The role rules a holding paragraph breaks, by the language's grammar. */
const holdingRoleRules = (
  { grammar, reasoned, ruled }: RoleReading,
  text: string,
): StructureFidelityRule[] => [
  ...(reasoned ? [STRUCTURE_FIDELITY_RULES.HOLDING_AFTER_REASONS] : []),
  ...(grammar?.isSignatureLine?.(text) === true
    ? [STRUCTURE_FIDELITY_RULES.SIGNATURE_AS_HOLDING]
    : []),
  ...(!ruled && grammar?.isRecitalLine?.(text) === true
    ? [STRUCTURE_FIDELITY_RULES.RECITAL_AS_HOLDING]
    : []),
  ...(grammar?.isAppealInstruction?.(text) === true
    ? [STRUCTURE_FIDELITY_RULES.INSTRUCTION_AS_HOLDING]
    : []),
];

/** Whether a block opens a ruling, by the language's grammar. */
const opensRuling = (
  grammar: DecisionRoleGrammar | undefined,
  block: Block,
): boolean =>
  (block.type === "heading" || block.type === "paragraph") &&
  grammar?.opensRuling?.(block.plainText) === true;

/** Whether a block rules, by the language's grammar. */
const rules = (
  grammar: DecisionRoleGrammar | undefined,
  block: Block,
): boolean =>
  (block.type === "heading" || block.type === "paragraph") &&
  grammar?.isOperativeLine?.(block.plainText) === true;

/**
 * Every printed-page structure the blocks carry, in document order, and
 * every role the decision's language grammar reads otherwise.
 */
/**
 * Whether a paragraph opens on a bare number the line above lost, rather
 * than a sentence opening on its date after one that ended.
 */
const opensOnStrayNumber = (
  text: string,
  previous: Block | undefined,
): boolean =>
  STRAY_LEADING_NUMBER_RE.test(text) &&
  !(
    OPENS_ON_FULL_DATE_RE.test(text) &&
    previous?.type === "paragraph" &&
    ENDS_SENTENCE_RE.test(previous.plainText.trim())
  );

/**
 * Whether a paragraph's sentence goes on in the next paragraph of its role,
 * past every layout a court or a table sets on lines of their own.
 */
const cutsSentence = ({
  grammar,
  role,
  text,
  nextText,
  afterNext,
}: {
  grammar: DecisionRoleGrammar | undefined;
  role: string | undefined;
  text: string;
  nextText: string;
  afterNext: Block | undefined;
}): boolean =>
  !OPENS_ON_LABEL_RE.test(nextText) &&
  !isTableRow(text) &&
  !isTableRow(nextText) &&
  !separatesLabelledLines(nextText, afterNext) &&
  !opensListPoint(nextText) &&
  !breaksAtVerdictFormula(grammar, role, text, nextText) &&
  !breaksAtCourtLayout(text, nextText) &&
  continuesAcrossPageBreak(text, nextText);

/**
 * What the document is. `decision` (the default) is a court's or an
 * authority's ruling; `other` is a document that rules on nothing (a
 * brochure, guidance, a newsletter), whose ruling verbs open no ruling.
 */
export type StructureFidelityDocument = "decision" | "other";

export const structureFidelityIn = (
  blocks: readonly Block[],
  language?: string,
  document: StructureFidelityDocument = "decision",
): StructureFidelityFinding[] => {
  const findings: StructureFidelityFinding[] = [];
  let signed = false;
  const reading: RoleReading = {
    grammar: decisionRoleGrammarOf(language),
    reasoned: false,
    ruled: false,
    rulingOpening: undefined,
    held: false,
  };
  for (const [index, block] of blocks.entries()) {
    const opens = opensReasons(reading.grammar, block);
    reading.ruled ||= rules(reading.grammar, block);
    if (
      reading.rulingOpening === undefined &&
      !reading.reasoned &&
      opensRuling(reading.grammar, block)
    ) {
      reading.rulingOpening = block;
    }
    if (block.type !== "paragraph") {
      reading.reasoned ||= opens;
      continue;
    }
    const text = block.plainText.trim();
    const finding = (rule: StructureFidelityRule, excerpt = text) =>
      findings.push({
        rule,
        anchorId: block.anchorId,
        excerpt: excerptOf(excerpt),
      });
    if (block.role === "signature") {
      signed = true;
    }
    if (block.role === "holding" && signed) {
      finding(STRUCTURE_FIDELITY_RULES.HOLDING_AFTER_SIGNATURE);
    }
    if (block.role === "holding") {
      reading.held = true;
      for (const rule of holdingRoleRules(reading, text)) {
        finding(rule);
      }
    }
    if (isPageNumberLine(text)) {
      finding(STRUCTURE_FIDELITY_RULES.PAGE_NUMBER_BLOCK);
    } else if (opensOnStrayNumber(text, blocks[index - 1])) {
      finding(STRUCTURE_FIDELITY_RULES.STRAY_LEADING_NUMBER);
    }
    const next = blocks[index + 1];
    const nextText = next?.plainText.trim() ?? "";
    if (
      next?.type === "paragraph" &&
      next.role === block.role &&
      !breaksAtStatedStructure(block, next, text, nextText) &&
      cutsSentence({
        grammar: reading.grammar,
        role: block.role,
        text,
        nextText,
        afterNext: blocks[index + 2],
      })
    ) {
      finding(
        STRUCTURE_FIDELITY_RULES.SENTENCE_CUT,
        `${text.slice(-EXCERPT_CHARS / 2)} ⏎ ${nextText}`,
      );
    }
    reading.reasoned ||= opens;
  }
  const opening = reading.rulingOpening;
  if (document === "decision" && opening !== undefined && !reading.held) {
    findings.push({
      rule: STRUCTURE_FIDELITY_RULES.RULING_WITHOUT_HOLDING,
      anchorId: opening.anchorId,
      excerpt: excerptOf(opening.plainText.trim()),
    });
  }
  findings.push(...noteLinkFindings(blocks));
  return findings;
};

/** Notes no link reaches, and in-document links that reach no block. */
const noteLinkFindings = (
  blocks: readonly Block[],
): StructureFidelityFinding[] => {
  const findings: StructureFidelityFinding[] = [];
  const targets = inDocumentLinkTargets(blocks);
  const notes = new Set<string>();
  for (const block of blocks) {
    const note = "note" in block ? block.note : undefined;
    if (note === undefined || note.label.trim() === "") {
      continue;
    }
    // A note spread over several blocks is called once, at its first.
    if (note.noteId !== undefined) {
      if (notes.has(note.noteId)) {
        continue;
      }
      notes.add(note.noteId);
    }
    if (!targets.has(block.anchorId)) {
      findings.push({
        rule: STRUCTURE_FIDELITY_RULES.UNCALLED_NOTE,
        anchorId: block.anchorId,
        excerpt: excerptOf(`[${note.label}] ${block.plainText.trim()}`),
      });
    }
  }
  const anchors = new Set(blocks.map(({ anchorId }) => anchorId));
  for (const target of targets) {
    if (!anchors.has(target)) {
      findings.push({
        rule: STRUCTURE_FIDELITY_RULES.DANGLING_LINK,
        anchorId: target,
        excerpt: excerptOf(`#${target}`),
      });
    }
  }
  return findings;
};
