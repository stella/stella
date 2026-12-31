import { panic, Result } from "better-result";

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

/**
 * Closed set of quotation marks guarded per text block:
 * `„ “ ” " « » ‹ › ‚ ‘ ’ '` and the typed forms `,,` and `''`.
 */
const QUOTATION_TOKEN_RE = /,,|''|[„“”"«»‹›‚‘’']/gu;
const LETTER_RE = /^\p{L}$/u;
const WORD_CHAR_RE = /^[\p{L}\p{N}]$/u;
const SXZ_RE = /^[sxz]$/iu;
const SPACE_RE = /^\s$/u;
const OPENING_BRACKET_RE = /^[([{]$/u;
const CLOSER_BEFORE_RE = /^[\p{L}\p{N}\p{P}\p{S}]$/u;

const CLOSES_OPENER = {
  "”": ["„", "“"],
  "’": ["‚", "‘"],
  "''": [",,"],
  '"': ['"'],
  "'": ["'"],
  "“": ["„"],
  "‘": ["‚"],
  "«": ["»"],
  "»": ["«"],
  "‹": ["›"],
  "›": ["‹"],
} as const satisfies Record<string, readonly QuoteOpener[]>;

type QuoteOpener =
  "„" | "“" | '"' | "«" | "»" | "‹" | "›" | "‚" | "‘" | "'" | ",,";

const prevChar = (text: string, start: number): string | undefined =>
  start === 0
    ? undefined
    : Array.from(text.slice(Math.max(0, start - 2), start)).at(-1);

const nextChar = (text: string, end: number): string | undefined => {
  const cp = text.codePointAt(end);
  return cp === undefined ? undefined : String.fromCodePoint(cp);
};

const isStraightOpenerPos = (prev: string | undefined): boolean =>
  prev === undefined || SPACE_RE.test(prev) || OPENING_BRACKET_RE.test(prev);

const isCloserPos = (
  prev: string | undefined,
  prevWasOpener: boolean,
): boolean =>
  prev !== undefined &&
  !prevWasOpener &&
  !OPENING_BRACKET_RE.test(prev) &&
  CLOSER_BEFORE_RE.test(prev);

type ApostropheCheck = {
  readonly token: string;
  readonly prev: string | undefined;
  readonly next: string | undefined;
  readonly stack: readonly QuoteOpener[];
};

const isApostrophe = ({
  token,
  prev,
  next,
  stack,
}: ApostropheCheck): boolean => {
  if (token !== "’" && token !== "'") {
    return false;
  }
  if (
    prev !== undefined &&
    next !== undefined &&
    LETTER_RE.test(prev) &&
    LETTER_RE.test(next)
  ) {
    return true;
  }
  return (
    prev !== undefined &&
    SXZ_RE.test(prev) &&
    (next === undefined || !WORD_CHAR_RE.test(next)) &&
    !stack.some((open) => open === "‚" || open === "‘" || open === "'")
  );
};

const matchesStackTop = (
  token: keyof typeof CLOSES_OPENER,
  stack: readonly QuoteOpener[],
): boolean => {
  const top = stack.at(-1);
  return top !== undefined && CLOSES_OPENER[token].some((open) => open === top);
};

/**
 * Check whether one text block contains any quotation mark outside a properly
 * nested same-block pair. Apostrophes between letters or after `s`/`x`/`z` at a
 * word end (with no open `‚`, `‘`, or `'` in the block) are the sole exception.
 */
const hasOpenQuotationMark = (text: string): boolean => {
  const stack: QuoteOpener[] = [];
  let lastOpenerEnd = -1;

  for (const match of text.matchAll(QUOTATION_TOKEN_RE)) {
    const token = match[0];
    const start = match.index;
    const end = start + token.length;
    const prev = prevChar(text, start);
    const next = nextChar(text, end);
    const prevWasOpener = start === lastOpenerEnd;

    if (isApostrophe({ token, prev, next, stack })) {
      continue;
    }

    switch (token) {
      case "„":
      case "‚":
      case ",,": {
        stack.push(token);
        lastOpenerEnd = end;
        break;
      }
      case "”":
      case "’":
      case "''": {
        if (
          !isCloserPos(prev, prevWasOpener) ||
          !matchesStackTop(token, stack)
        ) {
          return true;
        }
        stack.pop();
        break;
      }
      case '"':
      case "'": {
        if (isStraightOpenerPos(prev)) {
          stack.push(token);
          lastOpenerEnd = end;
        } else if (
          isCloserPos(prev, prevWasOpener) &&
          matchesStackTop(token, stack)
        ) {
          stack.pop();
        } else {
          return true;
        }
        break;
      }
      case "“":
      case "‘":
      case "«":
      case "»":
      case "‹":
      case "›": {
        if (isStraightOpenerPos(prev) || prevWasOpener) {
          stack.push(token);
          lastOpenerEnd = end;
        } else if (
          isCloserPos(prev, prevWasOpener) &&
          matchesStackTop(token, stack)
        ) {
          stack.pop();
        } else {
          return true;
        }
        break;
      }
      default: {
        return true;
      }
    }
  }
  return stack.length > 0;
};

/**
 * First block in reading order (heading, paragraph, list item, note, image, or
 * any table cell) carrying an open quotation mark. Pure over AST blocks and
 * never modifies printed text.
 */
export const findFirstOpenQuoteBlock = (
  blocks: readonly Block[],
): number | undefined => {
  for (const [blockIndex, block] of blocks.entries()) {
    switch (block.type) {
      case "table": {
        if (
          block.rows.some((row) =>
            row.some((cell) => hasOpenQuotationMark(cell.plainText)),
          )
        ) {
          return blockIndex;
        }
        break;
      }
      case "heading":
      case "paragraph":
      case "image": {
        if (hasOpenQuotationMark(block.plainText)) {
          return blockIndex;
        }
        break;
      }
      default: {
        block satisfies never;
        return panic("Unhandled block type");
      }
    }
  }
  return undefined;
};

const LEADING_MARGIN_NUMBER_RE = /^\d+\s+/u;
const LEADING_BRACKET_MARGIN_RE = /^\[(?<num>[1-9]\d{0,3})\]\s+/u;
const REASONS_HEADING_RE = /^(?:entscheidungsgründe|begründung|gründe)\s*:?$/iu;

type MarginCandidate = {
  readonly blockIndex: number;
  readonly number: number;
};

const isStrictSequenceFromOne = (values: readonly number[]): boolean =>
  values.length >= 2 && values.every((value, index) => value === index + 1);

const isBracketBodyParagraph = (block: Block): block is ParagraphBlock =>
  block.type === "paragraph" &&
  block.role !== "closing" &&
  block.role !== "signature" &&
  block.role !== "publisher-note" &&
  block.role !== "intro" &&
  block.role !== "case-number" &&
  !isApparatusRole(block.role);

type MarginNumberingArgs = {
  readonly blocks: readonly Block[];
  readonly xmlCandidates: readonly MarginCandidate[];
  readonly tableParagraphBlocks: ReadonlySet<number>;
};

type MarginNumberingResult = {
  readonly blocks: Block[];
  readonly doubt: boolean;
  readonly strippedPrefixes: ReadonlyMap<number, string>;
  readonly stripSections: boolean;
};

/**
 * Resolve XML `N<tab/>` or OGH `[N]` margin numbers through one shared rule:
 * from the first visible block with an open quotation mark on, no numbered
 * paragraph receives a name, while clean names strictly before it stay; any
 * printed candidate that remains in text sets `doubt: true`.
 */
const applyMarginNumbering = ({
  blocks,
  xmlCandidates,
  tableParagraphBlocks,
}: MarginNumberingArgs): MarginNumberingResult => {
  let candidates: MarginCandidate[];
  let prefixRe: RegExp;
  let formatPrefix: (num: number) => string;
  let refusePrefix = false;
  let stripSections: boolean;

  if (xmlCandidates.length > 0) {
    candidates = [...xmlCandidates];
    prefixRe = LEADING_MARGIN_NUMBER_RE;
    formatPrefix = String;
    stripSections = true;
  } else {
    candidates = [];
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
        candidates.push({ blockIndex, number: Number(num) });
      } else if (
        candidates.length === 0 &&
        block.role === "argumentation" &&
        !REASONS_HEADING_RE.test(block.plainText.trim())
      ) {
        substantiveUnnumberedBeforeFirst += 1;
      }
    }
    prefixRe = LEADING_BRACKET_MARGIN_RE;
    formatPrefix = (num) => `[${String(num)}]`;
    refusePrefix = substantiveUnnumberedBeforeFirst > 0;
    stripSections = false;
  }

  if (candidates.length === 0) {
    return {
      blocks: [...blocks],
      doubt: false,
      strippedPrefixes: new Map(),
      stripSections,
    };
  }

  const firstOpen = findFirstOpenQuoteBlock(blocks);
  const beforeOpen =
    firstOpen === undefined
      ? candidates
      : candidates.filter((candidate) => candidate.blockIndex < firstOpen);
  const kept =
    !refusePrefix &&
    isStrictSequenceFromOne(beforeOpen.map(({ number }) => number))
      ? beforeOpen
      : [];
  const doubt = kept.length < candidates.length;

  if (kept.length === 0) {
    return {
      blocks: [...blocks],
      doubt,
      strippedPrefixes: new Map(),
      stripSections,
    };
  }

  const byIndex = new Map(
    kept.map(({ blockIndex, number }) => [blockIndex, number]),
  );
  const strippedPrefixes = new Map<number, string>();
  const numbered = blocks.map((block, index): Block => {
    const num = byIndex.get(index);
    if (num === undefined || block.type !== "paragraph") {
      return block;
    }
    const inlines = stripInlineLinePrefix(
      normalizeInlineLine(block.inlines),
      prefixRe,
    ).line.inlines;
    strippedPrefixes.set(index, formatPrefix(num));
    return {
      ...block,
      number: num,
      inlines,
      plainText: plainTextOf(inlines),
    };
  });
  return { blocks: numbered, doubt, strippedPrefixes, stripSections };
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
  const blockContentTypes: (string | undefined)[] = [];
  const xmlCandidates: MarginCandidate[] = [];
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
      blockContentTypes.push(item.contentType);
      if (role === "holding") {
        bodyStarted = true;
      }
      continue;
    }
    const line = rendered[index];
    if (line === undefined) {
      continue;
    }
    const { inlines, text } = line;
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
        inlines,
        plainText: text,
      } satisfies HeadingBlock;
      blocks.push(heading);
      blockContentTypes.push(undefined);
      bodyStarted ||= startsDecisionBody(heading);
      continue;
    }
    const role =
      courtTextSection(item.contentType) === undefined
        ? publisherFieldRole(item.contentType, text)
        : courtRoles[index];
    const block = {
      id: `b${blockIndex}`,
      anchorId: `p-${blockIndex}`,
      type: "paragraph",
      ...(item.listDepth === undefined ? {} : { listDepth: item.listDepth }),
      ...(role
        ? {
            role:
              bodyStarted && isApparatusRole(role) ? "publisher-note" : role,
          }
        : {}),
      inlines,
      plainText: text,
    } satisfies ParagraphBlock;
    if (
      courtTextSection(item.contentType) !== undefined &&
      item.marginNumber !== undefined
    ) {
      xmlCandidates.push({
        blockIndex: blocks.length,
        number: item.marginNumber,
      });
    }
    if (item.fromTable === true) {
      tableParagraphBlocks.add(blocks.length);
    }
    blocks.push(block);
    blockContentTypes.push(item.contentType);
    bodyStarted ||= startsDecisionBody(block);
  }
  if (blocks.length === 0) {
    return parseFailure("no-blocks");
  }

  const {
    blocks: finalBlocks,
    doubt: marginNumberDoubt,
    strippedPrefixes,
    stripSections,
  } = applyMarginNumbering({
    blocks,
    xmlCandidates,
    tableParagraphBlocks,
  });
  const sectionBlocks = stripSections ? finalBlocks : blocks;
  for (const [index, block] of sectionBlocks.entries()) {
    appendSectionText(sections, blockContentTypes[index], block.plainText);
  }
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
