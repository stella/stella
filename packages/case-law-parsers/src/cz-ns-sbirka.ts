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
import {
  collapseHtmlWhitespace,
  isHtmlBlock,
} from "@stll/case-law-parsers/html-whitespace";
import { createFractionSpacer } from "@stll/case-law-parsers/mixed-fraction";
// parser-output-unchanged: publisher cells read through the shared break-keeping owner, which yields the text the hand-written copy did.
import { publisherCellText } from "@stll/case-law-parsers/publisher-cell-text";
import { sanitizeUrl } from "@stll/case-law-parsers/sanitize-url";
import {
  appendTextInline,
  isExcludedHtmlTag,
  ownTableRows,
  visibleHtmlText,
  walkInlines,
} from "@stll/case-law-parsers/shared-inlines";
import { pushEach } from "@stll/collections";
import { load } from "@stll/html";
import type * as cheerio from "@stll/html";
import { type AnyNode, type Element, isTag, isText } from "@stll/html/nodes";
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
const OWN_COURT_HOST = "nsoud.cz";

/**
 * Only addresses of the Supreme Court's own site (and in-page/same-site
 * relative targets) survive as clickable links; every other host drops its
 * href while keeping its printed words unchanged.
 */
const ownCollectionHref = (raw: string | undefined): string | undefined => {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  if (trimmed === "" || /\p{Cc}/u.test(trimmed)) {
    return undefined;
  }
  if (
    trimmed.startsWith("#") ||
    (trimmed.startsWith("/") && !trimmed.startsWith("//"))
  ) {
    return trimmed;
  }
  const safe = sanitizeUrl(trimmed);
  if (safe === undefined) {
    return undefined;
  }
  const host = new URL(safe).hostname.toLowerCase();
  return host === OWN_COURT_HOST || host.endsWith(`.${OWN_COURT_HOST}`)
    ? safe
    : undefined;
};

const stripForeignLinks = (inlines: readonly Inline[]): Inline[] =>
  inlines.flatMap((inline): Inline[] => {
    if (inline.type === "link") {
      const children = stripForeignLinks(inline.children);
      const href = ownCollectionHref(inline.href);
      return href === undefined ? children : [{ ...inline, href, children }];
    }
    return hasInlineChildren(inline)
      ? [{ ...inline, children: stripForeignLinks(inline.children) }]
      : [inline];
  });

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
  /**
   * Non-empty unlabelled table rows beyond the first text row (never dropped
   * silently; reported by field-coverage inspection as unmapped fields).
   */
  extraUnlabelledRows: number;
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
  let extraUnlabelledRows = 0;
  // The main table, then the table the page sets below it for the rows it
  // states for some entries only (Anotace, Dotčená rozhodnutí, Ústavní
  // stížnost).
  const rows = [
    ...ownTableRows($("table.content-table").first()).toArray(),
    ...ownTableRows($(".detail-section__hidden table").first()).toArray(),
  ];
  for (const row of rows) {
    const cells = $(row).children("td, th");
    const labelCell = cells.eq(0).clone();
    labelCell.find(".tooltip2").remove();
    const label = collapse(visibleHtmlText(labelCell));
    const valueCell = cells.eq(1);
    const heading = valueCell.children(TEXT_HEADING_SELECTOR);
    if (label === "" && heading.length > 0) {
      if (textHtml === undefined) {
        textHeading = collapse(visibleHtmlText(heading));
        textHtml = valueCell.html() ?? "";
      } else {
        extraUnlabelledRows += 1;
      }
      continue;
    }
    if (label.endsWith(":") && label.length > 1) {
      fields.set(label.slice(0, -1).trimEnd(), cellLines(valueCell));
      continue;
    }
    const rowHasText = cells
      .toArray()
      .some((cell) => collapse(visibleHtmlText($(cell))) !== "");
    if (rowHasText) {
      extraUnlabelledRows += 1;
    }
  }
  const linkOf = (pattern: string): string | undefined =>
    ownCollectionHref($(`a[href*="${pattern}"]`).first().attr("href"));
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
    extraUnlabelledRows,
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
const BODY_INLINE_OPTIONS = {
  scripts: { sup: "keep", sub: "unwrap-output-unchanged" },
} as const;
const LEGACY_CONTAINER_TAGS = new Set([
  "div",
  "section",
  "blockquote",
  "ul",
  "ol",
]);

type InlineMark =
  | { type: "bold" }
  | { type: "italic" }
  | { type: "superscript" }
  | { type: "link"; href: string };

const sameMark = (inline: Inline, mark: InlineMark): boolean =>
  inline.type === mark.type &&
  (mark.type !== "link" ||
    (inline.type === "link" && inline.href === mark.href));

const appendMarkedInline = (
  target: Inline[],
  marks: readonly InlineMark[],
  leaf: Inline,
): void => {
  const [first, ...rest] = marks;
  if (first === undefined) {
    if (leaf.type === "text") {
      appendTextInline(target, leaf.text);
    } else {
      target.push(leaf);
    }
    return;
  }
  const last = target.at(-1);
  if (last !== undefined && hasInlineChildren(last) && sameMark(last, first)) {
    appendMarkedInline(last.children, rest, leaf);
    return;
  }
  const children: Inline[] = [];
  appendMarkedInline(children, rest, leaf);
  if (children.length > 0) {
    target.push(
      first.type === "link"
        ? { type: "link", href: first.href, children }
        : { type: first.type, children },
    );
  }
};

const inlineMarkOf = (
  tag: string,
  element: cheerio.Cheerio<AnyNode>,
  legacyRead: boolean,
): InlineMark | undefined => {
  if (tag === "b" || tag === "strong") {
    return { type: "bold" };
  }
  if (tag === "i" || tag === "em") {
    return { type: "italic" };
  }
  if (tag === "sup") {
    return { type: "superscript" };
  }
  if (tag === "a") {
    const href = legacyRead
      ? element.attr("href")
      : ownCollectionHref(element.attr("href"));
    return href ? { type: "link", href } : undefined;
  }
  return undefined;
};

const hasBlockDescendant = (node: Element): boolean => {
  for (const child of node.children) {
    if (!isTag(child) || isExcludedHtmlTag(child.tagName.toLowerCase())) {
      continue;
    }
    if (isHtmlBlock(child) || hasBlockDescendant(child)) {
      return true;
    }
  }
  return false;
};

const parseSpan = (value: string | undefined): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const parsed = parseIntegerToken(value.trim(), { sign: "unsigned" });
  return Result.isOk(parsed) && parsed.value >= 2 ? parsed.value : undefined;
};

type WalkContext = {
  inCell: boolean;
  marks: readonly InlineMark[];
  paragraphRole: ParagraphRole | undefined;
  preserveLineBreaks: boolean;
};

const readTableCell = (
  $: cheerio.CheerioAPI,
  cell: AnyNode,
  marks: readonly InlineMark[],
): TableCell => {
  const cellDrafts = walkBlocks($, $(cell), {
    inCell: true,
    initialMarks: marks,
  });
  const parts: Inline[][] = [];
  for (const draft of cellDrafts) {
    if (draft.type === "table") {
      continue;
    }
    const normalized = normalizeInlineLine(
      collapseHtmlWhitespace(draft.inlines),
    );
    if (collapse(normalized.plainText) !== "") {
      parts.push(normalized.inlines);
    }
  }
  const combined: Inline[] = [];
  for (const [index, part] of parts.entries()) {
    if (index > 0) {
      combined.push({ type: "line-break" });
    }
    pushEach(combined, part);
  }
  const line = normalizeInlineLine(combined);
  const colSpan = parseSpan($(cell).attr("colspan"));
  const rowSpan = parseSpan($(cell).attr("rowspan"));
  return {
    inlines: line.inlines,
    plainText: line.plainText,
    ...(isTag(cell) && cell.name === "th" ? { header: true as const } : {}),
    ...(colSpan === undefined ? {} : { colSpan }),
    ...(rowSpan === undefined ? {} : { rowSpan }),
  };
};

const readTableRows = (
  $: cheerio.CheerioAPI,
  element: cheerio.Cheerio<AnyNode>,
  marks: readonly InlineMark[],
): TableCell[][] => {
  const rows: TableCell[][] = [];
  for (const row of ownTableRows(element).toArray()) {
    const cells = $(row).children("td, th").toArray();
    if (cells.length === 0) {
      continue;
    }
    rows.push(cells.map((cell) => readTableCell($, cell, marks)));
  }
  return rows;
};

type WalkOptions = {
  inCell: boolean;
  initialMarks: readonly InlineMark[];
  legacyRead?: boolean | undefined;
};

type WalkState = {
  readonly $: cheerio.CheerioAPI;
  readonly inCell: boolean;
  readonly legacyRead: boolean;
  readonly drafts: BlockDraft[];
  groupCounter: number;
  currentGroup: number;
  buffer: Inline[];
  spacer: ReturnType<typeof createFractionSpacer>;
};

const bumpWalkGroup = (state: WalkState): void => {
  state.groupCounter += 1;
  state.currentGroup = state.groupCounter;
};

const pushLegacyWalkDraft = (state: WalkState, inlines: Inline[]): void => {
  state.drafts.push({
    type: "paragraph",
    role: undefined,
    inlines,
    sourceGroup: state.currentGroup,
  });
  bumpWalkGroup(state);
};

const flushWalkBuffer = (
  state: WalkState,
  role: ParagraphRole | undefined,
  asHeading: boolean,
): void => {
  if (state.buffer.length === 0) {
    return;
  }
  const { buffer: inlines } = state;
  state.buffer = [];
  state.spacer = createFractionSpacer();
  if (asHeading) {
    state.drafts.push({
      type: "heading",
      role: "section-heading",
      inlines,
      sourceGroup: state.currentGroup,
    });
    return;
  }
  if (!state.inCell && !state.legacyRead) {
    const plain = collapse(
      normalizeInlineLine(collapseHtmlWhitespace(inlines)).plainText,
    );
    if (COLLECTION_REASONS_HEADING_RE.test(plain)) {
      state.drafts.push({
        type: "heading",
        role: "section-heading",
        inlines,
        sourceGroup: state.currentGroup,
      });
      return;
    }
  }
  state.drafts.push({
    type: "paragraph",
    role,
    inlines,
    sourceGroup: state.currentGroup,
  });
};

/**
 * One walk for blocks at any depth — in body markup, inside inline wrappers,
 * and inside table cells (including nested tables):
 * - block borders always end the current inline run and start a fresh source
 *   group so adjacent blocks never glue words;
 * - inline runs stay one paragraph with their formatting marks (`em`,
 *   `strong`, `sup`, `a`), carrying marks into misnested block descendants;
 * - centred bold `<p>` headings stay one section heading with `<br>` kept;
 * - body `<br>` splits into paragraphs within the same source group, and a
 *   standalone `Z odůvodnění:` / `Z odôvodnenia:` line becomes a heading;
 * - top-level `<table>` emits caption blocks followed by a `TableBlock` whose
 *   cells are read through this same walk (`inCell: true`).
 */
const walkBlocks = (
  $: cheerio.CheerioAPI,
  root: cheerio.Cheerio<AnyNode>,
  options: WalkOptions,
): BlockDraft[] => {
  const state: WalkState = {
    $,
    inCell: options.inCell,
    legacyRead: options.legacyRead === true,
    drafts: [],
    groupCounter: 1,
    currentGroup: 1,
    buffer: [],
    spacer: createFractionSpacer(),
  };

  const visitChildren = (nodes: readonly AnyNode[], ctx: WalkContext): void => {
    for (const child of nodes) {
      visit(child, ctx);
    }
  };

  const visitTable = (
    element: cheerio.Cheerio<AnyNode>,
    ctx: WalkContext,
  ): void => {
    flushWalkBuffer(state, ctx.paragraphRole, false);
    bumpWalkGroup(state);
    if (state.legacyRead) {
      for (const row of ownTableRows(element).toArray()) {
        for (const cell of $(row).children("td, th").toArray()) {
          pushLegacyWalkDraft(
            state,
            walkInlines($, $(cell), BODY_INLINE_OPTIONS),
          );
        }
      }
      return;
    }
    const captionCtx: WalkContext = {
      ...ctx,
      paragraphRole: undefined,
      preserveLineBreaks: false,
    };
    for (const caption of element.children("caption").toArray()) {
      visitChildren(caption.children, captionCtx);
      flushWalkBuffer(state, undefined, false);
      bumpWalkGroup(state);
    }
    const rows = readTableRows($, element, ctx.marks);
    if (
      rows.some((row) => row.some((cell) => collapse(cell.plainText) !== ""))
    ) {
      state.drafts.push({
        type: "table",
        rows,
        sourceGroup: state.currentGroup,
      });
    }
    bumpWalkGroup(state);
  };

  const visitBlockElement = (
    node: Element,
    tag: string,
    element: cheerio.Cheerio<AnyNode>,
    ctx: WalkContext,
  ): void => {
    flushWalkBuffer(state, ctx.paragraphRole, false);
    bumpWalkGroup(state);
    if (
      tag === "p" &&
      !ctx.inCell &&
      (state.legacyRead || !hasBlockDescendant(node))
    ) {
      if (
        CENTRED_STYLE.test(element.attr("style") ?? "") &&
        wholly(element, "strong, b")
      ) {
        visitChildren(node.children, {
          ...ctx,
          paragraphRole: undefined,
          preserveLineBreaks: true,
        });
        flushWalkBuffer(state, undefined, true);
        bumpWalkGroup(state);
        return;
      }
      const role: ParagraphRole | undefined = wholly(element, "em, i")
        ? "apparatus"
        : undefined;
      visitChildren(node.children, {
        ...ctx,
        paragraphRole: role,
        preserveLineBreaks: state.legacyRead,
      });
      flushWalkBuffer(state, role, false);
      bumpWalkGroup(state);
      return;
    }
    visitChildren(node.children, {
      ...ctx,
      paragraphRole: undefined,
      preserveLineBreaks: false,
    });
    flushWalkBuffer(state, undefined, false);
    bumpWalkGroup(state);
  };

  const visit = (node: AnyNode, ctx: WalkContext): void => {
    if (isText(node)) {
      if (state.legacyRead && !ctx.preserveLineBreaks) {
        pushLegacyWalkDraft(state, [{ type: "text", text: node.data }]);
        return;
      }
      if (node.data !== "") {
        state.spacer.follow(node.data);
        appendMarkedInline(state.buffer, ctx.marks, {
          type: "text",
          text: node.data,
        });
      }
      return;
    }
    if (!isTag(node)) {
      return;
    }
    const tag = node.tagName.toLowerCase();
    if (isExcludedHtmlTag(tag)) {
      return;
    }
    if (tag === "hr") {
      flushWalkBuffer(state, ctx.paragraphRole, false);
      bumpWalkGroup(state);
      return;
    }
    if (tag === "br") {
      if (ctx.preserveLineBreaks) {
        appendMarkedInline(state.buffer, ctx.marks, { type: "line-break" });
        state.spacer.follow("\n");
      } else {
        flushWalkBuffer(state, ctx.paragraphRole, false);
      }
      return;
    }
    const element = $(node);
    if (tag === "table" && !ctx.inCell) {
      visitTable(element, ctx);
      return;
    }
    if (
      state.legacyRead &&
      !ctx.preserveLineBreaks &&
      tag !== "p" &&
      !LEGACY_CONTAINER_TAGS.has(tag)
    ) {
      pushLegacyWalkDraft(state, walkInlines($, element, BODY_INLINE_OPTIONS));
      return;
    }
    if (isHtmlBlock(node)) {
      visitBlockElement(node, tag, element, ctx);
      return;
    }
    if (tag !== "sup") {
      const gap = state.spacer.gapBefore(node);
      if (gap !== "") {
        state.spacer.follow(gap);
        appendMarkedInline(state.buffer, ctx.marks, {
          type: "text",
          text: gap,
        });
      }
    }
    const addedMark = inlineMarkOf(tag, element, state.legacyRead);
    visitChildren(
      node.children,
      addedMark === undefined
        ? ctx
        : { ...ctx, marks: [...ctx.marks, addedMark] },
    );
  };

  visitChildren(root.contents().toArray(), {
    inCell: options.inCell,
    marks: options.initialMarks,
    paragraphRole: undefined,
    preserveLineBreaks: false,
  });
  flushWalkBuffer(state, undefined, false);
  return state.drafts;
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

type SourceBlockGroup = {
  readonly type: Block["type"];
  readonly start: number;
  readonly after: number;
  readonly plainText: string;
};

/**
 * Reconstruct source HTML blocks before `<br>` splitting so report-edition
 * structure (contents block, chapters, numbered sections, and label) is read
 * from the same block boundaries regardless of `<br>` line splits.
 */
const groupBlocksBySource = (
  blocks: readonly Block[],
  sourceGroups: readonly number[],
): SourceBlockGroup[] => {
  const groups: SourceBlockGroup[] = [];
  for (let start = 0; start < blocks.length;) {
    const group = sourceGroups[start];
    let after = start + 1;
    while (after < blocks.length && sourceGroups[after] === group) {
      after += 1;
    }
    const first = blocks[start];
    if (first !== undefined) {
      groups.push({
        type: after - start === 1 ? first.type : "paragraph",
        start,
        after,
        plainText: blocks
          .slice(start, after)
          .map(({ plainText }) => plainText)
          .join("\n"),
      });
    }
    start = after;
  }
  return groups;
};

const findContentsGroupIndex = (groups: readonly SourceBlockGroup[]): number =>
  groups.findIndex(
    ({ type, plainText }) =>
      type !== "table" && /^OBSAH\s+I\./u.test(plainText),
  );

/** Both editions print a contents block naming the chapters around the numbered sections. */
const reportEdition = (
  groups: readonly SourceBlockGroup[],
): CzNsReportEdition | undefined => {
  const contentsIndex = findContentsGroupIndex(groups);
  const contents = groups[contentsIndex];
  if (contents === undefined) {
    return undefined;
  }
  const contentsText = contents.plainText;
  const titles = chapterTitle(contentsText);
  const chapter = (marker: string, after: number) =>
    groups.findIndex(({ type, plainText }, index) => {
      if (
        index <= after ||
        type === "table" ||
        plainText.length > contentsText.length
      ) {
        return false;
      }
      const title = chapterTitle(plainText);
      return title.startsWith(marker) && titles.includes(title);
    });
  const secondChapter = chapter("ii ", contentsIndex);
  const thirdChapter = chapter("iii ", secondChapter);
  if (secondChapter < 0 || thirdChapter <= secondChapter + 1) {
    return undefined;
  }
  const sectionHeadings = (from: number, to: number) =>
    groups.slice(from, to).flatMap(({ type, plainText }, offset) => {
      if (type === "table") {
        return [];
      }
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
      groups.at(0)?.type === "heading" ? groups.at(1) : groups.at(0);
    const number = /^Č\.\s*(?<number>[1-9]\d*)$/u.exec(label?.plainText ?? "")
      ?.groups?.["number"];
    const firstSectionGroup = groups.at(secondChapter + 1);
    const thirdChapterGroup = groups.at(thirdChapter);
    if (
      number === undefined ||
      label === undefined ||
      firstSectionGroup === undefined ||
      thirdChapterGroup === undefined
    ) {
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
        firstBlock: firstSectionGroup.start,
        afterLastBlock: thirdChapterGroup.start,
        collectionLabel: label.plainText,
      },
    };
  }
  const listed = sectionHeadings(contentsIndex + 1, secondChapter);
  return listed.length > 1 &&
    listed.length === sections.length &&
    listed.every(
      ({ number }, i) =>
        number === String(i + 1) && sections.at(i)?.number === number,
    )
    ? { extent: "complete" }
    : undefined;
};

export type CzNsSbirkaParseOptions = {
  /**
   * Preserves the pre-split block layout exclusively for read-time fallback on
   * attachments stored without a `document_part` snapshot until backfilled.
   */
  readonly legacyRead?: boolean | undefined;
};

/**
 * The collection's text of one entry as a document, or a typed failure when
 * nothing in it survived. Text retention is the pipeline's to validate,
 * against the stored page.
 */
export const parseCzNsSbirkaText = (
  textHtml: string,
  identity: CzNsSbirkaDocumentIdentity,
  options?: CzNsSbirkaParseOptions,
): Result<CzNsSbirkaParsedDocument, CzNsSbirkaParseError> => {
  const $ = load(`<body>${textHtml}</body>`);
  const body = $("body");
  // The cell opens with the page's own heading over the text, kept as the
  // publisher's heading; a cell holding nothing else holds no text.
  const heading = body.children(TEXT_HEADING_SELECTOR).first();
  const rawHeadingInlines = walkInlines($, heading, {
    scripts: {
      sup: "unwrap-output-unchanged",
      sub: "unwrap-output-unchanged",
    },
  });
  const headingInlines =
    options?.legacyRead === true
      ? rawHeadingInlines
      : stripForeignLinks(rawHeadingInlines);
  heading.remove();
  const drafts = walkBlocks($, body, {
    inCell: false,
    initialMarks: [],
    legacyRead: options?.legacyRead,
  });
  if (
    !drafts.some((draft) =>
      draft.type === "table"
        ? true
        : collapse(
            normalizeInlineLine(collapseHtmlWhitespace(draft.inlines))
              .plainText,
          ) !== "",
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
  // Keep contents-list lines out of paragraph numbering so split OBSAH items
  // retain their printed markers verbatim.
  const printed = numberedBlocks([
    {
      type: "heading",
      role: "publisher-heading",
      inlines: headingInlines,
      sourceGroup: 0,
    },
    ...drafts,
  ]);
  const groups = groupBlocksBySource(printed.blocks, printed.sourceGroups);
  const contentsGroup =
    options?.legacyRead === true
      ? undefined
      : groups[findContentsGroupIndex(groups)];
  const blocksForNumbering =
    contentsGroup === undefined
      ? printed.blocks
      : printed.blocks.map((block, index) =>
          index >= contentsGroup.start &&
          index < contentsGroup.after &&
          block.type === "paragraph"
            ? { ...block, role: "apparatus" as const }
            : block,
        );
  const numbered = courtParagraphNumbers(blocksForNumbering, {
    parser: "cz-ns-sbirka",
    caseNumber: identity.caseNumber,
    url: identity.sourceUrl,
  });
  const blocks =
    contentsGroup === undefined
      ? numbered
      : numbered.map((block, index) =>
          index >= contentsGroup.start && index < contentsGroup.after
            ? (printed.blocks[index] ?? block)
            : block,
        );
  return Result.ok({
    reportEdition: reportEdition(groups),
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
