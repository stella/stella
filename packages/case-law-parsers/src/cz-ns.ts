// parser-output-unchanged: explicit script policies preserve the existing treatment of both HTML tags.
// parser-output-unchanged: The recorded labelled headings retain the same text and inline boundaries.
// parser-output-unchanged: emit the same caption blocks and only read the following header for centered page numbers.
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: inline lists are appended through pushEach instead of spread into push; same inlines, same order.
// parser-output-unchanged: imports moved to @stll/case-law-parsers; runtime behavior unchanged.
// parser-output-unchanged: parser primitives moved to @stll/legal-ast without behavior changes.
// parser-output-unchanged: Map and own-property refactor preserves identical runtime output
// parser-output-unchanged: The retention check moved to the pipeline; dropping the parser's own validation call leaves its blocks and fulltext unchanged.
/**
 * Czech Supreme Court (Nejvyšší soud) HTML parser.
 *
 * Converts WebPrint HTML from rozhodnuti.nsoud.cz into a
 * canonical DocumentAst. Two-pass approach:
 *
 *   1. DOM -> ordered raw chunks (inline trees + tables)
 *   2. Raw chunks -> semantic blocks (headings, paragraphs,
 *      ruling items, tables)
 */

import { courtParagraphNumbers } from "@stll/case-law-parsers/court-paragraph-numbers";
import { collapseHtmlWhitespace } from "@stll/case-law-parsers/html-whitespace";
// parser-output-unchanged: publisher breaks go through the shared break owner, which yields the text or DOM the hand-written copy did.
import { publisherCellText } from "@stll/case-law-parsers/publisher-cell-text";
import { sanitizeUrl } from "@stll/case-law-parsers/sanitize-url";
import {
  inlinesToPlainText,
  isExcludedHtmlTag,
  ownTableRows,
  visibleHtmlText,
  walkInlines as walkInlinesShared,
} from "@stll/case-law-parsers/shared-inlines";
import { pushEach } from "@stll/collections";
import { load } from "@stll/html";
import type * as cheerio from "@stll/html";
import {
  type AnyNode,
  createElement,
  createText,
  isTag,
  isText,
} from "@stll/html/nodes";
import { labelledHeading } from "@stll/legal-ast/case-law-heading";
import {
  CZ_CLOSING_RE as CLOSING_RE,
  CZ_JUDGE_NAME_RE as SIGNATURE_RE,
  CZ_JUDGE_TITLE_RE as PREDSEDA_RE,
  czechBenchRecitalStart,
  isCzechCopyCertification,
  isCzechOpeningFormula,
} from "@stll/legal-ast/czech-document-roles";
// parser-output-unchanged: imports the document AST from its package owner
// parser-output-unchanged: The output is typed as a decision document AST; the emitted AST is unchanged.
import type {
  Block,
  DecisionDocumentAst,
  DecisionMetadata,
  Inline,
  ParagraphBlock,
  TableCell,
} from "@stll/legal-ast/document-ast";
import { hasInlineChildren } from "@stll/legal-ast/inline";
import { rewriteInlineWhitespace } from "@stll/legal-ast/inline-line";
import { withAttestedLetterSpacing } from "@stll/legal-ast/letter-spacing";
import {
  isPageNumberLine,
  isRunningHeaderLine,
  withoutSoftHyphens,
} from "@stll/legal-ast/page-furniture";
import { collapsePrintedSpacing } from "@stll/text-normalize";

// ── Public API ─────────────────────────────────────────────

export type ParseNsDecisionInput = {
  documentId: string;
  webUrl: string;
  printUrl: string;
  webHtml: string;
  printHtml: string;
};

type ParseNsDecisionOutput = {
  metadata: DecisionMetadata;
  sourceMetadata: NsSourceMetadata;
  documentAst: DecisionDocumentAst;
  fulltext: string;
};

export const parseNsDecisionHtml = (
  input: ParseNsDecisionInput,
): ParseNsDecisionOutput => {
  const $ = load(input.printHtml);

  const { canonical, source, relatedProceedingsTable } = extractNsMetadata($);
  const rawChunks = extractRawChunks($);
  const blocks = courtParagraphNumbers(
    withRenderedWhitespace(
      withAttestedLetterSpacing(
        classifyBlocks(rawChunks, relatedProceedingsTable),
      ),
    ),
    {
      parser: "cz-ns",
      caseNumber: canonical.caseNumber ?? input.documentId,
      url: input.webUrl,
    },
  );
  const fulltext = blocksToPlainText(blocks);

  const documentAst: DecisionDocumentAst = {
    version: 1,
    source: {
      system: "cz_ns",
      documentId: input.documentId,
      webUrl: input.webUrl,
      printUrl: input.printUrl,
    },
    metadata: canonical,
    blocks,
  };

  return {
    metadata: canonical,
    sourceMetadata: source,
    documentAst,
    fulltext,
  };
};

/**
 * The print page indents with tabs and wraps its source lines; a browser
 * shows every run of that whitespace as one space, and so does the text.
 * Classification and letter spacing read the source spacing (a page number's
 * indent, the wider gap after a spaced word), so this runs after both.
 * Tables keep their tab-joined rows.
 */
const withRenderedWhitespace = (blocks: readonly Block[]): Block[] =>
  blocks.map((block): Block => {
    if (block.type !== "paragraph" && block.type !== "heading") {
      return block;
    }
    const inlines = collapseHtmlWhitespace(block.inlines);
    return { ...block, inlines, plainText: inlinesToPlainText(inlines).trim() };
  });

// ── Metadata extraction ────────────────────────────────────

const DOMINO_DATE_RE = /^(?<month>\d{1,2})\/(?<day>\d{1,2})\/(?<year>\d{4})$/u;

const parseDominoDate = (raw: string): string | null => {
  const match = DOMINO_DATE_RE.exec(raw);
  if (!match) {
    return null;
  }
  const { month, day, year } = match.groups ?? {};
  if (month === undefined || day === undefined || year === undefined) {
    return null;
  }
  const iso = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  const date = new Date(`${iso}T00:00:00Z`);
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== iso
    ? null
    : iso;
};

type NsComplaintCell =
  | {
      type: "date";
      value: string;
      sourceValue: string;
      defects: readonly NsComplaintDefect[];
    }
  | {
      type: "text";
      value: string;
      sourceValue: string;
      defects: readonly NsComplaintDefect[];
    }
  | {
      type: "unresolved-date";
      sourceValue: string;
      defects: readonly NsComplaintDefect[];
    };

type NsComplaintDefect =
  | "duplicated-value"
  | "embedded-newlines"
  | "us-date-format"
  | "conflicting-values"
  | "invalid-date";

type NsSourceMetadata = Record<string, unknown> & {
  ustavniStiznost?: Record<string, NsComplaintCell>[];
};

// Domino publishes dates as month/day/year. Keep the cell's exact text even
// when its display repeats the same value; unrelated dates never replace it.
const complaintCell = (
  header: string,
  sourceValue: string,
): NsComplaintCell => {
  const parts = sourceValue
    .split(/\r?\n/u)
    .map((part) => part.trim())
    .filter(Boolean);
  const distinct = [...new Set(parts)];
  const defects: NsComplaintDefect[] = [];
  if (parts.length > distinct.length) {
    defects.push("duplicated-value");
  }
  if (/[\r\n]/u.test(sourceValue)) {
    defects.push("embedded-newlines");
  }
  const value = distinct.join("\n");
  if (!header.startsWith("datum")) {
    return { type: "text", value, sourceValue, defects };
  }
  if (distinct.some((part) => DOMINO_DATE_RE.test(part))) {
    defects.push("us-date-format");
  }
  if (distinct.length > 1) {
    return {
      type: "unresolved-date",
      sourceValue,
      defects: [...defects, "conflicting-values"],
    };
  }
  const iso = parseDominoDate(value);
  if (iso === null) {
    return {
      type: "unresolved-date",
      sourceValue,
      defects: [...defects, "invalid-date"],
    };
  }
  return { type: "date", value: iso, sourceValue, defects };
};

type SourceMetadataTable = {
  captions: string[];
  rows: { type: "header" | "data"; text: string }[][];
};

type MetadataResult = {
  canonical: DecisionMetadata;
  source: NsSourceMetadata;
  relatedProceedingsTable: TableCell[][] | null;
};

export const extractNsMetadata = ($: cheerio.CheerioAPI): MetadataResult => {
  const metaTable = $("#box-table-a");
  // Domino also escapes value separators, including inside complaint cells.
  // Restore only breaks; parsing the whole decoded value would eat quoted text.
  metaTable
    .find("*")
    .contents()
    .each((_, node) => {
      if (!isText(node)) {
        return;
      }
      const parts = node.data.split(/<br\s*\/?>/iu);
      if (parts.length === 1) {
        return;
      }
      const nodes: AnyNode[] = [];
      for (const [index, part] of parts.entries()) {
        if (index > 0) {
          nodes.push(createElement("br", {}));
        }
        nodes.push(createText(part));
      }
      $(node).replaceWith(nodes);
    });

  const canonical: DecisionMetadata = {
    caseNumber: null,
    ecli: null,
    court: null,
    decisionDate: null,
    decisionType: null,
    keywords: [],
    statutes: [],
  };
  const source: NsSourceMetadata = {};
  let relatedProceedingsTable: TableCell[][] | null = null;

  const splitBrValues = (td: cheerio.Cheerio<AnyNode>) =>
    ($(td).html() ?? "").split(/<br\s*\/?>/iu).flatMap((s) => {
      const trimmed = visibleHtmlText(load(s).root()).trim();
      return trimmed ? [trimmed] : [];
    });

  // Cheerio's text() omits breaks; keep boundaries without changing the DOM
  // used by the structured value splitter and complaint table walker.
  const metadataCellText = (cell: cheerio.Cheerio<AnyNode>) =>
    publisherCellText(cell).trim();

  const metadataTable: SourceMetadataTable = {
    captions: metaTable
      .children("caption")
      .toArray()
      .map((caption) => visibleHtmlText($(caption)).trim()),
    rows: [],
  };
  source["metadataTable"] = metadataTable;
  ownTableRows(metaTable).each((_, tr) => {
    const tds = $(tr).children("td, th");
    metadataTable.rows.push(
      tds.toArray().map((cell) => ({
        type: $(cell).is("th") ? "header" : "data",
        text: metadataCellText($(cell)),
      })),
    );
    if (tds.length < 2) {
      const singleTd = tds;
      if (
        singleTd.length === 1 &&
        visibleHtmlText(singleTd).includes("ústavní stížnost")
      ) {
        const nestedTable = singleTd.find("table");
        if (nestedTable.length > 0) {
          const rows: TableCell[][] = [];
          ownTableRows(nestedTable.first()).each((__, innerTr) => {
            const row: TableCell[] = [];
            $(innerTr)
              .children("td, th")
              .each((___, td) => {
                const inlines = walkInlines($, $(td));
                row.push({
                  inlines,
                  plainText: inlinesToPlainText(inlines),
                });
              });
            if (row.length > 0) {
              rows.push(row);
            }
          });
          relatedProceedingsTable = rows.length > 0 ? rows : null;

          if (rows.length > 1) {
            const headerRow = rows.at(0);
            if (!headerRow) {
              return;
            }
            const headers = headerRow.map((c) =>
              c.plainText.trim().toLowerCase(),
            );
            source.ustavniStiznost = rows.slice(1).map((row) => {
              const entries = new Map<string, NsComplaintCell>();
              for (let i = 0; i < headers.length; i++) {
                const h = headers[i] ?? `col${i}`;
                entries.set(h, complaintCell(h, row.at(i)?.plainText ?? ""));
              }
              return Object.fromEntries(entries);
            });
          }
        }
      }
      return;
    }

    const labelText = metadataCellText(tds.eq(0));
    const valueText = metadataCellText(tds.eq(1));

    if (!valueText) {
      return;
    }

    if (labelText.includes("Soud")) {
      canonical.court = valueText;
      return;
    }
    if (labelText.includes("Datum rozhodnutí")) {
      canonical.decisionDate = parseDominoDate(valueText) ?? valueText;
      return;
    }
    if (
      labelText.includes("Spisová značka") ||
      labelText.includes("Senátní značka")
    ) {
      canonical.caseNumber = valueText;
      return;
    }
    if (labelText.includes("ECLI")) {
      canonical.ecli = valueText;
      return;
    }
    if (labelText.includes("Typ rozhodnutí")) {
      canonical.decisionType = valueText;
      return;
    }
    if (labelText.includes("Publikováno ve sbírce pod číslem")) {
      source["collectionNumber"] = valueText;
      return;
    }
    if (labelText.includes("Kategorie rozhodnutí")) {
      source["kategorieRozhodnuti"] = valueText.trim();
      return;
    }
    if (labelText.includes("Zveřejněno na webu")) {
      source["zverejnenoNaWebu"] = parseDominoDate(valueText) ?? valueText;
      return;
    }

    if (labelText.includes("Heslo")) {
      const values = splitBrValues($(tds[1]));
      canonical.keywords = values;
      return;
    }
    if (labelText.includes("Dotčené předpisy")) {
      const values = splitBrValues($(tds[1]));
      canonical.statutes = values;
    }
  });

  return { canonical, source, relatedProceedingsTable };
};

// ── Pass 1: DOM -> raw chunks ──────────────────────────────

type RawChunk =
  | { kind: "inlines"; inlines: Inline[]; centered: boolean }
  | { kind: "table"; rows: TableCell[][] };

const withoutSoftHyphensIn = (inlines: readonly Inline[]): Inline[] =>
  inlines.map((node) => {
    if (node.type === "text") {
      return { ...node, text: withoutSoftHyphens(node.text) };
    }
    return hasInlineChildren(node)
      ? { ...node, children: withoutSoftHyphensIn(node.children) }
      : node;
  });

const walkInlines = (
  $: cheerio.CheerioAPI,
  el: cheerio.Cheerio<AnyNode>,
): Inline[] =>
  withoutSoftHyphensIn(
    walkInlinesShared($, el, {
      scripts: {
        sup: "unwrap-output-unchanged",
        sub: "unwrap-output-unchanged",
      },
      sanitizeHref: sanitizeUrl,
    }),
  );

const isCentered = (el: cheerio.Cheerio<AnyNode>): boolean => {
  if (el.attr("align") === "center") {
    return true;
  }
  const parent = el.parent();
  if (
    parent.length > 0 &&
    parent.prop("tagName")?.toLowerCase() === "div" &&
    parent.attr("align") === "center"
  ) {
    return true;
  }
  return false;
};

const SPACED_LETTERS_MIN = 4;

/** Elements of one letter each beside `gap`, with only whitespace between. */
const letterElementsBeside = (
  $: cheerio.CheerioAPI,
  gap: AnyNode,
  side: "prev" | "next",
): number => {
  let count = 0;
  let node = gap[side];
  while (node && count < SPACED_LETTERS_MIN) {
    if (isTag(node) && /^\p{L}$/u.test(visibleHtmlText($(node)))) {
      count += 1;
    } else if (!isText(node) || node.data.trim() !== "") {
      break;
    }
    node = node[side];
  }
  return count;
};

/** `<b>R</b> <b>O</b> <b>Z</b> …`: the gap spaces letters, not words. */
const isLetterGap = ($: cheerio.CheerioAPI, gap: AnyNode): boolean => {
  const before = letterElementsBeside($, gap, "prev");
  const after = letterElementsBeside($, gap, "next");
  return before > 0 && after > 0 && before + after >= SPACED_LETTERS_MIN;
};

export const extractRawChunks = ($: cheerio.CheerioAPI): RawChunk[] => {
  const chunks: RawChunk[] = [];

  const trimLineBreaks = (inlines: Inline[]): Inline[] => {
    while (inlines.length > 0 && inlines[0]?.type === "line-break") {
      inlines.shift();
    }
    while (inlines.length > 0 && inlines.at(-1)?.type === "line-break") {
      inlines.pop();
    }
    return inlines;
  };

  /**
   * Split inlines on runs of 2+ line-breaks (paragraph
   * boundaries in older <br>-based HTML) and push each
   * segment as a separate chunk.
   */
  const flushInlines = (inlines: readonly Inline[], centered: boolean) => {
    const segments: Inline[][] = [[]];
    let consecutiveBr = 0;

    for (const node of inlines) {
      if (node.type === "line-break") {
        consecutiveBr++;
        if (consecutiveBr >= 2) {
          segments.push([]);
          consecutiveBr = 0;
          continue;
        }
        segments.at(-1)?.push(node);
        continue;
      }
      // Whitespace-only text nodes between <br> tags don't
      // reset the line-break counter. But outside a br
      // sequence they must be kept (e.g., space between
      // two <b> tags: "nemá" + " " + "právo").
      if (node.type === "text" && !node.text.trim()) {
        if (consecutiveBr > 0) {
          continue;
        }
        segments.at(-1)?.push(node);
        continue;
      }
      consecutiveBr = 0;
      segments.at(-1)?.push(node);
    }

    for (const seg of segments) {
      const trimmed = trimLineBreaks([...seg]);
      if (trimmed.length > 0) {
        chunks.push({
          kind: "inlines",
          inlines: trimmed,
          centered,
        });
      }
    }
  };

  // Buffer for accumulating top-level inline content.
  // Flushed on block-level boundaries (<p>, <div>, <table>).
  let inlineBuffer: Inline[] = [];
  let bufferCentered = false;
  // Whitespace since the last inline, written once another inline follows:
  // before a break or a block it is only the page's indentation.
  let pendingSpace = false;

  const flushBuffer = () => {
    pendingSpace = false;
    if (inlineBuffer.length === 0) {
      return;
    }
    flushInlines(inlineBuffer, bufferCentered);
    inlineBuffer = [];
    bufferCentered = false;
  };

  const appendToBuffer = (inlines: readonly Inline[], centered: boolean) => {
    if (centered) {
      bufferCentered = true;
    }
    if (
      pendingSpace &&
      /\S$/u.test(inlinesToPlainText(inlineBuffer.slice(-1))) &&
      // A sheet number continues its docket: `1/2007` `-123`.
      /^(?!-\d)\S/u.test(inlinesToPlainText(inlines))
    ) {
      inlineBuffer.push({ type: "text", text: " " });
    }
    pendingSpace = false;
    pushEach(inlineBuffer, inlines);
  };

  const processNode = (node: AnyNode, parentCentered: boolean) => {
    if (isText(node)) {
      const text = node.data;
      if (text.trim()) {
        appendToBuffer([{ type: "text", text }], parentCentered);
      } else if (text !== "" && !isLetterGap($, node)) {
        pendingSpace = true;
      }
      return;
    }

    if (!isTag(node)) {
      return;
    }

    const tag = node.tagName.toLowerCase();
    const $node = $(node);

    if (isExcludedHtmlTag(tag) || tag === "input") {
      return;
    }

    // Block-level elements: flush buffer, then process
    if (tag === "table") {
      flushBuffer();
      $node.children("caption").each((_, caption) => {
        flushInlines(walkInlines($, $(caption)), false);
      });
      const rows: TableCell[][] = [];
      ownTableRows($node).each((_, tr) => {
        const row: TableCell[] = [];
        $(tr)
          .children("td, th")
          .each((__, td) => {
            const inlines = walkInlines($, $(td));
            const cell: TableCell = {
              inlines,
              plainText: inlinesToPlainText(inlines),
            };
            if ($(td).is("th")) {
              cell.header = true;
            }
            row.push(cell);
          });
        if (row.length > 0) {
          rows.push(row);
        }
      });
      if (rows.length > 0) {
        chunks.push({ kind: "table", rows });
      }
      return;
    }

    if (tag === "p" || tag === "div") {
      flushBuffer();
      const centered = parentCentered || isCentered($node);
      // A centred caption or heading block holds one element per line
      // (`<div><p>Odůvodnění:<p>I. Dosavadní průběh</div>`): each is its own
      // chunk, never one run with the line break between them.
      if (centered && $node.children("p, div").length > 0) {
        $node.contents().each((_, child) => {
          processNode(child, true);
        });
        flushBuffer();
        return;
      }
      const inlines = walkInlines($, $node);
      flushInlines(inlines, centered);
      return;
    }

    // List elements: flush buffer and process children as
    // block-level content. NS decisions use <ul> for quoted
    // passages; without this, text after closing </ul> merges
    // into the previous paragraph.
    if (tag === "ul" || tag === "ol") {
      flushBuffer();
      $node.contents().each((_, child) => {
        processNode(child, parentCentered);
      });
      flushBuffer();
      return;
    }

    if (tag === "li") {
      flushBuffer();
      $node.contents().each((_, child) => {
        processNode(child, parentCentered);
      });
      flushBuffer();
      return;
    }

    if (tag === "br") {
      // Top-level <br> between inline content: keep in buffer
      // as a line break so the text flows naturally.
      if (inlineBuffer.length > 0) {
        inlineBuffer.push({ type: "line-break" });
      }
      return;
    }

    // Inline-level at top level: accumulate into buffer
    const centered = parentCentered || isCentered($node);
    const inlines = walkInlines($, $node);

    if (tag === "b" || tag === "strong") {
      appendToBuffer([{ type: "bold", children: inlines }], centered);
      return;
    }

    appendToBuffer(inlines, centered);
  };

  const body = $("body");
  let afterTable = false;

  body.contents().each((_, node) => {
    if (isTag(node) && $(node).is("#box-table-a")) {
      afterTable = true;
      return;
    }
    if (!afterTable) {
      return;
    }
    processNode(node, false);
  });

  // Flush any remaining buffered inline content
  flushBuffer();

  return chunks;
};

// ── Pass 2: raw chunks -> semantic blocks ──────────────────

// ── Helpers (must precede classifyBlocks) ─────────────────

export const blocksToPlainText = (blocks: readonly Block[]): string =>
  blocks
    .map((block) => block.plainText)
    .join("\n\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();

// ── Pattern constants ─────────────────────────────────────

const DECISION_TITLE_RE = /^[A-ZÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ]\s[A-ZÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ\s]+$/u;

const DECISION_TYPE_WORDS = new Set([
  "ROZSUDEK",
  "USNESENÍ",
  "NÁLEZ",
  "STANOVISKO",
]);

// Matches "Odůvodnění", "O d ů v o d n ě n í",
// "Stručné odůvodnění (§ ...)", and spaced variants.
// Anchored to start of line to avoid false positives.
const SECTION_HEADING_RE =
  /^(?:S\s*t\s*r\s*u\s*[čc]\s*n\s*[ée]\s+)?O\s*d\s*[uů]\s*v\s*o\s*d\s*n\s*[eě]\s*n\s*[ií]/iu;

const RULING_ITEM_RE = /^(?:[IVXLCDM]+\.)\s+/u;

// The state and the formula a decision opens with are the court's words, not
// its title, however they are set: both callers share the exclusion.
const isDecisionTitle = (plainText: string): boolean => {
  const trimmed = plainText.trim();
  if (isCzechOpeningFormula(trimmed)) {
    return false;
  }
  if (DECISION_TITLE_RE.test(trimmed)) {
    return true;
  }
  return DECISION_TYPE_WORDS.has(trimmed);
};

const isSectionHeading = (plainText: string): boolean => {
  const firstLine = plainText.trim().split("\n").at(0)?.trim() ?? "";
  return SECTION_HEADING_RE.test(firstLine);
};

// ── Merge pass ────────────────────────────────────────────

/** Longest line of the closing: the label, a clerk's name, a date. */
const CLOSING_BLOCK_MAX_CHARS = 80;

/**
 * Where the office's certification of the copy (`Za správnost vyhotovení:`
 * and what it prints after: the clerk's name, a date) starts among the
 * short blocks that close the document, or the end of the document when it
 * carries none.
 */
const copyCertificationStart = (blocks: readonly Block[]): number => {
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks.at(index);
    if (block?.type !== "paragraph") {
      return blocks.length;
    }
    // The label opens the certification however long its paragraph runs.
    if (isCzechCopyCertification(block.plainText)) {
      return index;
    }
    if (block.plainText.length >= CLOSING_BLOCK_MAX_CHARS) {
      return blocks.length;
    }
  }
  return blocks.length;
};

/**
 * The bench recital the ruling follows (`Nejvyšší soud rozhodl v senátě
 * složeném z … takto:`) introduces it: the lead-in paragraph and the
 * recital's paragraphs before it, as the shared Czech grammar reads them.
 */
const markBenchRecital = (blocks: readonly Block[], leadIn: number): void => {
  const start = czechBenchRecitalStart(blocks, leadIn + 1);
  if (start === undefined) {
    return;
  }
  for (const block of blocks.slice(start, leadIn + 1)) {
    if (block.type === "paragraph") {
      block.role = "intro";
    }
  }
};

const shouldMerge = (prev: Block, next: Block): prev is ParagraphBlock => {
  if (prev.type !== "paragraph") {
    return false;
  }
  if (next.type !== "paragraph") {
    return false;
  }

  const nextText = next.plainText.trim();
  if (!nextText) {
    return false;
  }

  // Never merge closing/signature blocks (either direction).
  // Length guard: PREDSEDA_RE (CZ_JUDGE_TITLE_RE) is unanchored
  // and would false-positive on body paragraphs mentioning
  // judicial titles; real signature lines are always short.
  const prevText = prev.plainText.trim();
  const isClosingOrSig = (text: string): boolean =>
    CLOSING_RE.test(text) ||
    SIGNATURE_RE.test(text) ||
    (text.length < 80 && PREDSEDA_RE.test(text));

  if (isClosingOrSig(prevText) || isClosingOrSig(nextText)) {
    return false;
  }

  // The state and the formula are lines of their own, however short.
  if (isCzechOpeningFormula(prevText) || isCzechOpeningFormula(nextText)) {
    return false;
  }

  const firstChar = nextText.at(0);
  if (!firstChar) {
    return false;
  }

  // Starts with comma, semicolon, or lone punctuation
  if (",;".includes(firstChar)) {
    return true;
  }

  // Very short fragment (continuation like "." or "se odmítá")
  if (nextText.length < 30 && !/[.!?:]\s*$/u.test(prevText)) {
    return true;
  }

  // Starts with lowercase = continuation
  if (
    firstChar === firstChar.toLowerCase() &&
    firstChar !== firstChar.toUpperCase()
  ) {
    return true;
  }

  return false;
};

/** A word a caption's title opens with, whatever its spacing. */
const TITLE_START = [
  ...DECISION_TYPE_WORDS,
  "ČESKÁREPUBLIKA",
  "JMÉNEMREPUBLIKY",
  "JMÉNEMČESKÉREPUBLIKY",
]
  .map((word) => word.replaceAll(/(?<=.)(?=.)/gu, () => String.raw`\s*`))
  .join("|");
/** The number ends where a title is set directly behind its last digit. */
const EMBEDDED_CASE_NUMBER_RE = new RegExp(
  String.raw`(?<!\w)(?<caseNumber>\d+\s+\w+\s+\d+\/\d{4}(?:(?:-\d+)?(?=${TITLE_START})|\S*))`,
  "u",
);
/** Capitals and spaces only, the way a caption prints its title lines. */
const CAPTION_TITLE_RE = /^[\p{Lu}\s]+$/u;
const MIN_CAPTION_TITLE_LETTERS = 5;

type EmbeddedCaption = {
  /** What precedes the case number: the court's name, or nothing. */
  preamble: string;
  caseNumber: string;
  /** Everything after the case number. */
  title: string;
};

/**
 * A caption stored as one paragraph, cut at its case number. The parts
 * together are the paragraph's text: nothing before, between or after them
 * is dropped. A paragraph whose text after the case number is not all
 * capitals is prose that cites a case, not a caption.
 */
const embeddedCaption = (text: string): EmbeddedCaption | null => {
  const match = EMBEDDED_CASE_NUMBER_RE.exec(text);
  const caseNumber = match?.groups?.["caseNumber"];
  if (match === null || caseNumber === undefined) {
    return null;
  }
  const preamble = text.slice(0, match.index).trim();
  const title = text.slice(match.index + caseNumber.length).trim();
  // The case number ends the court's line; the title follows on lines of
  // its own, beside the state and the formula.
  if (title === "") {
    return preamble !== "" && CAPTION_TITLE_RE.test(preamble)
      ? { preamble, caseNumber, title }
      : null;
  }
  const letters = title.match(/\p{L}/gu)?.length ?? 0;
  if (!CAPTION_TITLE_RE.test(title) || letters < MIN_CAPTION_TITLE_LETTERS) {
    return null;
  }
  return { preamble, caseNumber, title };
};

/** How far below the case number a caption's own title line may stand. */
const CAPTION_TITLE_LOOKAHEAD = 3;

/**
 * The paragraph holding the caption: the first one, or the one after it
 * where the court's name stands above the caption on a line of its own
 * ("NEJVYŠŠÍ SOUD", then "ČESKÉ REPUBLIKY 25 Cdo 803/2003 ČESKÁ REPUBLIKA
 * ROZSUDEK JMÉNEM REPUBLIKY").
 */
const captionParagraphIndex = (blocks: readonly Block[]): number => {
  const first = blocks.findIndex((block) => block.type === "paragraph");
  const firstBlock = blocks[first];
  const next = blocks[first + 1];
  return firstBlock?.type === "paragraph" &&
    embeddedCaption(firstBlock.plainText) === null &&
    CAPTION_TITLE_RE.test(firstBlock.plainText) &&
    next?.type === "paragraph" &&
    embeddedCaption(next.plainText) !== null
    ? first + 1
    : first;
};

/**
 * A caption whose case number ends its line takes as its title the
 * decision-type line among the caption's own lines below it.
 */
const markCaptionTitleLine = (merged: Block[], caseNumberIdx: number): void => {
  const titleIdx = merged.findIndex(
    (block, index) =>
      index > caseNumberIdx &&
      index <= caseNumberIdx + CAPTION_TITLE_LOOKAHEAD &&
      block.type === "paragraph" &&
      isDecisionTitle(block.plainText),
  );
  const titleBlock = merged.at(titleIdx);
  if (titleIdx === -1 || titleBlock?.type !== "paragraph") {
    return;
  }
  merged.splice(titleIdx, 1, {
    id: titleBlock.id,
    anchorId: `p-dt`,
    type: "heading",
    level: 1,
    role: "decision-title",
    inlines: titleBlock.inlines,
    plainText: titleBlock.plainText,
  });
};

/**
 * Split the first paragraph if it contains an embedded caption (older HTML:
 * "NEJVYŠŠÍ SOUD ČESKÉ REPUBLIKY 29 Odo 975/2006 U S N E S E N Í", "21 Cdo
 * 4994/2007 ČESKÁ REPUBLIKA ROZSUDEK JMÉNEM REPUBLIKY"): the court preamble
 * before the case number, the case number, and the capitals after it as the
 * title. Every character stays in a block.
 */
const splitEmbeddedCaption = (
  merged: Block[],
  makeBlockId: () => string,
): void => {
  const firstParaIdx = captionParagraphIndex(merged);
  if (firstParaIdx !== -1) {
    const firstPara = merged.at(firstParaIdx);
    if (!firstPara) {
      return;
    }
    if (firstPara.type === "paragraph") {
      const caption = embeddedCaption(firstPara.plainText);

      if (caption !== null) {
        // The court's name keeps the block it was stored in.
        const hasPreamble = caption.preamble !== "";
        if (hasPreamble) {
          merged[firstParaIdx] = {
            id: firstPara.id,
            anchorId: firstPara.anchorId,
            type: "paragraph",
            inlines: [{ type: "text", text: caption.preamble }],
            plainText: caption.preamble,
          };
        }
        const start = hasPreamble ? firstParaIdx + 1 : firstParaIdx;
        const remove = hasPreamble ? 0 : 1;
        const caseNumberBlock: Block = {
          id: makeBlockId(),
          anchorId: `p-cn`,
          type: "paragraph",
          role: "case-number",
          inlines: [{ type: "text", text: caption.caseNumber }],
          plainText: caption.caseNumber,
        };
        if (caption.title === "") {
          markCaptionTitleLine(merged, firstParaIdx);
          merged.splice(start, remove, caseNumberBlock);
        } else {
          merged.splice(start, remove, caseNumberBlock, {
            id: makeBlockId(),
            anchorId: `p-dt`,
            type: "heading",
            level: 1,
            role: "decision-title",
            inlines: [{ type: "text", text: caption.title }],
            plainText: caption.title,
          });
        }
      } else if (
        firstPara.plainText.length < 30 &&
        /^\d+\s+\w+\s+\d+\/\d{4}/u.test(firstPara.plainText)
      ) {
        firstPara.role = "case-number";
        markCaptionTitleLine(merged, firstParaIdx);
      }
    }
  }
};

const mergeBlocks = (
  rawBlocks: Block[],
  makeBlockId: () => string,
): Block[] => {
  if (rawBlocks.length === 0) {
    return rawBlocks;
  }

  const merged: Block[] = [];

  for (const block of rawBlocks) {
    const prev = merged.at(-1);

    if (prev && block.type === "paragraph" && shouldMerge(prev, block)) {
      prev.inlines.push({ type: "text", text: " " });
      pushEach(prev.inlines, block.inlines);
      prev.plainText = `${prev.plainText} ${block.plainText}`.trim();
      continue;
    }

    merged.push(block);
  }

  // Assign closing/signature roles to tail blocks only, above the office's
  // certification of the copy, which signs nothing.
  for (let i = copyCertificationStart(merged) - 1; i >= 0; i--) {
    const block = merged.at(i);
    if (!block) {
      continue;
    }
    if (block.type !== "paragraph") {
      break;
    }

    if (CLOSING_RE.test(block.plainText)) {
      block.role = "closing";
      continue;
    }
    if (
      SIGNATURE_RE.test(block.plainText) ||
      (block.plainText.length < 80 && PREDSEDA_RE.test(block.plainText))
    ) {
      block.role = "signature";
      continue;
    }
    break;
  }

  splitEmbeddedCaption(merged, makeBlockId);

  // Tag paragraphs in the holding zone (výrok): blocks
  // between the intro ending with "takto:" and the first
  // section heading (Odůvodnění). Ruling items already
  // have their own type; plain paragraphs in this zone
  // get role "holding".
  // Match "takto:", "takto :", "t a k t o :", etc.
  const TAKTO_RE = /t\s*a\s*k\s*t\s*o\s*(?::\s*)?$/iu;
  let inHolding = false;

  for (let index = 0; index < merged.length; index += 1) {
    const block = merged[index];
    if (block === undefined) {
      continue;
    }
    if (!inHolding) {
      // Enter holding zone when a paragraph or heading
      // ends with "takto" (any spacing variant).
      const text = block.plainText.trim();
      if (TAKTO_RE.test(text)) {
        inHolding = true;
        markBenchRecital(merged, index);
        continue;
      }
      continue;
    }

    // Exit holding zone at any heading (Odůvodnění or
    // other section headings — already detected by the
    // classifier via SECTION_HEADING_RE which handles
    // both "Odůvodnění" and "O d ů v o d n ě n í").
    if (block.type === "heading") {
      break;
    }
    if (block.type === "paragraph" && !block.role) {
      block.role = "holding";
    }
  }

  return merged;
};

// ── Classification ────────────────────────────────────────

const withoutLineBreaks = (inlines: readonly Inline[]): Inline[] =>
  inlines.map((node): Inline => {
    if (node.type === "line-break") {
      return { type: "text", text: " " };
    }
    return hasInlineChildren(node)
      ? { ...node, children: withoutLineBreaks(node.children) }
      : node;
  });

const makeAnchorId = (index: number): string => `p-${index}`;

const classifyBlocks = (
  chunks: RawChunk[],
  relatedProceedingsTable: TableCell[][] | null,
): Block[] => {
  let blockCounter = 0;
  const makeBlockId = (): string => {
    blockCounter += 1;
    return `b${blockCounter}`;
  };
  const blocks: Block[] = [];
  let blockIndex = 0;

  if (relatedProceedingsTable) {
    blockIndex += 1;
    const plainText = relatedProceedingsTable
      .map((row) => row.map((cell) => cell.plainText).join("\t"))
      .join("\n");
    blocks.push({
      id: makeBlockId(),
      anchorId: makeAnchorId(blockIndex),
      type: "table",
      role: "related-proceedings",
      rows: relatedProceedingsTable,
      plainText,
    });
  }

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    const chunk = chunks[chunkIndex];
    if (chunk === undefined) {
      continue;
    }
    blockIndex += 1;
    const id = makeBlockId();
    const anchorId = makeAnchorId(blockIndex);

    if (chunk.kind === "table") {
      const plainText = chunk.rows
        .map((row) => row.map((cell) => cell.plainText).join("\t"))
        .join("\n");
      blocks.push({
        id,
        anchorId,
        type: "table",
        rows: chunk.rows,
        plainText,
      });
      continue;
    }

    const { inlines, centered } = chunk;
    const rawText = inlinesToPlainText(inlines);
    const plainText = rawText.trim();
    const nextChunk = chunks[chunkIndex + 1];

    // The print page keeps every page's running header and page number
    // where the page broke. Without them, the merge pass below joins the
    // sentence they cut.
    if (
      !plainText ||
      isRunningHeaderLine(plainText) ||
      (isPageNumberLine(plainText) &&
        (/^[\r\n]*[ \t\u00a0]{8,}\d{1,3}\s*$/u.test(rawText) ||
          (centered &&
            nextChunk?.kind === "inlines" &&
            isRunningHeaderLine(inlinesToPlainText(nextChunk.inlines)))))
    ) {
      continue;
    }

    // Decision title: centered all-caps
    if (centered && isDecisionTitle(plainText)) {
      blocks.push({
        id,
        anchorId,
        type: "heading",
        level: 1,
        role: "decision-title",
        inlines,
        plainText,
      });
      continue;
    }

    // The state and the formula open the decision beside its title; they
    // are the court's words, not a title of their own.
    if (isCzechOpeningFormula(plainText)) {
      blocks.push({
        id,
        anchorId,
        type: "paragraph",
        role: "opening-formula",
        inlines,
        plainText,
      });
      continue;
    }

    // Section heading: Odůvodnění
    if (isSectionHeading(plainText)) {
      blocks.push({
        id,
        anchorId,
        type: "heading",
        level: 2,
        role: "section-heading",
        inlines,
        plainText,
      });
      continue;
    }

    // A numeral and its title, set on two lines of one centred block,
    // are one heading.
    // Spacing inside a line is the editor's; the break between the numeral
    // and the title is the pattern's.
    const labelled = centered
      ? labelledHeading(
          collapsePrintedSpacing(plainText).replace(/[^\S\n]+/gu, " "),
        )
      : null;
    if (labelled !== null) {
      // However the court spaced the break, the heading keeps its inlines.
      const joined = rewriteInlineWhitespace(
        withoutLineBreaks(inlines),
        (text) => collapsePrintedSpacing(text).replace(/\s+/gu, " ").trim(),
      );
      blocks.push({
        id,
        anchorId,
        type: "heading",
        level: 3,
        inlines:
          inlinesToPlainText(joined) === labelled.text
            ? joined
            : [{ type: "text", text: labelled.text }],
        plainText: labelled.text,
      });
      continue;
    }

    // Centered non-title text: heading level 3
    // (but not closing/signature patterns)
    if (
      centered &&
      plainText.length < 100 &&
      !CLOSING_RE.test(plainText) &&
      !SIGNATURE_RE.test(plainText) &&
      !PREDSEDA_RE.test(plainText)
    ) {
      blocks.push({
        id,
        anchorId,
        type: "heading",
        level: 3,
        inlines,
        plainText,
      });
      continue;
    }

    // Ruling items: "I. ...", "II. ..." — detected by
    // Roman numeral prefix, emitted as holding paragraphs
    // with the full original text preserved.
    if (RULING_ITEM_RE.test(plainText)) {
      blocks.push({
        id,
        anchorId,
        type: "paragraph",
        role: "holding",
        inlines,
        plainText,
      });
      continue;
    }

    // Default: paragraph
    blocks.push({
      id,
      anchorId,
      type: "paragraph",
      inlines,
      plainText,
    });
  }

  return mergeBlocks(blocks, makeBlockId);
};
