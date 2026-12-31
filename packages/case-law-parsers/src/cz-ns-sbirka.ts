// parser-output-unchanged: explicit script policies preserve the existing treatment of both HTML tags.
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: imports moved to @stll/case-law-parsers; runtime behavior unchanged.
// parser-output-unchanged: sections-from-ast moved verbatim to @stll/legal-ast without behavior changes.
// parser-output-unchanged: decision section and metadata types moved to @stll/legal-ast without behavior changes.
// parser-output-unchanged: the paragraph-numbering warning names the source by its adapter key; parsed blocks and text are unchanged.
/**
 * The Supreme Court's official collection (sbirka.nsoud.cz), read from an
 * entry's detail page.
 *
 * The page is a WordPress post. Its heading (`<h1>`) states the decision's
 * type, court, date, docket and, for most entries, ECLI; its breadcrumb names
 * the collection year and issue; and one table (`table.content-table`) holds
 * one row per labelled field (`<td>Label:</td><td>value</td>`) followed by an
 * unlabelled row whose cell opens with the heading "Sbírkový text rozhodnutí"
 * and holds the collection's edited text of the decision. A second table
 * below it (`.detail-section__hidden`) holds the rows only some entries state:
 * the annotation, the collection entries the decision bears on, and the
 * constitutional complaint lodged against it. Some labels carry a tooltip
 * (the court's name may differ from the printed collection; the annotation is
 * not the court's binding opinion); a tooltip is the page's, not the field's.
 *
 * The text is HTML paragraphs and occasional HTML tables. Structure is read
 * from the markup and the collection's own reasons heading:
 *
 * - a centred paragraph set wholly in bold (`<p style="text-align: center">
 *   <strong>Z odůvodnění:</strong></p>`), or a standalone unbolded
 *   `Z odůvodnění:` / `Z odôvodnenia:` line, is a section heading;
 * - a paragraph set wholly in italics before the body starts is the editors'
 *   summary of the case's history before the court, which is not the court's
 *   own words;
 * - non-heading body paragraphs split on `<br>` (and misnested inline wrappers
 *   around block elements are descended into) so older entries do not collapse
 *   into one block;
 * - `<table>` elements emit structured table blocks (`<caption>` preserved as
 *   a paragraph before the table).
 *
 * The cell's own heading opens the document as the publisher's heading.
 * Everything else is a paragraph in printed order.
 */
import { Result, TaggedError } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { courtParagraphNumbers } from "@stll/case-law-parsers/court-paragraph-numbers";
import { collapseHtmlWhitespace } from "@stll/case-law-parsers/html-whitespace";
// parser-output-unchanged: publisher cells read through the shared break-keeping owner, which yields the text the hand-written copy did.
import { publisherCellText } from "@stll/case-law-parsers/publisher-cell-text";
import {
  isExcludedHtmlTag,
  ownTableRows,
  visibleHtmlText,
  walkInlines,
} from "@stll/case-law-parsers/shared-inlines";
import { load } from "@stll/html";
import type * as cheerio from "@stll/html";
import { type AnyNode, isTag, isText } from "@stll/html/nodes";
// parser-output-unchanged: imports the document AST from its package owner
import {
  type Block,
  type DocumentAst,
  hasInlineChildren,
  type HeadingRole,
  type Inline,
  type ParagraphRole,
  type TableCell,
} from "@stll/legal-ast/document-ast";
import type { DecisionSection } from "@stll/legal-ast/document-types";
import { normalizeInlineLine } from "@stll/legal-ast/inline-line";
import { sectionsFromAst } from "@stll/legal-ast/sections-from-ast";
import { positionalBlockAnchor } from "@stll/legal-ast/stable-block-anchors";

// parser-output-unchanged: structurally identical CzNsReportEdition type inlined to decouple from apps/api.
export type CzNsReportEdition =
  | {
      extent: "section";
      number: string;
      sectionPart: {
        sectionNumber: number;
        firstBlock: number;
        afterLastBlock: number;
        collectionLabel: string;
      };
    }
  | { extent: "complete" };

const SOURCE_SYSTEM = "sbirka.nsoud.cz";

/** A collection text this parser cannot turn into a document. */
export class CzNsSbirkaParseError extends TaggedError("CzNsSbirkaParseError")<{
  message: string;
}> {}

/** The heading of the row holding the collection's text of the decision. */
export const CZ_NS_SBIRKA_TEXT_HEADING = "Sbírkový text rozhodnutí";

/** The block that opens the text cell with that heading. */
const TEXT_HEADING_SELECTOR = ".detail-section__table-heading";

/** One entry's detail page, read: every labelled row and the text cell. */
export type CzNsSbirkaPage = {
  /** The `<h1>`, whitespace collapsed. */
  title: string | undefined;
  /** Breadcrumb links between the archive and the entry, in order. */
  breadcrumb: readonly string[];
  /**
   * Every labelled row, by label without its colon, as text: one line per
   * line the cell prints (`<br />` and paragraph ends), whitespace collapsed.
   */
  fields: ReadonlyMap<string, readonly string[]>;
  /** The keyword chips the page prints, one per keyword, in order. */
  keywordChips: readonly string[];
  /** The text cell's heading as printed, where the page has a text row. */
  textHeading: string | undefined;
  /** The text cell's markup, its heading included. */
  textHtml: string | undefined;
  /** The PDF and ePUB export links, as the page states them. */
  exports: { pdf: string | undefined; epub: string | undefined };
};

const collapse = (text: string): string => text.replace(/\s+/gu, " ").trim();

/** Elements that end a printed line inside a field cell. */
const LINE_ENDING_TAGS = ["p", "div", "li"];

/** A field cell's text, one entry per printed line. */
const cellLines = (cell: cheerio.Cheerio<AnyNode>): string[] =>
  publisherCellText(cell, { lineEndingTags: LINE_ENDING_TAGS })
    .split("\n")
    .flatMap((line) => {
      const text = collapse(line);
      return text === "" ? [] : [text];
    });

/** Read one entry's detail page into its labelled parts. */
export const readCzNsSbirkaPage = (html: string): CzNsSbirkaPage => {
  const $ = load(html);
  const fields = new Map<string, readonly string[]>();
  let textHeading: string | undefined;
  let textHtml: string | undefined;
  // The main table, then the table the page sets below it for the rows it
  // states for some entries only (Anotace, Dotčená rozhodnutí, Ústavní
  // stížnost).
  const rows = [
    ...ownTableRows($("table.content-table").first()).toArray(),
    ...ownTableRows($(".detail-section__hidden table").first()).toArray(),
  ];
  for (const row of rows) {
    const cells = $(row).children("td");
    const labelCell = cells.eq(0).clone();
    labelCell.find(".tooltip2").remove();
    const label = collapse(visibleHtmlText(labelCell));
    const valueCell = cells.eq(1);
    const heading = valueCell.children(TEXT_HEADING_SELECTOR);
    if (label === "" && heading.length > 0) {
      textHeading = collapse(visibleHtmlText(heading));
      textHtml = valueCell.html() ?? "";
      continue;
    }
    if (label.endsWith(":") && label.length > 1) {
      fields.set(label.slice(0, -1).trimEnd(), cellLines(valueCell));
    }
  }
  const linkOf = (pattern: string): string | undefined =>
    $(`a[href*="${pattern}"]`).first().attr("href")?.trim();
  return {
    title: collapse(visibleHtmlText($("h1").first())) || undefined,
    breadcrumb: $(".breadcrumbs a")
      .toArray()
      .map((link) => collapse(visibleHtmlText($(link)))),
    fields,
    keywordChips: $(".detail-section__top span.btn")
      .toArray()
      .flatMap((chip) => {
        const text = collapse(visibleHtmlText($(chip)));
        return text === "" ? [] : [text];
      }),
    textHeading,
    textHtml,
    exports: {
      pdf: linkOf("/export/sbirky?"),
      epub: linkOf("/export/epub-sbirky?"),
    },
  };
};

// ── Text ─────────────────────────────────────────────────

/** What the stored row says about the entry, for the document's header. */
export type CzNsSbirkaDocumentIdentity = {
  postId: string;
  sourceUrl: string;
  caseNumber: string;
  ecli: string | undefined;
  court: string;
  decisionDate: string | undefined;
  decisionType: string | undefined;
  keywords: readonly string[];
  statutes: readonly string[];
};

export type CzNsSbirkaParsedDocument = {
  documentAst: DocumentAst;
  fulltext: string;
  reportEdition: CzNsReportEdition | undefined;
  /** Present where the text sets at least one heading. */
  sections: DecisionSection[] | undefined;
};

type BlockDraft =
  | {
      type: "heading";
      role: HeadingRole;
      inlines: Inline[];
      sourceGroup: number;
    }
  | {
      type: "paragraph";
      role: ParagraphRole | undefined;
      inlines: Inline[];
      sourceGroup: number;
    }
  | { type: "table"; rows: TableCell[][]; sourceGroup: number };

/** Whether every visible character of `element` sits inside `selector`. */
const wholly = (
  element: cheerio.Cheerio<AnyNode>,
  selector: string,
): boolean => {
  if (
    collapse(visibleHtmlText(element)) === "" ||
    element.find(selector).length === 0
  ) {
    return false;
  }
  const rest = element.clone();
  rest.find(selector).remove();
  return collapse(visibleHtmlText(rest)) === "";
};

const CENTRED_STYLE = /text-align:\s*center/iu;
const COLLECTION_REASONS_HEADING_RE = /^z\s+(?:odůvodnění|odôvodnenia)\s*:?$/iu;
const BLOCK_CHILDREN_SELECTOR =
  "p, div, section, blockquote, table, ul, ol, h1, h2, h3, h4, h5, h6";

const splitInlinesOnLineBreaks = (inlines: readonly Inline[]): Inline[][] => {
  const segments: Inline[][] = [[]];
  const pushToCurrent = (node: Inline): void => {
    const current = segments.at(-1);
    if (current !== undefined) {
      current.push(node);
    }
  };
  for (const inline of inlines) {
    if (inline.type === "line-break") {
      segments.push([]);
      continue;
    }
    if (hasInlineChildren(inline)) {
      const childSegments = splitInlinesOnLineBreaks(inline.children);
      for (const [index, children] of childSegments.entries()) {
        if (index > 0) {
          segments.push([]);
        }
        if (children.length > 0) {
          pushToCurrent({ ...inline, children });
        }
      }
      continue;
    }
    pushToCurrent(inline);
  }
  return segments;
};

const parseSpan = (value: string | undefined): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const parsed = parseIntegerToken(value.trim(), { sign: "unsigned" });
  return Result.isOk(parsed) && parsed.value >= 2 ? parsed.value : undefined;
};

const tableDrafts = (
  $: cheerio.CheerioAPI,
  element: cheerio.Cheerio<AnyNode>,
  nextGroup: () => number,
): BlockDraft[] => {
  const out: BlockDraft[] = [];
  const caption = element.children("caption").first();
  if (caption.length > 0) {
    const captionInlines = walkInlines($, caption, {
      scripts: { sup: "keep", sub: "unwrap-output-unchanged" },
    });
    if (collapse(normalizeInlineLine(captionInlines).plainText) !== "") {
      out.push({
        type: "paragraph",
        role: undefined,
        inlines: captionInlines,
        sourceGroup: nextGroup(),
      });
    }
  }
  const rows: TableCell[][] = [];
  for (const row of ownTableRows(element).toArray()) {
    const cells = $(row).children("td, th").toArray();
    if (cells.length === 0) {
      continue;
    }
    rows.push(
      cells.map((cell): TableCell => {
        const line = normalizeInlineLine(
          collapseHtmlWhitespace(
            walkInlines($, $(cell), {
              scripts: { sup: "keep", sub: "unwrap-output-unchanged" },
            }),
          ),
        );
        const colSpan = parseSpan($(cell).attr("colspan"));
        const rowSpan = parseSpan($(cell).attr("rowspan"));
        return {
          inlines: line.inlines,
          plainText: line.plainText,
          ...(isTag(cell) && cell.name === "th"
            ? { header: true as const }
            : {}),
          ...(colSpan === undefined ? {} : { colSpan }),
          ...(rowSpan === undefined ? {} : { rowSpan }),
        };
      }),
    );
  }
  if (rows.some((row) => row.some((cell) => collapse(cell.plainText) !== ""))) {
    out.push({ type: "table", rows, sourceGroup: nextGroup() });
  }
  return out;
};

/**
 * A paragraph's shape, read from its markup and collection heading line:
 * - centred bold paragraphs stay one section heading (preserving `<br>` inside
 *   two-line Roman headings like `II.\nDovolání a vyjádření k němu`);
 * - body paragraphs split at `<br>` so older entries that pack an entire
 *   reasoning into one `<p>` become separate paragraphs;
 * - a standalone unbolded `Z odůvodnění:` / `Z odôvodnenia:` line (whether
 *   its own `<p>` or the first line before `<br>`) is a section heading.
 */
const paragraphDrafts = (
  $: cheerio.CheerioAPI,
  element: cheerio.Cheerio<AnyNode>,
  sourceGroup: number,
): BlockDraft[] => {
  const inlines = walkInlines($, element, {
    scripts: { sup: "keep", sub: "unwrap-output-unchanged" },
  });
  if (
    CENTRED_STYLE.test(element.attr("style") ?? "") &&
    wholly(element, "strong, b")
  ) {
    return [{ type: "heading", role: "section-heading", inlines, sourceGroup }];
  }
  const role: ParagraphRole | undefined = wholly(element, "em, i")
    ? "apparatus"
    : undefined;
  return splitInlinesOnLineBreaks(inlines).map((segment): BlockDraft => {
    const plain = collapse(
      normalizeInlineLine(collapseHtmlWhitespace(segment)).plainText,
    );
    if (COLLECTION_REASONS_HEADING_RE.test(plain)) {
      return {
        type: "heading",
        role: "section-heading",
        inlines: segment,
        sourceGroup,
      };
    }
    return { type: "paragraph", role, inlines: segment, sourceGroup };
  });
};

/** Every block under `root`, in printed order. */
const textDrafts = (
  $: cheerio.CheerioAPI,
  root: cheerio.Cheerio<AnyNode>,
): BlockDraft[] => {
  const drafts: BlockDraft[] = [];
  let groupCounter = 0;
  const nextGroup = (): number => {
    groupCounter += 1;
    return groupCounter;
  };
  const visit = (node: AnyNode): void => {
    if (isText(node)) {
      drafts.push({
        type: "paragraph",
        role: undefined,
        inlines: [{ type: "text", text: node.data }],
        sourceGroup: nextGroup(),
      });
      return;
    }
    if (!isTag(node) || isExcludedHtmlTag(node.name) || node.name === "hr") {
      return;
    }
    const element = $(node);
    switch (node.name) {
      case "p":
        for (const draft of paragraphDrafts($, element, nextGroup())) {
          drafts.push(draft);
        }
        return;
      case "table":
        for (const draft of tableDrafts($, element, nextGroup)) {
          drafts.push(draft);
        }
        return;
      case "div":
      case "section":
      case "blockquote":
      case "ul":
      case "ol":
        for (const child of node.children) {
          visit(child);
        }
        return;
      default:
        // Older entries occasionally leave an unclosed inline wrapper (`<em>`)
        // around multiple `<p>` blocks; descend so those paragraphs survive.
        if (element.children(BLOCK_CHILDREN_SELECTOR).length > 0) {
          for (const child of node.children) {
            visit(child);
          }
          return;
        }
        drafts.push({
          type: "paragraph",
          role: undefined,
          inlines: walkInlines($, element, {
            scripts: { sup: "keep", sub: "unwrap-output-unchanged" },
          }),
          sourceGroup: nextGroup(),
        });
    }
  };
  for (const node of root.contents().toArray()) {
    visit(node);
  }
  return drafts;
};

/**
 * Whitespace as a browser shows it: the page's source line breaks and tab
 * indents are markup, so every run of them is one space, and none follows a
 * line break. A draft with no text is no block. The editors' summary
 * opens the text, before the court's words: a wholly italic paragraph after
 * the body has started is the court's own emphasis, not apparatus.
 */
const numberedBlocks = (
  drafts: readonly BlockDraft[],
): { blocks: Block[]; sourceGroups: number[] } => {
  const blocks: Block[] = [];
  const sourceGroups: number[] = [];
  let bodyStarted = false;
  for (const candidate of drafts) {
    if (candidate.type === "table") {
      const plainText = candidate.rows
        .map((row) => row.map((cell) => cell.plainText).join("\t"))
        .join("\n");
      bodyStarted = true;
      const position = blocks.length + 1;
      blocks.push({
        id: `b${position}`,
        anchorId: positionalBlockAnchor({ kind: "t", ordinal: position }),
        type: "table",
        rows: candidate.rows,
        plainText,
      });
      sourceGroups.push(candidate.sourceGroup);
      continue;
    }
    const line = normalizeInlineLine(collapseHtmlWhitespace(candidate.inlines));
    if (collapse(line.plainText) === "") {
      continue;
    }
    const headMatter =
      candidate.type === "heading"
        ? candidate.role === "publisher-heading"
        : candidate.role === "apparatus";
    const draft: Exclude<BlockDraft, { type: "table" }> =
      bodyStarted && candidate.type === "paragraph" && headMatter
        ? { ...candidate, role: undefined }
        : candidate;
    bodyStarted ||= !headMatter;
    const position = blocks.length + 1;
    blocks.push(
      draft.type === "heading"
        ? {
            id: `b${position}`,
            anchorId: positionalBlockAnchor({ kind: "h", ordinal: position }),
            type: "heading",
            level: 1,
            role: draft.role,
            inlines: line.inlines,
            plainText: line.plainText,
          }
        : {
            id: `b${position}`,
            anchorId: positionalBlockAnchor({ kind: "p", ordinal: position }),
            type: "paragraph",
            ...(draft.role === undefined ? {} : { role: draft.role }),
            inlines: line.inlines,
            plainText: line.plainText,
          },
    );
    sourceGroups.push(candidate.sourceGroup);
  }
  return { blocks, sourceGroups };
};

const chapterTitle = (value: string) =>
  collapse(value.replaceAll(".", "")).toLocaleLowerCase("cs");

const NUMBERED_SUBSECTION = /^(?<number>[1-9]\d{0,5})\.\s+\p{L}/u;

/**
 * The contents block's span, bounded strictly by the source HTML block that
 * produced it: `<br>` splits inside `<p>OBSAH<br>…</p>` stay one group, and
 * the next source block begins a new group.
 */
const findContentsGroup = (
  blocks: readonly Block[],
  sourceGroups: readonly number[],
): { end: number; text: string } | undefined => {
  for (let start = 0; start < blocks.length;) {
    const group = sourceGroups[start];
    let end = start;
    while (end + 1 < blocks.length && sourceGroups[end + 1] === group) {
      end += 1;
    }
    if (blocks[start]?.type !== "table") {
      const text = blocks
        .slice(start, end + 1)
        .map(({ plainText }) => plainText)
        .join(" ");
      if (/^OBSAH\s+I\./u.test(text)) {
        return { end, text };
      }
    }
    start = end + 1;
  }
  return undefined;
};

/** Both editions print a contents block naming the chapters around the numbered sections. */
const reportEdition = (
  blocks: readonly Block[],
  sourceGroups: readonly number[],
): CzNsReportEdition | undefined => {
  const contents = findContentsGroup(blocks, sourceGroups);
  if (contents === undefined) {
    return undefined;
  }
  const contentsEnd = contents.end;
  const contentsText = contents.text;
  const titles = chapterTitle(contentsText);
  const chapter = (marker: string, after: number) =>
    blocks.findIndex(({ plainText }, index) => {
      if (index <= after || plainText.length > contentsText.length) {
        return false;
      }
      const title = chapterTitle(plainText);
      return title.startsWith(marker) && titles.includes(title);
    });
  const secondChapter = chapter("ii ", contentsEnd);
  const thirdChapter = chapter("iii ", secondChapter);
  if (secondChapter < 0 || thirdChapter <= secondChapter + 1) {
    return undefined;
  }
  const sectionHeadings = (from: number, to: number) =>
    blocks.slice(from, to).flatMap(({ plainText }, offset) => {
      const number = NUMBERED_SUBSECTION.exec(plainText)?.groups?.["number"];
      return number === undefined ? [] : [{ number, index: from + offset }];
    });
  const sections = sectionHeadings(secondChapter + 1, thirdChapter);
  const first = sections.at(0);
  if (
    first?.index !== secondChapter + 1 ||
    sections.some(
      (heading, i) =>
        (sections.at(i + 1)?.index ?? thirdChapter) <= heading.index + 1,
    )
  ) {
    return undefined;
  }
  if (sections.length === 1) {
    const label =
      blocks.at(0)?.type === "heading" ? blocks.at(1) : blocks.at(0);
    const number = /^Č\.\s*(?<number>[1-9]\d*)$/u.exec(label?.plainText ?? "")
      ?.groups?.["number"];
    if (number === undefined || label === undefined) {
      return undefined;
    }
    return {
      extent: "section",
      number,
      sectionPart: {
        sectionNumber: parseIntegerToken(first.number, {
          sign: "unsigned",
        }).unwrap(
          "A matched subsection number contains at most six decimal digits",
        ),
        firstBlock: secondChapter + 1,
        afterLastBlock: thirdChapter,
        collectionLabel: label.plainText,
      },
    };
  }
  const listed = sectionHeadings(contentsEnd + 1, secondChapter);
  return listed.length > 1 &&
    listed.length === sections.length &&
    listed.every(
      ({ number }, i) =>
        number === String(i + 1) && sections.at(i)?.number === number,
    )
    ? { extent: "complete" }
    : undefined;
};

/**
 * The collection's text of one entry as a document, or a typed failure when
 * nothing in it survived. Text retention is the pipeline's to validate,
 * against the stored page.
 */
export const parseCzNsSbirkaText = (
  textHtml: string,
  identity: CzNsSbirkaDocumentIdentity,
): Result<CzNsSbirkaParsedDocument, CzNsSbirkaParseError> => {
  const $ = load(`<body>${textHtml}</body>`);
  const body = $("body");
  // The cell opens with the page's own heading over the text, kept as the
  // publisher's heading; a cell holding nothing else holds no text.
  const heading = body.children(TEXT_HEADING_SELECTOR).first();
  const headingInlines = walkInlines($, heading, {
    scripts: {
      sup: "unwrap-output-unchanged",
      sub: "unwrap-output-unchanged",
    },
  });
  heading.remove();
  const drafts = textDrafts($, body);
  if (
    !drafts.some((draft) =>
      draft.type === "table"
        ? true
        : collapse(normalizeInlineLine(draft.inlines).plainText) !== "",
    )
  ) {
    return Result.err(
      new CzNsSbirkaParseError({
        message: `Collection entry ${identity.postId} holds no text`,
      }),
    );
  }
  // Recent entries number their paragraphs ("1. Žalobou …"); the number
  // moves onto the block where the paragraphs read as one numbering.
  const printed = numberedBlocks([
    {
      type: "heading",
      role: "publisher-heading",
      inlines: headingInlines,
      sourceGroup: 0,
    },
    ...drafts,
  ]);
  const blocks = courtParagraphNumbers(printed.blocks, {
    parser: "cz-ns-sbirka",
    caseNumber: identity.caseNumber,
    url: identity.sourceUrl,
  });
  return Result.ok({
    reportEdition: reportEdition(printed.blocks, printed.sourceGroups),
    documentAst: {
      version: 1,
      source: {
        system: SOURCE_SYSTEM,
        documentId: identity.postId,
        webUrl: identity.sourceUrl,
        printUrl: "",
      },
      metadata: {
        caseNumber: identity.caseNumber,
        ecli: identity.ecli ?? null,
        court: identity.court,
        decisionDate: identity.decisionDate ?? null,
        decisionType: identity.decisionType ?? null,
        keywords: [...identity.keywords],
        statutes: [...identity.statutes],
      },
      blocks,
    },
    fulltext: blocks.map((block) => block.plainText).join("\n\n"),
    sections: blocks.some((block) => block.type === "heading")
      ? sectionsFromAst(blocks)
      : undefined,
  });
};
