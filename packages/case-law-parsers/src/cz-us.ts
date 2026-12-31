import { panic } from "better-result";

import { courtParagraphNumbers } from "@stll/case-law-parsers/court-paragraph-numbers";
import {
  type BodyDocumentLine,
  createParagraphLineReader,
  type DocumentLine,
} from "@stll/case-law-parsers/document-footnotes";
import { readRtfString } from "@stll/case-law-parsers/rtf-reader";
import { RTF_SOURCE_OPTIONS } from "@stll/case-law-parsers/rtf-source-registry";
import { runContentVisibleText } from "@stll/case-law-parsers/run-content-text";
// parser-output-unchanged: uses literal cz-us key directly to decouple from apps/api.
import { segmentDecisionBlocks } from "@stll/case-law-parsers/segment-decision";
import {
  stripFurniturePrefix,
  visibleHtmlText,
} from "@stll/case-law-parsers/shared-inlines";
// parser-output-unchanged: index the same ordered lines without creating iterator pairs.
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: inline lists are appended through pushEach instead of spread into push; same inlines, same order.
// parser-output-unchanged: imports moved to @stll/case-law-parsers; runtime behavior unchanged.
// parser-output-unchanged: decision section and metadata types moved to @stll/legal-ast without behavior changes.
// parser-output-unchanged: parser primitives moved to @stll/legal-ast without behavior changes.
import { pushEach } from "@stll/collections";
import type {
  BlockContent as FolioBlockContent,
  Paragraph as FolioParagraph,
  ParagraphContent as FolioParagraphContent,
} from "@stll/docx-core/model";
// parser-output-unchanged: HTML loads through @stll/html, which reproduces cheerio.load output; parsed content is unchanged.
// parser-output-unchanged: The retention check moved to the pipeline; dropping the parser's own validation call leaves its blocks and fulltext unchanged.
import { load } from "@stll/html";
import type * as cheerio from "@stll/html";
import type { AnyNode } from "@stll/html/nodes";
/**
 * Czech Constitutional Court (Ustavni soud) HTML parser.
 *
 * Converts HTML from nalus.usoud.cz/Search/GetText.aspx
 * into a canonical DocumentAst.
 *
 * Primary source: the `docContentHidden` hidden field contains
 * RTF-encoded text with proper paragraph structure (`\par`
 * breaks, `\b`/`\b0` bold markers). This is far more reliable
 * than the visible `DocContent` HTML, which cramps everything
 * into a single run.
 *
 * Fallback: for pre-2007 decisions that lack the hidden field,
 * the old `extractLinesFromDocContent` approach is used.
 *
 * Decisions of the 1990s carry the court's typescript: one RTF
 * paragraph per printed line. Their lines are joined back into
 * paragraphs (`hard-wrapped-lines.ts`), and letter-spaced emphasis
 * ("N á v r h   s e   z a m í t á") is read as words.
 *
 * Additional hidden fields extracted for metadata:
 *   - `registrySignHidden` — e.g., "I.ÚS 100/25 #1"
 *   - `paralellQuotationHidden` — parallel citation
 *   - `popularNameHidden` — popular name
 *   - `docIdHidden` — numeric internal ID
 *   - `lblDecisionForm` — NÁLEZ/USNESENÍ
 *
 * Cross-reference `<a>` links in the DocContent HTML are
 * extracted for citation graph purposes.
 *
 * Structure:
 *   Ceska republika
 *   NALEZ / USNESENI
 *   Ustavniho soudu
 *   Jmenem republiky
 *
 *   Ustavni soud rozhodl v senatu slozenem z...
 *   ve veci ustavni stiznosti...
 *
 *   takto:
 *   I. ...  II. ...  (ruling items)
 *
 *   Oduvodneni:
 *   I. Section heading
 *   1. ...  2. ...  (numbered paragraphs)
 *
 *   V Brne dne ...
 *   Judge name + title
 */
import { caseLawSectionHeading } from "@stll/legal-ast/case-law-heading";
import { opensWithCourtParagraphMarker } from "@stll/legal-ast/court-paragraph-numbers";
import {
  CZ_CLOSING_RE as CLOSING_RE,
  CZ_JUDGE_NAME_RE as JUDGE_NAME_RE,
  CZ_JUDGE_TITLE_RE as SIGNATURE_RE,
  CZ_TAKTO,
  CZ_TAKTO_TAIL_RE,
  czechBenchRecitalStart,
  isCzechBareSignatoryName,
  isCzechOpeningFormula,
  isCzechTaktoLine,
} from "@stll/legal-ast/czech-document-roles";
// parser-output-unchanged: cached DocContent and direct paragraph validation preserve extracted content; the output retains its decision-specific AST type.
import {
  type Block,
  type DecisionDocumentAst,
  hasInlineChildren,
  type Inline,
  type ParagraphRole,
  plainTextOf,
} from "@stll/legal-ast/document-ast";
import type { DecisionSection } from "@stll/legal-ast/document-types";
import {
  type ContinuingJoin,
  LINE_JOINS,
  printedLine,
  readHardWrap,
} from "@stll/legal-ast/hard-wrapped-lines";
// parser-output-unchanged: mapInlineText moved unchanged to the shared inline-line module.
import {
  mapInlineText,
  normalizeInlineLine,
  stripInlineLinePrefix,
} from "@stll/legal-ast/inline-line";
import {
  readInlineLetterSpacing,
  withAttestedLetterSpacing,
} from "@stll/legal-ast/letter-spacing";
import {
  DOT_PARAGRAPH_MARKER_RE,
  ITEM_OPENING_RE,
} from "@stll/legal-ast/printed-paragraph-labels";
import {
  type OpinionHeadingKind,
  separateOpinionAuthorLine,
  type SeparateOpinionHeading,
  separateOpinionHeading,
  separateOpinionHeadingNamesAuthor,
} from "@stll/legal-ast/separate-opinion-heading";
import type { LetterSpacingOptions } from "@stll/text-normalize";

// parser-output-unchanged: [cz-us] Both spacing passes keep the reading of this version, so every recorded decision parses as before.
/**
 * The court's stored decisions carry the published reading, and this version
 * of the parser keeps it: both of its spacing passes ask for it by name.
 */
const CZ_US_SPACING = {
  reading: "published",
} as const satisfies LetterSpacingOptions;

// ── Public API ─────────────────────────────────────────────

export type ParseUsDecisionInput = {
  html: string;
  caseNumber: string;
  ecli: string | undefined;
  court: string;
  decisionDate: string | undefined;
  decisionType: string | undefined;
};

type CrossReference = {
  caseNumber: string;
  href: string;
};

type ParseUsDecisionOutput = {
  documentAst: DecisionDocumentAst;
  fulltext: string;
  sections: DecisionSection[];
  /** Cross-references to other decisions found in the HTML. */
  crossReferences: CrossReference[];
};

export const parseUsDecisionHtml = (
  input: ParseUsDecisionInput,
): ParseUsDecisionOutput => {
  const $ = load(input.html);
  const docContent = $(".DocContent");

  // Extract metadata from hidden fields
  const hiddenMeta = extractHiddenMetadata($);

  // Extract cross-reference links from the visible HTML
  const crossReferences = extractCrossReferences($, docContent);

  const lines = extractLines($, docContent);
  const blocks = courtParagraphNumbers(
    withAttestedLetterSpacing(classifyUsDocumentLines(lines), CZ_US_SPACING),
    {
      parser: "cz-us",
      caseNumber: input.caseNumber,
    },
  );

  // Synthesize decision title heading if none was parsed.
  // The RTF docContentHidden doesn't include decorative
  // headers; the decision form lives in lblDecisionForm.
  const hasTitle = blocks.some(
    (b) => b.type === "heading" && b.role === "decision-title",
  );
  if (!hasTitle && hiddenMeta.decisionForm) {
    blocks.unshift({
      id: `b0`,
      anchorId: "h-title",
      type: "heading",
      level: 1,
      role: "decision-title",
      inlines: [{ type: "text", text: hiddenMeta.decisionForm }],
      plainText: hiddenMeta.decisionForm,
    });
  }

  const fulltext = blocks
    .flatMap((b) => (b.plainText ? [b.plainText] : []))
    .join("\n\n");

  const ast: DecisionDocumentAst = {
    version: 1,
    source: {
      system: "nalus.usoud.cz",
      documentId: hiddenMeta.docId ?? input.caseNumber,
      webUrl: "",
      printUrl: "",
    },
    metadata: {
      caseNumber: input.caseNumber,
      ecli: input.ecli ?? null,
      court: input.court,
      decisionDate: input.decisionDate ?? null,
      decisionType: hiddenMeta.decisionForm ?? input.decisionType ?? null,
      keywords: [],
      statutes: [],
    },
    blocks,
  };

  return {
    documentAst: ast,
    fulltext,
    sections: segmentDecisionBlocks(blocks),
    crossReferences,
  };
};

// ── Hidden-field metadata ─────────────────────────────────

type HiddenMetadata = {
  registrySign: string | null;
  parallelQuotation: string | null;
  popularName: string | null;
  docId: string | null;
  decisionForm: string | null;
};

const extractHiddenMetadata = ($: cheerio.CheerioAPI): HiddenMetadata => ({
  registrySign: $("input#registrySignHidden").attr("value") ?? null,
  parallelQuotation: $("input#paralellQuotationHidden").attr("value") ?? null,
  popularName: $("input#popularNameHidden").attr("value") ?? null,
  docId: $("input#docIdHidden").attr("value") ?? null,
  decisionForm: visibleHtmlText($("span#lblDecisionForm")).trim() || null,
});

// ── Cross-reference extraction ────────────────────────────

const CROSS_REF_HREF_RE = /GetRegSignDecisions\.aspx\?sz=/iu;

/**
 * Extract cross-reference links to other ÚS decisions from
 * the visible DocContent HTML.
 */
const extractCrossReferences = (
  $: cheerio.CheerioAPI,
  docContent: cheerio.Cheerio<AnyNode>,
): CrossReference[] => {
  const refs: CrossReference[] = [];
  const seen = new Set<string>();

  docContent.find("a[href]").each((_, el) => {
    const href = $(el).attr("href") ?? "";
    if (!CROSS_REF_HREF_RE.test(href)) {
      return;
    }

    const text = visibleHtmlText($(el)).trim();
    if (!text || seen.has(text)) {
      return;
    }

    seen.add(text);
    refs.push({ caseNumber: text, href });
  });

  return refs;
};

/** Create a simple text inline helper. */
const textInline = (text: string): Inline[] => [{ type: "text", text }];

type TypescriptLineLayout = { run: number; indent: number };
type ParsedLineData = ReturnType<typeof normalizeInlineLine> & {
  typescript?: TypescriptLineLayout;
};
type ParsedLine = DocumentLine<ParsedLineData>;

// ── RTF reading ───────────────────────────────────────────

const rtfInlinesOf = (paragraph: FolioParagraph): Inline[] => {
  const inlines: Inline[] = [];

  const visit = (items: readonly FolioParagraphContent[]): void => {
    for (const item of items) {
      switch (item.type) {
        case "run": {
          const text = item.content.map(runContentVisibleText).join("");
          if (text.length === 0) {
            break;
          }
          const inline: Inline = { type: "text", text };
          inlines.push(
            item.formatting?.bold === true
              ? { type: "bold", children: [inline] }
              : inline,
          );
          break;
        }
        case "hyperlink":
        case "simpleField":
        case "inlineSdt":
        case "inlineWrapper":
        case "insertion":
        case "moveTo":
          visit(item.type === "hyperlink" ? item.children : item.content);
          break;
        case "complexField":
          for (const run of item.fieldResult) {
            visit([run]);
          }
          break;
        case "mathEquation":
          if (item.plainText) {
            inlines.push({ type: "text", text: item.plainText });
          }
          break;
        case "preservedInline":
          if (item.text) {
            inlines.push({ type: "text", text: item.text });
          }
          break;
        case "deletion":
        case "moveFrom":
        case "bookmarkStart":
        case "bookmarkEnd":
        case "moveFromRangeStart":
        case "moveFromRangeEnd":
        case "moveToRangeStart":
        case "moveToRangeEnd":
        case "commentRangeStart":
        case "commentRangeEnd":
        case "commentReference":
          break;
        default:
          item satisfies never;
          panic("Unhandled RTF paragraph content");
      }
    }
  };

  visit(paragraph.content);
  return coalesceRuns(inlines);
};

/**
 * Adjacent runs of the same formatting as one inline. RTF starts a run at
 * every escaped character (`N \'e1 v r h`), and a word read run by run
 * cannot be recognised as letter-spaced or as a heading.
 */
const coalesceRuns = (inlines: readonly Inline[]): Inline[] => {
  const result: Inline[] = [];
  for (const node of inlines) {
    const previous = result.at(-1);
    if (previous?.type === "text" && node.type === "text") {
      result[result.length - 1] = {
        ...previous,
        text: previous.text + node.text,
      };
      continue;
    }
    if (previous?.type === "bold" && node.type === "bold") {
      result[result.length - 1] = {
        ...previous,
        children: coalesceRuns([...previous.children, ...node.children]),
      };
      continue;
    }
    result.push(node);
  }
  return result;
};

/** Primary extraction: read the `docContentHidden` RTF field. */
const extractLinesFromRtf = (rtfContent: string): ParsedLine[] => {
  const document = readRtfString(rtfContent, RTF_SOURCE_OPTIONS["cz-us"]);
  return usDocumentLinesOf(document);
};

/** A line as the RTF printed it, and which run of adjacent paragraphs it is in. */
type PrintedUsLine = {
  readonly line: DocumentLine<Inline[]>;
  /**
   * Paragraphs side by side in one container. A table cell is a run of its
   * own, and so is the text after a table: a printed line never continues
   * across either.
   */
  readonly run: number;
};

type UsDocumentLinesOptions = {
  /**
   * Trims a line's inlines. Each printed line is trimmed once and each
   * paragraph once more; a test counts the work through it.
   */
  normalize?: typeof normalizeInlineLine;
};

/** Shared-model entry point, including nested tables and content controls. */
export const usDocumentLinesOf = (
  document: ReturnType<typeof readRtfString>,
  { normalize = normalizeInlineLine }: UsDocumentLinesOptions = {},
): ParsedLine[] => {
  const printed: PrintedUsLine[] = [];
  let run = 0;
  const readLines = createParagraphLineReader(document, rtfInlinesOf);
  const visit = (blocks: readonly FolioBlockContent[]): void => {
    for (const block of blocks) {
      switch (block.type) {
        case "paragraph":
          for (const line of readLines(block)) {
            printed.push({ line, run });
          }
          break;
        case "table":
          for (const row of block.rows) {
            for (const cell of row.cells) {
              run += 1;
              visit(cell.content);
            }
          }
          run += 1;
          break;
        case "blockSdt":
        case "blockCustomXml":
          visit(block.content);
          break;
        // parser-output-unchanged: comment range markers carry no text and
        // were not block content before folio 0.68.
        case "preservedBlock":
        case "bookmarkStart":
        case "bookmarkEnd":
        case "commentRangeStart":
        case "commentRangeEnd":
        case "moveFromRangeStart":
        case "moveFromRangeEnd":
        case "moveToRangeStart":
        case "moveToRangeEnd":
          break;
        default:
          block satisfies never;
          panic("Unhandled CZ document block");
      }
    }
  };
  visit(document.package.document.content);
  return reflowUsLines(printed, normalize);
};

/**
 * Drop the last character of the inlines, wherever it is nested. Touches
 * only the trailing node, so it costs the same however long the paragraph.
 */
const dropLastCharacter = (inlines: Inline[]): void => {
  for (let index = inlines.length - 1; index >= 0; index -= 1) {
    const node = inlines[index];
    if (node === undefined || plainTextOf([node]).length === 0) {
      continue;
    }
    if (node.type === "text") {
      inlines[index] = { ...node, text: node.text.slice(0, -1) };
      return;
    }
    if (hasInlineChildren(node)) {
      const children = [...node.children];
      dropLastCharacter(children);
      inlines[index] = { ...node, children };
      return;
    }
    // A line break: one character on the text axis, and the last one.
    inlines.splice(index, 1);
    return;
  }
};

/**
 * Append the next printed line, already trimmed, to a paragraph whose lines
 * were trimmed as they came, as the margin joined them.
 */
const appendPrintedLine = (
  paragraph: Inline[],
  line: readonly Inline[],
  join: ContinuingJoin,
): void => {
  switch (join) {
    case LINE_JOINS.SPACE:
      paragraph.push({ type: "text", text: " " });
      pushEach(paragraph, line);
      return;
    case LINE_JOINS.WORD:
      dropLastCharacter(paragraph);
      pushEach(paragraph, line);
      return;
    case LINE_JOINS.COMPOUND:
      pushEach(paragraph, line);
      return;
    default:
      join satisfies never;
      panic("Unhandled printed line join");
  }
};

/**
 * The printed lines as the court's paragraphs: letter-spaced words read as
 * words, and a typescript's margin-wrapped lines joined back together. See
 * `hard-wrapped-lines.ts` for when a document counts as one.
 *
 * Each line is trimmed once as it joins and each paragraph once when it
 * closes, so the work grows with the text, not with a paragraph's length
 * times its lines.
 */
const reflowUsLines = (
  printed: readonly PrintedUsLine[],
  normalize: typeof normalizeInlineLine,
): ParsedLine[] => {
  const geometry = printed.map(({ line }) =>
    line.kind === "body" ? printedLine(plainTextOf(line.value)) : null,
  );
  const reading = readHardWrap(geometry);
  // Not a typescript: every line is its own paragraph, and an absent join
  // below reads as a break.
  const joins =
    reading === null
      ? []
      : reading.joins.map((join, index) =>
          printed[index]?.run === printed[index + 1]?.run
            ? join
            : LINE_JOINS.BREAK,
        );
  const finish = (inlines: readonly Inline[]): ParsedLineData =>
    normalize(
      reading === null ? inlines : mapInlineText(inlines, reading.clean),
    );
  const spelled = (inlines: readonly Inline[]): Inline[] =>
    readInlineLetterSpacing(inlines, CZ_US_SPACING);

  const lines: ParsedLine[] = [];
  let paragraph: Inline[] | null = null;
  let typescript: TypescriptLineLayout | undefined;
  for (let index = 0; index < printed.length; index += 1) {
    const current = printed[index];
    if (current === undefined) {
      continue;
    }
    const { line, run } = current;
    if (line.kind === "note") {
      lines.push({
        kind: "note",
        note: { ...line.note, value: finish(spelled(line.note.value)) },
      });
      continue;
    }
    const continues = (joins[index] ?? LINE_JOINS.BREAK) !== LINE_JOINS.BREAK;
    const join = joins[index - 1] ?? LINE_JOINS.BREAK;
    if (paragraph === null || join === LINE_JOINS.BREAK) {
      const indent = geometry[index]?.indent;
      typescript =
        reading === null || indent === undefined ? undefined : { run, indent };
      // A paragraph of one line is trimmed when it closes.
      paragraph = continues
        ? [...normalize(spelled(line.value)).inlines]
        : spelled(line.value);
    } else {
      appendPrintedLine(
        paragraph,
        normalize(spelled(line.value)).inlines,
        join,
      );
    }
    if (!continues) {
      const value = finish(paragraph);
      lines.push({
        kind: "body",
        value: typescript === undefined ? value : { ...value, typescript },
      });
      paragraph = null;
    }
  }
  return lines;
};

/**
 * Fallback extraction from the visible DocContent HTML.
 *
 * Used for pre-2007 decisions that may not have the
 * `docContentHidden` field. Splits the crammed text at
 * paragraph boundaries using heuristics.
 */
const extractLinesFromDocContent = (
  $: cheerio.CheerioAPI,
  docContent: cheerio.Cheerio<AnyNode>,
): ParsedLine[] => {
  const container = docContent.length > 0 ? docContent : $("body");

  const fullText = visibleHtmlText(container).trim();
  if (!fullText) {
    return [];
  }

  const parts = splitAtParagraphBoundaries(fullText);
  const lines: ParsedLine[] = [];

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) {
      continue;
    }
    lines.push({
      kind: "body",
      value: normalizeInlineLine(textInline(trimmed)),
    });
  }

  return lines;
};

/**
 * Split a long text block at embedded paragraph boundaries.
 *
 * ÚS decisions often have all paragraphs crammed into one
 * continuous string like "...stěžovatele.5.  Ústavní soud..."
 * This splits at:
 *   - Numbered paragraphs: ".N. " or ".N.  " (after sentence end)
 *   - Section markers: "Odůvodnění:", "Poučení:"
 *   - Closing: "V Brně dne"
 */
const splitAtParagraphBoundaries = (text: string): string[] => {
  let parts = [text];
  for (const boundary of PARAGRAPH_BOUNDARY_PATTERNS) {
    parts = parts.flatMap((part) => part.split(boundary));
  }
  return parts;
};

const PARAGRAPH_BOUNDARY_PATTERNS = [
  /(?<=\.)(?=\d{1,3}\.\s)/u,
  /(?=Odůvodnění\s*:)/u,
  /(?=Poučení\s*:)/u,
  /(?=V\s+\p{Lu}\p{Ll}+\s+(?:dne\s+)?\d)/u,
] as const;

/**
 * Extract lines from the HTML page.
 *
 * Prefers the `docContentHidden` RTF field; falls back to
 * parsing the visible DocContent HTML.
 */
const extractLines = (
  $: cheerio.CheerioAPI,
  docContent: cheerio.Cheerio<AnyNode>,
): ParsedLine[] => {
  const rtfContent = $("input#docContentHidden").attr("value") ?? "";

  if (rtfContent.trim()) {
    return extractLinesFromRtf(rtfContent);
  }

  // Fallback: parse the visible DocContent HTML
  return extractLinesFromDocContent($, docContent);
};

// ── Patterns ───────────────────────────────────────────────

/**
 * Image placeholders for the court emblem, which the export glues to the
 * start of whatever line follows them rather than setting on their own.
 */
const EMBLEM_PREFIX_RE = /^(?:\[OBRÁZEK\]\s*)*/u;

/** Decorative lines carrying no content once the emblem is peeled. */
const DECORATIVE_LINE_RE = /^(?:Česká republika|ČESKÁ REPUBLIKA)$/u;

/** Decision title (level 1). */
const TITLE_RE =
  /^(?:N\s*[ÁA]\s*L\s*[ÉE]\s*Z|U\s*S\s*N\s*E\s*S\s*E\s*N\s*[ÍI]|Ústavního soudu)$/iu;

/** Normalize spaced text like "t a k t o" -> "takto". */
const collapseSpaces = (text: string): string =>
  text.replace(/(?<keep>\S)\s+(?=\S)/gu, "$<keep>");

/**
 * The plenary's bench sentence (`pléna Ústavního soudu složeného z …`). The
 * plenary prints no "takto:" after it: the ruling follows, under a `Výrok`
 * label or directly.
 */
const PLENARY_BENCH_RE = /^pléna Ústavního soudu(?=\s)/u;

/** The label a plenary nález prints above its ruling. */
const RULING_LABEL_RE = /^V\s*ý\s*r\s*o\s*k\s*:?$/iu;

/**
 * The caption an SbNU-format nález prints in place of "takto:": the ruling
 * follows it directly.
 */
const NALEZ_CAPTION_RE = /^Nález Ústavního soudu(?=\s).*\sve věci(?=\s)/u;

/** The instruction block that follows the signatures; the ruling is over. */
const INSTRUCTION_RE = /^P\s*o\s*u\s*č\s*e\s*n\s*í(?=\s*:|\s|$)/iu;

/** "Odůvodnění:" separator (with spaced variants). */
const ODUVODNENI_RE =
  /^(?:O\s*d\s*[uů]\s*v\s*o\s*d\s*n\s*[eě]\s*n\s*[ií]|Odůvodnění)\s*(?::\s*)?$/iu;

/**
 * Section heading in Odůvodnění: standalone Roman numeral,
 * or Roman numeral followed by a short title on the same or
 * next line.
 */
const SECTION_ROMAN_RE = /^(?=[IVX])(?<roman>X{0,3}(?:IX|IV|V?I{0,3}))\.?\s*$/u;

/** The court's first reasoning paragraph, which no ruling item opens with. */
const FIRST_REASONING_PARAGRAPH_RE = /^(?:\[1\]|1\.)\s/u;

/**
 * A line a section title never is: one opening with a list item, or ending
 * where a sentence or a printed line goes on. A title may end with a full
 * stop ("… zákona č. 128/1946 Sb."); a long line that does is a sentence.
 */
const UNFINISHED_TITLE_RE = /[,;:-]$/u;
const TITLE_SENTENCE_MAX_WORDS = 10;

const readsAsSentence = (text: string): boolean =>
  UNFINISHED_TITLE_RE.test(text) ||
  (text.endsWith(".") && text.split(/\s+/u).length > TITLE_SENTENCE_MAX_WORDS);

const DISSENT_HEADING_MAX_CHARS = 120;
/**
 * A closing names the place and the date and nothing else. A paragraph that
 * opens with a date ("Dne 26. 8. 1993 zaslaly stěžovatelky …") is reasoning.
 */
const CLOSING_MAX_CHARS = 80;
/**
 * A bare name under the closing, or under the signature lines that follow
 * it, signs the decision or a separate opinion: the Court's judges often sign
 * with no academic title and no "v. r.".
 */
const signsUnderClosing = (plainText: string, previous: Block | undefined) =>
  isCzechBareSignatoryName(plainText) &&
  previous?.type === "paragraph" &&
  (previous.role === "closing" || previous.role === "signature");
/** Longest heading an author continuation can make. */
const DISSENT_TITLE_MAX_CHARS = 500;

// ── Block classification ───────────────────────────────────

const makeAnchorId = (prefix: string, index: number): string =>
  `${prefix}-${index}`;

/**
 * Strip a character-counted prefix from inlines.
 */
/**
 * Classify extracted lines into semantic blocks.
 *
 * Tracks parser state across three zones:
 *   1. Preamble (before "takto:")
 *   2. Výrok / ruling zone (between "takto:" and "Odůvodnění:")
 *   3. Odůvodnění zone (after "Odůvodnění:")
 */
type UsClassificationState = {
  blockCounter: number;
  blockIndex: number;
  inRuling: boolean;
  inOduvodneni: boolean;
  /** The separate opinion the lines belong to, if any. */
  separateOpinion: OpinionHeadingKind | null;
  /** Whether the ruling zone has produced a holding yet. */
  sawHolding: boolean;
  consumedLines: Set<ParsedLine>;
};

const makeUsBlockId = (state: UsClassificationState): string => {
  state.blockCounter += 1;
  return `b${state.blockCounter}`;
};

type ClassifyUsBodyLineOptions = {
  body: BodyDocumentLine<ParsedLineData>;
  i: number;
  lines: readonly ParsedLine[];
  blocks: Block[];
  state: UsClassificationState;
};

const classifyUsBodyLine = ({
  body,
  i,
  lines,
  blocks,
  state,
}: ClassifyUsBodyLineOptions): void => {
  const line = body.value;
  // Skip empty sentinel lines (paragraph breaks)
  if (!line.plainText) {
    return;
  }

  // Peel the emblem rather than dropping the line it is glued to, then skip
  // what turns out to have been decoration and nothing else.
  const normalized = normalizeInlineLine(
    stripFurniturePrefix(line.inlines, EMBLEM_PREFIX_RE),
  );
  const { inlines, plainText } = normalized;
  if (!plainText || DECORATIVE_LINE_RE.test(plainText)) {
    return;
  }

  // Decision title: NALEZ, USNESENI, etc.
  const collapsed = collapseSpaces(plainText);
  if (TITLE_RE.test(plainText) || TITLE_RE.test(collapsed)) {
    state.blockIndex += 1;
    blocks.push({
      id: makeUsBlockId(state),
      anchorId: makeAnchorId("h", state.blockIndex),
      type: "heading",
      level: 1,
      role: "decision-title",
      inlines,
      plainText,
    });
    return;
  }

  // The formula is the court's wording under its title, not a second title.
  if (isCzechOpeningFormula(plainText)) {
    state.blockIndex += 1;
    blocks.push({
      id: makeUsBlockId(state),
      anchorId: makeAnchorId("p", state.blockIndex),
      type: "paragraph",
      role: "opening-formula",
      inlines,
      plainText,
    });
    return;
  }

  // "takto:" separator
  if (isCzechTaktoLine(plainText) || isCzechTaktoLine(collapsed)) {
    state.inRuling = true;
    markBenchRecital(blocks);
    state.blockIndex += 1;
    blocks.push({
      id: makeUsBlockId(state),
      anchorId: makeAnchorId("p", state.blockIndex),
      type: "paragraph",
      role: "intro",
      inlines: textInline(CZ_TAKTO),
      plainText: CZ_TAKTO,
    });
    return;
  }

  // The plenary's own label above its ruling
  if (
    RULING_LABEL_RE.test(plainText) &&
    !state.inOduvodneni &&
    state.separateOpinion === null
  ) {
    state.inRuling = true;
    state.blockIndex += 1;
    blocks.push({
      id: makeUsBlockId(state),
      anchorId: makeAnchorId("h", state.blockIndex),
      type: "heading",
      level: 2,
      role: "section-heading",
      inlines,
      plainText,
    });
    return;
  }

  // "Odůvodnění:" separator
  if (ODUVODNENI_RE.test(plainText) || ODUVODNENI_RE.test(collapsed)) {
    state.inRuling = false;
    state.inOduvodneni = true;
    state.blockIndex += 1;
    blocks.push({
      id: makeUsBlockId(state),
      anchorId: makeAnchorId("h", state.blockIndex),
      type: "heading",
      level: 2,
      role: "section-heading",
      inlines: textInline("Odůvodnění:"),
      plainText: "Odůvodnění:",
    });
    return;
  }

  // A separate opinion runs to the end of the document, so the heading
  // opens a zone rather than a section.
  const opinion = opinionHeading(normalized);
  if (opinion !== undefined) {
    state.separateOpinion = opinion.kind;
    state.blockIndex += 1;
    blocks.push({
      id: makeUsBlockId(state),
      anchorId: makeAnchorId("h", state.blockIndex),
      type: "heading",
      level: 2,
      role: "section-heading",
      ...(separateOpinionHeadingNamesAuthor(opinion.tail)
        ? withWrappedOpinionTitle({
            heading: normalized,
            typescript: line.typescript,
            i,
            lines,
            state,
          })
        : withAuthorContinuation({ heading: normalized, i, lines, state })),
    });
    return;
  }

  // A line the court numbered ("3. Věc projednal senát …") is body text,
  // never a closing or a signature, however it reads: classifying it away
  // would leave a gap in the court's numbering.
  const courtNumbered = opensWithCourtParagraphMarker(plainText);

  // Closing: "V Brně dne ..."
  if (
    !courtNumbered &&
    plainText.length <= CLOSING_MAX_CHARS &&
    CLOSING_RE.test(plainText)
  ) {
    state.inRuling = false;
    state.blockIndex += 1;
    blocks.push({
      id: makeUsBlockId(state),
      anchorId: makeAnchorId("p", state.blockIndex),
      type: "paragraph",
      role: "closing",
      inlines,
      plainText,
    });
    return;
  }

  // Signature: judge title line
  if (!courtNumbered && SIGNATURE_RE.test(plainText) && plainText.length < 80) {
    state.inRuling = false;
    state.blockIndex += 1;
    blocks.push({
      id: makeUsBlockId(state),
      anchorId: makeAnchorId("p", state.blockIndex),
      type: "paragraph",
      role: "signature",
      inlines,
      plainText,
    });
    return;
  }

  if (!courtNumbered && signsUnderClosing(plainText, blocks.at(-1))) {
    state.inRuling = false;
    state.blockIndex += 1;
    blocks.push({
      id: makeUsBlockId(state),
      anchorId: makeAnchorId("p", state.blockIndex),
      type: "paragraph",
      role: "signature",
      inlines,
      plainText,
    });
    return;
  }

  // Judge name line (short, academic title prefix;
  // only at the tail of the document)
  if (
    JUDGE_NAME_RE.test(plainText) &&
    plainText.length < 80 &&
    !state.inRuling
  ) {
    // Look ahead: if the next non-empty line is a
    // signature or another judge name, treat as signature.
    const nextNonEmpty = findNextNonEmpty(lines, i + 1);
    if (
      !nextNonEmpty ||
      SIGNATURE_RE.test(nextNonEmpty.value.plainText) ||
      JUDGE_NAME_RE.test(nextNonEmpty.value.plainText) ||
      CLOSING_RE.test(nextNonEmpty.value.plainText)
    ) {
      state.blockIndex += 1;
      blocks.push({
        id: makeUsBlockId(state),
        anchorId: makeAnchorId("p", state.blockIndex),
        type: "paragraph",
        role: "signature",
        inlines,
        plainText,
      });
      return;
    }
  }

  if (INSTRUCTION_RE.test(plainText)) {
    state.inRuling = false;
  }

  if (closesRuling(state, plainText)) {
    state.inRuling = false;
    state.inOduvodneni = true;
  }

  // Ruling items (in the ruling zone): detected by Roman
  // numeral prefix, emitted as holding paragraphs with
  // the full original text preserved.
  if (state.inRuling && !state.inOduvodneni) {
    state.sawHolding = true;
    state.blockIndex += 1;
    blocks.push({
      id: makeUsBlockId(state),
      anchorId: makeAnchorId("p", state.blockIndex),
      type: "paragraph",
      role: "holding",
      inlines,
      plainText,
    });
    return;
  }

  // Section headings in Odůvodnění: standalone Roman
  // numeral possibly followed by a title on the next line
  if (state.inOduvodneni) {
    const titledRoman = caseLawSectionHeading(plainText);
    if (titledRoman !== null && readsAsSectionTitle(plainText)) {
      state.blockIndex += 1;
      blocks.push({
        id: makeUsBlockId(state),
        anchorId: makeAnchorId("h", state.blockIndex),
        type: "heading",
        level: titledRoman.level,
        inlines,
        plainText,
      });
      return;
    }

    const romanMatch = SECTION_ROMAN_RE.exec(plainText);
    if (romanMatch) {
      // Check if next non-empty line is a short title
      const nextNonEmpty = findNextNonEmpty(lines, i + 1);
      if (
        nextNonEmpty &&
        nextNonEmpty.value.plainText.length < 120 &&
        !ITEM_OPENING_RE.test(nextNonEmpty.value.plainText) &&
        !readsAsSentence(nextNonEmpty.value.plainText) &&
        !SECTION_ROMAN_RE.test(nextNonEmpty.value.plainText) &&
        !CLOSING_RE.test(nextNonEmpty.value.plainText)
      ) {
        // Combine Roman numeral + title line
        const combinedText = `${romanMatch.groups?.["roman"] ?? ""}. ${nextNonEmpty.value.plainText}`;
        state.blockIndex += 1;
        blocks.push({
          id: makeUsBlockId(state),
          anchorId: makeAnchorId("h", state.blockIndex),
          type: "heading",
          level: 3,
          inlines: textInline(combinedText),
          plainText: combinedText,
        });
        // Skip the consumed title line
        state.consumedLines.add(nextNonEmpty);
        return;
      }

      // Standalone Roman numeral heading
      const headingText = `${romanMatch[1] ?? ""}.`;
      state.blockIndex += 1;
      blocks.push({
        id: makeUsBlockId(state),
        anchorId: makeAnchorId("h", state.blockIndex),
        type: "heading",
        level: 3,
        inlines: textInline(headingText),
        plainText: headingText,
      });
      return;
    }
  }

  // Default: paragraph. A numbered one ("1. …") stays whole here: whether
  // its marker is the court's numbering is decided over the whole decision,
  // by `courtParagraphNumbers` once every block is classified.
  state.blockIndex += 1;
  blocks.push({
    id: makeUsBlockId(state),
    anchorId: makeAnchorId("p", state.blockIndex),
    type: "paragraph",
    role: paragraphRole(state, plainText),
    inlines,
    plainText,
  });
  state.inRuling ||= opensRuling(state, plainText);
};

/**
 * Reasoning the court did not head with "Odůvodnění": its first numbered
 * paragraph, after the holdings, closes the ruling.
 */
const closesRuling = (
  state: UsClassificationState,
  plainText: string,
): boolean =>
  state.inRuling &&
  state.sawHolding &&
  FIRST_REASONING_PARAGRAPH_RE.test(plainText);

/**
 * The sentence naming the bench and the parties opens the ruling: it ends
 * in "takto:", or it is the plenary's or the SbNU caption, which print the
 * ruling after it.
 */
const opensRuling = (
  state: UsClassificationState,
  plainText: string,
): boolean =>
  !state.inOduvodneni &&
  state.separateOpinion === null &&
  (CZ_TAKTO_TAIL_RE.test(plainText) ||
    PLENARY_BENCH_RE.test(plainText) ||
    NALEZ_CAPTION_RE.test(plainText));

/**
 * The bench recital printed before a "takto:" of its own line (`Ústavní
 * soud České republiky` / `v senátě rozhodl ve věci …`) introduces the
 * ruling, as the shared Czech grammar reads it.
 */
const markBenchRecital = (blocks: Block[]): void => {
  // The title is kept apart from the body's blocks, which open after it.
  const start = czechBenchRecitalStart(blocks, blocks.length, {
    opensAfterHeadMatter: true,
  });
  if (start === undefined) {
    return;
  }
  for (let index = start; index < blocks.length; index += 1) {
    const block = blocks[index];
    if (block?.type === "paragraph") {
      blocks[index] = { ...block, role: "intro" };
    }
  }
};

/** A paragraph's role: its separate opinion's, or the ruling's opener. */
const paragraphRole = (
  state: UsClassificationState,
  plainText: string,
): ParagraphRole | undefined => {
  if (state.separateOpinion !== null) {
    return OPINION_PARAGRAPH_ROLE[state.separateOpinion];
  }
  return opensRuling(state, plainText) ? "intro" : undefined;
};

/**
 * The role of a separate opinion's paragraphs. A concurring judge agrees with
 * the outcome; the opinion is that judge's reasoning, not a dissent.
 */
const OPINION_PARAGRAPH_ROLE = {
  dissent: "dissent",
  concurring: "argumentation",
} as const satisfies Record<OpinionHeadingKind, ParagraphRole>;

/**
 * A separate opinion's heading on this line, or `undefined` for a line that
 * is no such heading. The court numbers some of these headings; the number is
 * stripped for the match alone, because the heading block carries the line
 * the court printed.
 */
const opinionHeading = (
  line: ParsedLineData,
): SeparateOpinionHeading | undefined =>
  separateOpinionHeading(
    stripInlineLinePrefix(line, DOT_PARAGRAPH_MARKER_RE).line.plainText,
    DISSENT_HEADING_MAX_CHARS,
  );

/**
 * A Roman-numbered line that reads as a section title: one that opens with
 * a capital, a number or a subsection letter ("IV. 1. Obecná východiska",
 * "V. a)"), not a sentence that starts with an ordinal ("II. senát Ústavního
 * soudu nepovažoval …"), and one that does not break off mid-sentence.
 */
const readsAsSectionTitle = (text: string): boolean => {
  const title = text.replace(/^[IVXLC]+\.\s*/u, "");
  return (
    /^(?:[\p{Lu}\d§]|\p{Ll}[.)](?:\s|$))/u.test(title) &&
    !UNFINISHED_TITLE_RE.test(title)
  );
};

type AuthorContinuationOptions = {
  heading: ParsedLineData;
  i: number;
  lines: readonly ParsedLine[];
  state: UsClassificationState;
};

/** A typescript sets a wrapped title off by indenting its continuation and
 * leaving a blank line before the opinion. Read only a complete title run. */
const withWrappedOpinionTitle = ({
  heading,
  typescript,
  i,
  lines,
  state,
}: AuthorContinuationOptions & {
  typescript: TypescriptLineLayout | undefined;
}): { inlines: Inline[]; plainText: string } => {
  const original = { inlines: heading.inlines, plainText: heading.plainText };
  const first = lines[i + 1];
  if (
    typescript === undefined ||
    first?.kind !== "body" ||
    !/^\p{Ll}/u.test(first.value.plainText)
  ) {
    return original;
  }

  let length = heading.plainText.length;
  const continuation: BodyDocumentLine<ParsedLineData>[] = [];
  for (let index = i + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (
      line?.kind !== "body" ||
      line.value.typescript?.run !== typescript.run
    ) {
      return original;
    }
    const { plainText } = line.value;
    if (plainText === "") {
      const inlines = [...heading.inlines];
      for (const part of continuation) {
        inlines.push({ type: "text", text: " " });
        pushEach(inlines, part.value.inlines);
        state.consumedLines.add(part);
      }
      return { inlines, plainText: plainTextOf(inlines) };
    }
    length += plainText.length + 1;
    if (
      line.value.typescript.indent <= typescript.indent ||
      length > DISSENT_TITLE_MAX_CHARS ||
      opensWithCourtParagraphMarker(plainText) ||
      opinionHeading(line.value) !== undefined
    ) {
      return original;
    }
    continuation.push(line);
  }
  return original;
};

/**
 * A separate opinion's heading together with the lines naming its authors
 * ("STANOVISKO" / "soudců Ústavního soudu … JUDr. P. H., …"), which the
 * court set beneath the heading rather than on it. The lines join the
 * heading as printed; only their role changes.
 */
const withAuthorContinuation = ({
  heading,
  i,
  lines,
  state,
}: AuthorContinuationOptions): { inlines: Inline[]; plainText: string } => {
  const inlines = [...heading.inlines];
  let { plainText } = heading;
  let next = findNextNonEmpty(lines, i + 1);
  if (next === undefined || !separateOpinionAuthorLine(next.value.plainText)) {
    return { inlines, plainText };
  }
  while (
    next !== undefined &&
    /^\p{Ll}/u.test(next.value.plainText) &&
    plainText.length + 1 + next.value.plainText.length <=
      DISSENT_TITLE_MAX_CHARS
  ) {
    inlines.push({ type: "text", text: " " });
    pushEach(inlines, next.value.inlines);
    plainText = `${plainText} ${next.value.plainText}`;
    state.consumedLines.add(next);
    next = findNextNonEmpty(lines, lines.indexOf(next) + 1);
  }
  return { inlines, plainText };
};

export const classifyUsDocumentLines = (
  lines: readonly ParsedLine[],
): Block[] => {
  const blocks: Block[] = [];
  const state: UsClassificationState = {
    blockCounter: 0,
    blockIndex: 0,
    inRuling: false,
    inOduvodneni: false,
    separateOpinion: null,
    sawHolding: false,
    consumedLines: new Set(),
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined || state.consumedLines.has(line)) {
      continue;
    }
    if (line.kind === "body") {
      classifyUsBodyLine({ body: line, i, lines, blocks, state });
      continue;
    }
    const { value, label, noteId } = line.note;
    if (value.plainText.length === 0) {
      continue;
    }
    state.blockIndex += 1;
    blocks.push({
      id: makeUsBlockId(state),
      anchorId: makeAnchorId("p", state.blockIndex),
      type: "paragraph",
      role: "apparatus",
      note: { type: "footnote", label, noteId },
      inlines: value.inlines,
      plainText: value.plainText,
    });
  }

  return blocks;
};

// ── Helpers ────────────────────────────────────────────────

/** Find the next line with non-empty plainText. */
const findNextNonEmpty = (
  lines: readonly ParsedLine[],
  startIndex: number,
): BodyDocumentLine<ParsedLineData> | undefined => {
  for (let j = startIndex; j < lines.length; j++) {
    const line = lines[j];
    if (line?.kind === "body" && line.value.plainText) {
      return line;
    }
  }
  return undefined;
};
