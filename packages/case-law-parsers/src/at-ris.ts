import { Result } from "better-result";

import type { DecisionTextFidelity } from "@stll/api-contract/case-law-text-field";
import {
  type AtCourtTextSection,
  type AtPrintedLine,
  isAtBenchRecital,
  readAtDecisionRoles,
} from "@stll/case-law-parsers/at-decision-regions";
import {
  readRisContent,
  risBlocksTextFidelity,
  type RisEmbeddedFile,
  type RisItem,
} from "@stll/case-law-parsers/at-ris-markup";
import { ParseXmlError } from "@stll/case-law-parsers/parse-xml-error";
// parser-output-unchanged: imports moved to @stll/case-law-parsers; runtime behavior unchanged.
// parser-output-unchanged: lists are appended one element at a time instead of spread into push; same elements, same order.
// parser-output-unchanged: parser primitives moved to @stll/legal-ast without behavior changes.
import { pushEach } from "@stll/collections";
// parser-output-unchanged: HTML loads through @stll/html, which reproduces cheerio.load output; parsed content is unchanged.
/** Parse the publisher-structured XML served by Austria's RIS. */
import { load } from "@stll/html";
import {
  type Block,
  type DocumentAst,
  type HeadingBlock,
  type Inline,
  isApparatusRole,
  type ParagraphBlock,
  type ParagraphRole,
  plainTextOf,
  startsDecisionBody,
  type TableBlock,
  type TableCell,
} from "@stll/legal-ast/document-ast";
import { IMAGE_PLACEHOLDER } from "@stll/legal-ast/inline";
import {
  normalizeInlineLine,
  stripInlineLinePrefix,
} from "@stll/legal-ast/inline-line";
import { readInlineLetterSpacing } from "@stll/legal-ast/letter-spacing";

export type ParseRisDecisionInput = {
  sourceDocumentId: string;
  caseNumber: string;
  ecli: string | undefined;
  court: string;
  decisionDate: string | undefined;
  decisionType: string | undefined;
  sourceUrl: string | undefined;
  xml: string;
};

/**
 * The text of each section the document prints, under the content type the
 * publisher labels it with.
 *
 * Sections of one content type are joined in printed order: a court writes
 * its reasons as many paragraphs, and a reader of `text` wants the passage,
 * not its first paragraph.
 */
export type RisDocumentSections = Readonly<Record<string, string>>;

export type ParseRisDecisionOutput = {
  documentAst: DocumentAst;
  /** Set when the text read differs from what the publisher printed. */
  textFidelity: DecisionTextFidelity | undefined;
  /** Elements outside the RIS vocabulary; their text is kept. */
  unknownElements: readonly string[];
  /** Files the document embeds; the text holds a marker for each. */
  embeddedFiles: readonly RisEmbeddedFile[];
  /** True when margin-number candidates had a gap or did not start at 1. */
  marginNumberDoubt: boolean;
  /** Borderless layout tables read as paragraphs instead of TableBlocks. */
  layoutTables: number;
  fulltext: string;
  sections: RisDocumentSections;
};

const paragraphRole = (
  contentType: string | undefined,
): ParagraphRole | undefined => {
  switch (contentType) {
    case "entscheidungsdatum":
    case "gericht":
    case "organ":
    case "kopf": {
      return "intro";
    }
    case "gz": {
      return "case-number";
    }
    case "schlusssatz": {
      return "closing";
    }
    case "spruch": {
      return "holding";
    }
    case "begruendung":
    case "rechtlichebeurteilung":
    case "text": {
      return "argumentation";
    }
    case "leitsatz": {
      return "syllabus";
    }
    case "betreff": {
      return "summary";
    }
    case "rechtssatz":
    case "strs": {
      return "headnotes";
    }
    case "ecli":
    case "entscheidungstexte":
    case "hinweisstrs":
    case "kurzbezeichnung":
    case "norm":
    case "rechtssatznummer": {
      return "apparatus";
    }
    case "unterschrift": {
      return "signature";
    }
    case undefined: {
      return undefined;
    }
    default: {
      return undefined;
    }
  }
};

/**
 * The court's own text, by where the publisher filed it. Its role comes from
 * what the court printed (`readAtDecisionRoles`); the label only says
 * where the text starts.
 */
const courtTextSection = (
  contentType: string | undefined,
): AtCourtTextSection | undefined => {
  switch (contentType) {
    case "spruch": {
      return "operative";
    }
    case "begruendung":
    case "rechtlichebeurteilung": {
      return "reasons";
    }
    case "text": {
      return "text";
    }
    case undefined: {
      return undefined;
    }
    default: {
      return undefined;
    }
  }
};

/**
 * The role of a publisher field. The VwGH files its bench recital under
 * `betreff`; elsewhere that label holds the publisher's subject line.
 */
const publisherFieldRole = (
  contentType: string | undefined,
  text: string,
): ParagraphRole | undefined =>
  contentType === "betreff" && isAtBenchRecital(text)
    ? "intro"
    : paragraphRole(contentType);

/**
 * Every content type this document labels a section with.
 *
 * The inventory reads the stored XML through this, so a section type the
 * publisher starts printing arrives as a named field rather than as a
 * paragraph nothing accounted for. Page furniture is left out for the reason
 * the parser drops it: the header and footer repeat the host and the page
 * number, and neither is a section of the decision. A payload with no
 * decision element in it labels nothing, which is what the caller is told:
 * the parser below is where an unreadable document is an error.
 */
// parser-output-unchanged: ancestor check replaces repeated full-tree selector in listRisDocumentContentTypes; parsed output unchanged.
export const listRisDocumentContentTypes = (xml: string): readonly string[] => {
  const $ = load(xml, { xml: true });
  const content = $("nutzdaten").first();
  const root = content.get(0);
  const contentTypes = new Set<string>();
  content.find("absatz[ct]").each((_, element) => {
    let parent = element.parent;
    while (parent !== null && parent !== root) {
      if (
        "name" in parent &&
        (parent.name === "kzinhalt" || parent.name === "fzinhalt")
      ) {
        return;
      }
      parent = parent.parent;
    }
    const contentType = element.attribs["ct"];
    if (contentType !== undefined && contentType !== "") {
      contentTypes.add(contentType);
    }
  });
  return [...contentTypes];
};

type RisParagraphItem = Extract<RisItem, { type: "paragraph" }>;

/**
 * A printed line this long was filled to a margin; a shorter one is a
 * heading, a label or a field. The `abstand` share of a document does not
 * say which it is: across the recorded decisions it runs continuously from
 * 0 to 0.96, with transcripts and one-paragraph-per-`absatz` decisions on
 * both sides of any cut. The boundary between two lines does.
 */
export const MIN_WRAPPED_LINE_CHARS = 55;

/** A sentence ends here: the author ended the line, not a margin. */
const SENTENCE_END_RE = /[.!?:;]["'’“”»«)\]]*$/u;

/**
 * A list marker, numbered point or `Label:` field opens a unit of its own. A
 * point's number is never followed by another digit, so a section reference
 * that wrapped (`nach Nummer` / `5.3.3 oder …`) is not one.
 */
const STRUCTURAL_START_RE =
  /^(?:\[\d{1,4}\]|\(?\d{1,3}[.)](?!\d)|\(?[IVXLC]{1,6}[.)]|\(?\p{L}\)|[-–•*]|\p{Lu}[\p{L}/ ]{1,30}:\s)/u;

/** No sentence opens on a lowercase letter or a digit. */
const CONTINUATION_START_RE = /^[\p{Ll}\d]/u;

const LOWERCASE_START_RE = /^\p{Ll}/u;

/**
 * A line that fills the measure and stops mid-sentence goes on in the next.
 * A shorter one ends its paragraph, unless the next line opens in lowercase
 * or on a digit: a justified line that wrapped one long word
 * (`Grundstücksflächen` / `erhalten.`) or a number (`§ 74 GewO` / `1994`)
 * still continues.
 */
const continuesLine = (above: string, below: string): boolean =>
  !SENTENCE_END_RE.test(above) &&
  !STRUCTURAL_START_RE.test(below) &&
  (above.length >= MIN_WRAPPED_LINE_CHARS || CONTINUATION_START_RE.test(below));

type WrappedLine = { item: RisParagraphItem; lastLine: string };

/**
 * Whether `item` goes on from the open line. Lines of one element join as
 * `continuesLine` says, an `abstand` between them only before a lowercase
 * line. A list item joins only the closing text after its list, when that
 * text goes on in lowercase: the publisher closed the list mid-sentence.
 */
const joinsLine = (
  current: WrappedLine,
  item: RisParagraphItem,
  { below, spaced }: { below: string; spaced: boolean },
): boolean => {
  if (
    item.contentType !== current.item.contentType ||
    item.marginNumber !== undefined
  ) {
    return false;
  }
  if (current.item.element === "listelem") {
    return (
      item.element === "schluss" &&
      !spaced &&
      !SENTENCE_END_RE.test(current.lastLine) &&
      LOWERCASE_START_RE.test(below)
    );
  }
  return (
    item.element === current.item.element &&
    continuesLine(current.lastLine, below) &&
    (!spaced || LOWERCASE_START_RE.test(below))
  );
};

/**
 * An apparatus section (citing decisions, norms, numbers) is a register:
 * each `absatz` is an entry of its own, however it ends, so none wraps.
 */
const wrappableText = (item: RisItem | undefined): string | undefined => {
  if (
    item?.type !== "paragraph" ||
    item.element === "text" ||
    item.layout === "pre" ||
    paragraphRole(item.contentType) === "apparatus"
  ) {
    return undefined;
  }
  const text = plainTextOf(item.inlines);
  // A picture between two lines is no part of the sentence around it.
  return text.replaceAll(IMAGE_PLACEHOLDER.text, "").trim() === ""
    ? undefined
    : text;
};

/**
 * Join the printed lines of a transcript into paragraphs: consecutive
 * `absatz` lines of one prose content type belong to one paragraph when the
 * first stops mid-sentence and the second goes on (see `continuesLine`). An
 * `abstand` between them ends the paragraph unless the second line opens in
 * lowercase: a transcript that spaces its printed lines still continues its
 * sentence. Each boundary is judged on the printed line before it, never on
 * the paragraph joined so far.
 */
export const joinWrappedLines = (items: readonly RisItem[]): RisItem[] => {
  const joined: RisItem[] = [];
  let current: WrappedLine | undefined;
  let spacing: RisItem[] = [];
  for (const item of items) {
    if (item.type === "break" && current !== undefined) {
      spacing.push(item);
      continue;
    }
    const below = wrappableText(item);
    if (
      current !== undefined &&
      item.type === "paragraph" &&
      below !== undefined &&
      joinsLine(current, item, { below, spaced: spacing.length > 0 })
    ) {
      current.item.inlines.push({ type: "text", text: " " });
      pushEach(current.item.inlines, item.inlines);
      current.lastLine = below;
      spacing = [];
      continue;
    }
    if (current !== undefined) {
      joined.push(current.item);
      pushEach(joined, spacing);
      current = undefined;
      spacing = [];
    }
    if (item.type === "paragraph" && below !== undefined) {
      current = {
        item: { ...item, inlines: [...item.inlines] },
        lastLine: below,
      };
      continue;
    }
    joined.push(item);
  }
  if (current !== undefined) {
    joined.push(current.item);
    pushEach(joined, spacing);
  }
  return joined;
};

type RisParseFailure = "no-text" | "no-blocks";

const FAILURE_MESSAGE = {
  "no-text": "RIS XML nutzdaten element has no decision text",
  "no-blocks": "RIS XML decision text produced no document blocks",
} as const satisfies Record<RisParseFailure, string>;

const parseFailure = (failure: RisParseFailure, cause?: unknown) =>
  Result.err(new ParseXmlError({ message: FAILURE_MESSAGE[failure], cause }));

/** Whether a heading over `next` titles publisher head matter, not the decision. */
const titlesHeadMatter = (next: RisItem | undefined): boolean => {
  if (next?.type !== "paragraph" || next.element !== "absatz") {
    return false;
  }
  const role = paragraphRole(next.contentType);
  return isApparatusRole(role) || role === "intro" || role === "case-number";
};

const LEADING_MARGIN_NUMBER_RE = /^\d+\s+/u;
const OPENING_DIRECTED_QUOTE_RE = /^[„«»‚]/u;
const LETTER_RE = /\p{L}/u;

type QuoteAnalysis = {
  /** Paragraph indices strictly inside a cleanly closed directed quotation. */
  readonly closedQuoted: ReadonlySet<number>;
  /**
   * Paragraph indices at or after an unbalanced quotation (odd straight `"`,
   * stray closer, or unclosed directed opener): any candidate margin number
   * here triggers `doubt: true` and leaves all blocks unnumbered.
   */
  readonly doubtful: ReadonlySet<number>;
};

type DirectedQuoteState = {
  germanDouble: number;
  germanSingle: number;
  guillemet: number;
  guillemetOpener: "»" | "«" | undefined;
  guillemetOrientation: "»" | "«" | undefined;
};

const totalDirectedDepth = (state: DirectedQuoteState): number =>
  state.germanDouble + state.germanSingle + state.guillemet;

/**
 * Scan one paragraph's quotation marks without guessing across mark families.
 * Returns `true` when the paragraph has an odd count of straight `"` or a
 * directed closer with no matching open partner.
 */
const scanDirectedQuotes = (
  text: string,
  state: DirectedQuoteState,
): boolean => {
  const chars = [...text];
  let straightCount = 0;
  let strayCloser = false;

  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (ch === '"') {
      straightCount += 1;
    } else if (ch === "„") {
      state.germanDouble += 1;
    } else if (ch === "“" || ch === "”") {
      if (state.germanDouble > 0) {
        state.germanDouble -= 1;
      } else {
        strayCloser = true;
      }
    } else if (ch === "‚") {
      state.germanSingle += 1;
    } else if (
      ch === "‘" ||
      (ch === "’" &&
        !(
          LETTER_RE.test(chars[i - 1] ?? "") &&
          LETTER_RE.test(chars[i + 1] ?? "")
        ))
    ) {
      if (state.germanSingle > 0) {
        state.germanSingle -= 1;
      } else if (ch === "‘") {
        strayCloser = true;
      }
    } else if (ch === "»" || ch === "«") {
      if (state.guillemet === 0) {
        if (
          state.guillemetOrientation !== undefined &&
          state.guillemetOrientation !== ch
        ) {
          strayCloser = true;
        } else {
          state.guillemetOrientation = ch;
          state.guillemetOpener = ch;
          state.guillemet = 1;
        }
      } else if (ch === state.guillemetOpener) {
        // Nested guillemets have ambiguous orientation across French/German styles.
        strayCloser = true;
      } else {
        const prev = chars[i - 1] ?? "";
        const next = chars[i + 1] ?? "";
        const openerPosition =
          (prev === "" || /\s/u.test(prev)) && LETTER_RE.test(next);
        if (openerPosition) {
          strayCloser = true;
        } else {
          state.guillemet -= 1;
          if (state.guillemet === 0) {
            state.guillemetOpener = undefined;
          }
        }
      }
    }
  }
  return straightCount % 2 === 1 || strayCloser;
};

/**
 * Simple quotation analysis without stacks or cross-mark guessing:
 * - Cleanly closed directed pairs (`„...“/”`, `«...»`, `»...«`, `‚...‘/’`)
 *   exclude quoted inner paragraphs from host margin numbering.
 * - An opening paragraph whose text starts with a directed opener is only
 *   excluded when the closed span also contains another candidate number
 *   (so `3<tab/>„Die Partei. / Sie hat Recht.“` keeps `n3`).
 * - Any unbalanced quotation (odd straight `"`, stray directed closer, or
 *   unclosed directed opener) marks paragraphs from there on as `doubtful`.
 */
const analyzeQuotations = (
  texts: readonly (string | undefined)[],
  candidateNumber: (index: number) => number | undefined,
): QuoteAnalysis => {
  const closedQuoted = new Set<number>();
  const doubtful = new Set<number>();
  const state: DirectedQuoteState = {
    germanDouble: 0,
    germanSingle: 0,
    guillemet: 0,
    guillemetOpener: undefined,
    guillemetOrientation: undefined,
  };
  let unbalancedSeen = false;
  let openSpan: number[] = [];
  let openerIndex: number | undefined;
  let anyOpenerIndex: number | undefined;

  for (const [index, text] of texts.entries()) {
    if (text === undefined) {
      continue;
    }
    const depthBefore = totalDirectedDepth(state);
    if (depthBefore > 0) {
      openSpan.push(index);
    }
    if (scanDirectedQuotes(text, state)) {
      unbalancedSeen = true;
    }
    if (unbalancedSeen) {
      doubtful.add(index);
    }
    const depthAfter = totalDirectedDepth(state);
    if (depthBefore === 0 && depthAfter > 0) {
      openerIndex = OPENING_DIRECTED_QUOTE_RE.test(text) ? index : undefined;
      anyOpenerIndex = index;
      openSpan = [];
    } else if (depthBefore > 0 && depthAfter === 0) {
      if (openerIndex !== undefined) {
        const openerNum = candidateNumber(openerIndex);
        const firstInnerNum = openSpan
          .map((member) => candidateNumber(member))
          .find((num): num is number => num !== undefined);
        // Only treat the opening paragraph's number as quoted when the quoted
        // span continues that same numbering (e.g. `1|„... / 2|...“`).
        // A host number preceding an excerpt (`3|„Auszug: / 1|Fremd / 2|Ende.“`)
        // stays with the host.
        if (
          openerNum !== undefined &&
          firstInnerNum !== undefined &&
          firstInnerNum === openerNum + 1
        ) {
          closedQuoted.add(openerIndex);
        }
      }
      for (const member of openSpan) {
        closedQuoted.add(member);
      }
      openSpan = [];
      openerIndex = undefined;
      anyOpenerIndex = undefined;
    }
  }

  if (totalDirectedDepth(state) > 0) {
    if (anyOpenerIndex !== undefined) {
      doubtful.add(anyOpenerIndex);
    }
    for (const member of openSpan) {
      doubtful.add(member);
    }
  }
  return { closedQuoted, doubtful };
};

type ResolvedMarginNumbers = {
  readonly numbers: ReadonlyMap<number, number>;
  readonly doubt: boolean;
};

const isStrictSequenceFromOne = (values: readonly number[]): boolean =>
  values.length >= 2 && values.every((value, index) => value === index + 1);

/**
 * Resolve XML `N<tab/>` margin numbers in court body sections. Numbers inside
 * a properly closed quotation are treated as foreign (never adopted as the
 * court's own even if they match the next expected number). After an unclosed
 * quotation, a rising-by-one XML tab sequence is accepted; any break sets
 * `doubt: true` and leaves all blocks unnumbered.
 */
const resolveXmlMarginNumbers = (
  units: readonly RisItem[],
  rendered: readonly (
    { inlines: readonly Inline[]; text: string } | undefined
  )[],
): ResolvedMarginNumbers => {
  const postTexts = units.map((unit, index) => {
    const line = rendered[index];
    if (line === undefined) {
      return undefined;
    }
    if (unit.type === "heading") {
      return line.text;
    }
    if (unit.type !== "paragraph") {
      return undefined;
    }
    return unit.marginNumber === undefined
      ? line.text
      : line.text.replace(LEADING_MARGIN_NUMBER_RE, "");
  });
  const xmlCandidateNumber = (index: number): number | undefined => {
    const unit = units[index];
    return unit?.type === "paragraph" &&
      rendered[index] !== undefined &&
      courtTextSection(unit.contentType) !== undefined
      ? unit.marginNumber
      : undefined;
  };
  const { closedQuoted, doubtful } = analyzeQuotations(
    postTexts,
    xmlCandidateNumber,
  );
  const candidates: { unitIndex: number; number: number }[] = [];
  let expected = 1;

  for (const [index, unit] of units.entries()) {
    if (
      unit.type !== "paragraph" ||
      rendered[index] === undefined ||
      courtTextSection(unit.contentType) === undefined ||
      unit.marginNumber === undefined
    ) {
      continue;
    }
    if (doubtful.has(index)) {
      return { numbers: new Map(), doubt: true };
    }
    if (closedQuoted.has(index)) {
      continue;
    }
    if (unit.marginNumber === expected) {
      candidates.push({ unitIndex: index, number: unit.marginNumber });
      expected += 1;
    } else {
      return { numbers: new Map(), doubt: true };
    }
  }

  if (candidates.length === 0) {
    return { numbers: new Map(), doubt: false };
  }
  const values = candidates.map(({ number }) => number);
  if (!isStrictSequenceFromOne(values)) {
    return { numbers: new Map(), doubt: true };
  }
  return {
    numbers: new Map(
      candidates.map(({ unitIndex, number }) => [unitIndex, number]),
    ),
    doubt: false,
  };
};

const LEADING_BRACKET_MARGIN_RE = /^\[(?<num>[1-9]\d{0,3})\]\s+/u;
const REASONS_HEADING_RE = /^(?:entscheidungsgründe|begründung|gründe)\s*:?$/iu;

const isBracketBodyParagraph = (block: Block): block is ParagraphBlock =>
  block.type === "paragraph" &&
  block.role !== "closing" &&
  block.role !== "signature" &&
  block.role !== "publisher-note" &&
  block.role !== "intro" &&
  block.role !== "case-number" &&
  !isApparatusRole(block.role);

/**
 * Extract strict OGH `[N]` margin numbers directly from printed brackets.
 * Skips closed quotations and layout-table cells, never synthesizes missing
 * numbers, and flags doubt (leaving labels in text) on jumps, restarts, lone
 * `[1]`, unclosed straight-sign quotes, or bracket runs preceded by any
 * unnumbered reasoning line outside the closed reasons-heading list.
 */
const applyBracketMarginNumbers = (
  blocks: readonly Block[],
  tableParagraphBlocks: ReadonlySet<number>,
): { blocks: Block[]; doubt: boolean; prefixes: Map<number, string> } => {
  const bracketCandidateNumber = (blockIndex: number): number | undefined => {
    const block = blocks[blockIndex];
    if (
      block === undefined ||
      !isBracketBodyParagraph(block) ||
      tableParagraphBlocks.has(blockIndex)
    ) {
      return undefined;
    }
    const num = LEADING_BRACKET_MARGIN_RE.exec(block.plainText)?.groups?.[
      "num"
    ];
    return num === undefined ? undefined : Number(num);
  };
  const { closedQuoted, doubtful } = analyzeQuotations(
    blocks.map((block) =>
      block.type === "paragraph" || block.type === "heading"
        ? block.plainText
        : undefined,
    ),
    bracketCandidateNumber,
  );
  const candidates: { blockIndex: number; number: number }[] = [];
  let substantiveUnnumberedBeforeFirst = 0;

  for (const [blockIndex, block] of blocks.entries()) {
    if (
      !isBracketBodyParagraph(block) ||
      tableParagraphBlocks.has(blockIndex)
    ) {
      continue;
    }
    const match = LEADING_BRACKET_MARGIN_RE.exec(block.plainText);
    const num = match?.groups?.["num"];
    if (match !== null && num !== undefined) {
      if (doubtful.has(blockIndex)) {
        return { blocks: [...blocks], doubt: true, prefixes: new Map() };
      }
      if (closedQuoted.has(blockIndex)) {
        continue;
      }
      candidates.push({ blockIndex, number: Number(num) });
    } else if (
      !closedQuoted.has(blockIndex) &&
      candidates.length === 0 &&
      block.role === "argumentation" &&
      !REASONS_HEADING_RE.test(block.plainText.trim())
    ) {
      substantiveUnnumberedBeforeFirst += 1;
    }
  }

  if (candidates.length === 0) {
    return { blocks: [...blocks], doubt: false, prefixes: new Map() };
  }
  const values = candidates.map(({ number }) => number);
  if (
    !isStrictSequenceFromOne(values) ||
    substantiveUnnumberedBeforeFirst > 0
  ) {
    return { blocks: [...blocks], doubt: true, prefixes: new Map() };
  }

  const byIndex = new Map(
    candidates.map(({ blockIndex, number }) => [blockIndex, number]),
  );
  const prefixes = new Map<number, string>();
  const numbered = blocks.map((block, index): Block => {
    const num = byIndex.get(index);
    if (num === undefined || block.type !== "paragraph") {
      return block;
    }
    const inlines = stripInlineLinePrefix(
      normalizeInlineLine(block.inlines),
      LEADING_BRACKET_MARGIN_RE,
    ).line.inlines;
    prefixes.set(index, `[${String(num)}]`);
    return {
      ...block,
      number: num,
      inlines,
      plainText: plainTextOf(inlines),
    };
  });
  return { blocks: numbered, doubt: false, prefixes };
};

const finalizeMarginNumbering = ({
  blocks,
  xmlMargin,
  xmlStrippedPrefixes,
  tableParagraphBlocks,
}: {
  blocks: Block[];
  xmlMargin: ResolvedMarginNumbers;
  xmlStrippedPrefixes: ReadonlyMap<number, string>;
  tableParagraphBlocks: ReadonlySet<number>;
}): {
  blocks: Block[];
  doubt: boolean;
  strippedPrefixes: ReadonlyMap<number, string>;
} => {
  if (xmlMargin.numbers.size > 0 || xmlMargin.doubt) {
    return {
      blocks,
      doubt: xmlMargin.doubt,
      strippedPrefixes: xmlStrippedPrefixes,
    };
  }
  const bracket = applyBracketMarginNumbers(blocks, tableParagraphBlocks);
  return {
    blocks: bracket.blocks,
    doubt: bracket.doubt,
    strippedPrefixes: bracket.prefixes,
  };
};

const SPRUCH_HEADING_RE = /^spruch\b/iu;

const tableRoleInRuling = ({
  item,
  index,
  bodyStarted,
  blocks,
  units,
  courtRoles,
}: {
  item: Extract<RisItem, { type: "table" }>;
  index: number;
  bodyStarted: boolean;
  blocks: readonly Block[];
  units: readonly RisItem[];
  courtRoles: readonly (ParagraphRole | undefined)[];
}): "holding" | undefined => {
  if (item.contentType === "kopf") {
    return undefined;
  }
  if (courtTextSection(item.contentType) === "operative") {
    return "holding";
  }
  const prevBlock = blocks.at(-1);
  if (
    prevBlock?.type === "heading" &&
    SPRUCH_HEADING_RE.test(prevBlock.plainText.trim())
  ) {
    return "holding";
  }
  const afterRecital =
    prevBlock?.type === "paragraph" &&
    prevBlock.role === "intro" &&
    isAtBenchRecital(prevBlock.plainText);
  if (!bodyStarted && !afterRecital) {
    return undefined;
  }
  if (
    afterRecital ||
    (prevBlock?.type === "paragraph" && prevBlock.role === "holding")
  ) {
    for (let next = index + 1; next < units.length; next += 1) {
      const candidate = units[next];
      if (candidate?.type === "break") {
        continue;
      }
      const nextRole = courtRoles[next];
      return nextRole === "holding" ||
        nextRole === "argumentation" ||
        candidate?.type === "heading"
        ? "holding"
        : undefined;
    }
  }
  return undefined;
};

const buildTableBlock = (
  blockIndex: number,
  rawRows: readonly (readonly TableCell[])[],
  role?: "holding",
): TableBlock => {
  const rows = rawRows.map((row) =>
    row.map((cell) => {
      const inlines = readInlineLetterSpacing(cell.inlines);
      return { ...cell, inlines, plainText: plainTextOf(inlines) };
    }),
  );
  const plainText = rows
    .map((row) =>
      row
        .map((cell) => cell.plainText)
        .filter(Boolean)
        .join(" | "),
    )
    .filter(Boolean)
    .join("\n");
  return {
    id: `b${blockIndex}`,
    anchorId: `t-${blockIndex}`,
    type: "table",
    ...(role === undefined ? {} : { role }),
    rows,
    plainText,
  };
};

const appendSectionText = (
  sections: Map<string, string[]>,
  contentType: string | undefined,
  text: string,
): void => {
  if (contentType === undefined || text === "") {
    return;
  }
  const existing = sections.get(contentType);
  if (existing === undefined) {
    sections.set(contentType, [text]);
  } else {
    existing.push(text);
  }
};

export const parseRisDecisionXml = (
  input: ParseRisDecisionInput,
): Result<ParseRisDecisionOutput, ParseXmlError> => {
  const $ = load(input.xml, { xml: true });
  const content = $("nutzdaten").first().get(0);
  if (content === undefined) {
    return Result.err(
      new ParseXmlError({
        message: "RIS XML has no nutzdaten element",
        cause: undefined,
      }),
    );
  }

  const { items, embeddedFiles, unknownElements, layoutTables } =
    readRisContent(content);
  if (items.length === 0) {
    return parseFailure("no-text");
  }

  const blocks: Block[] = [];
  const xmlStrippedPrefixes = new Map<number, string>();
  const tableParagraphBlocks = new Set<number>();
  const sections = new Map<string, string[]>();
  let blockIndex = 0;
  let bodyStarted = false;
  const units = joinWrappedLines(items);
  const rendered = units.map((unit) => {
    if (unit.type === "break" || unit.type === "table") {
      return undefined;
    }
    const inlines = readInlineLetterSpacing(unit.inlines);
    return { inlines, text: plainTextOf(inlines) };
  });
  // The court's text is read whole before any role is given: where its
  // parts start and end can depend on lines further down.
  const courtRoles = readAtDecisionRoles(
    units.map((unit, index): AtPrintedLine => {
      const text = rendered[index]?.text ?? "";
      if (unit.type === "break") {
        return { type: "break" };
      }
      if (unit.type === "heading") {
        return { type: "heading", text };
      }
      if (unit.type === "table") {
        return { type: "field" };
      }
      const section = courtTextSection(unit.contentType);
      return section === undefined
        ? { type: "field" }
        : { type: "paragraph", text, section };
    }),
    [
      input.caseNumber,
      ...units.flatMap((unit, index) =>
        unit.type === "paragraph" && unit.contentType === "gz"
          ? [rendered[index]?.text ?? ""]
          : [],
      ),
    ],
  );
  const xmlMargin = resolveXmlMarginNumbers(units, rendered);
  for (const [index, item] of units.entries()) {
    if (item.type === "break") {
      continue;
    }
    if (item.type === "table") {
      blockIndex += 1;
      const role = tableRoleInRuling({
        item,
        index,
        bodyStarted,
        blocks,
        units,
        courtRoles,
      });
      const tableBlock = buildTableBlock(blockIndex, item.rows, role);
      blocks.push(tableBlock);
      if (role === "holding") {
        bodyStarted = true;
      }
      appendSectionText(sections, item.contentType, tableBlock.plainText);
      continue;
    }
    const line = rendered[index];
    if (line === undefined) {
      continue;
    }
    const { inlines: rawInlines, text: rawText } = line;
    blockIndex += 1;
    if (item.type === "heading") {
      const heading = {
        id: `b${blockIndex}`,
        anchorId: `h-${blockIndex}`,
        type: "heading",
        level: 1,
        role:
          !bodyStarted &&
          titlesHeadMatter(
            units.slice(index + 1).find((unit) => unit.type !== "break"),
          )
            ? "publisher-heading"
            : "section-heading",
        inlines: rawInlines,
        plainText: rawText,
      } satisfies HeadingBlock;
      blocks.push(heading);
      bodyStarted ||= startsDecisionBody(heading);
      continue;
    }
    const marginNumber = xmlMargin.numbers.get(index);
    const inlines =
      marginNumber === undefined
        ? rawInlines
        : stripInlineLinePrefix(
            normalizeInlineLine(rawInlines),
            LEADING_MARGIN_NUMBER_RE,
          ).line.inlines;
    const text = marginNumber === undefined ? rawText : plainTextOf(inlines);
    if (marginNumber !== undefined) {
      xmlStrippedPrefixes.set(blocks.length, String(marginNumber));
    }
    appendSectionText(sections, item.contentType, text);
    const role =
      courtTextSection(item.contentType) === undefined
        ? publisherFieldRole(item.contentType, text)
        : courtRoles[index];
    const block = {
      id: `b${blockIndex}`,
      anchorId: `p-${blockIndex}`,
      type: "paragraph",
      ...(item.listDepth === undefined ? {} : { listDepth: item.listDepth }),
      ...(marginNumber === undefined ? {} : { number: marginNumber }),
      ...(role
        ? {
            role:
              bodyStarted && isApparatusRole(role) ? "publisher-note" : role,
          }
        : {}),
      inlines,
      plainText: text,
    } satisfies ParagraphBlock;
    if (item.fromTable === true) {
      tableParagraphBlocks.add(blocks.length);
    }
    blocks.push(block);
    bodyStarted ||= startsDecisionBody(block);
  }
  if (blocks.length === 0) {
    return parseFailure("no-blocks");
  }

  const {
    blocks: finalBlocks,
    doubt: marginNumberDoubt,
    strippedPrefixes,
  } = finalizeMarginNumbering({
    blocks,
    xmlMargin,
    xmlStrippedPrefixes,
    tableParagraphBlocks,
  });
  const textFidelity = risBlocksTextFidelity(
    content,
    finalBlocks,
    strippedPrefixes,
  );

  return Result.ok({
    documentAst: {
      version: 1,
      source: {
        system: "ris.bka.gv.at",
        documentId: input.sourceDocumentId,
        webUrl: input.sourceUrl ?? "",
        printUrl: "",
      },
      metadata: {
        caseNumber: input.caseNumber,
        ecli: input.ecli ?? null,
        court: input.court,
        decisionDate: input.decisionDate ?? null,
        decisionType: input.decisionType ?? null,
        keywords: [],
        statutes: [],
      },
      blocks: finalBlocks,
    },
    fulltext: finalBlocks.map((block) => block.plainText).join("\n\n"),
    sections: Object.fromEntries(
      [...sections].map(([contentType, printed]) => [
        contentType,
        printed.join("\n\n"),
      ]),
    ),
    unknownElements,
    embeddedFiles,
    marginNumberDoubt,
    layoutTables,
    textFidelity,
  });
};
