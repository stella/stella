/**
 * Structured single-post reading for the Czech Supreme Court collection
 * (`sbirka.nsoud.cz`).
 *
 * Used only when `origin/main`'s own reading classifies a post as unclassified
 * (neither a section nor a complete report edition):
 * - centred bold `<p>` or standalone `Z odůvodnění:` / `Z odôvodnenia:` lines
 *   become section headings;
 * - wholly italic opening paragraphs before the body start stay apparatus;
 * - non-heading body paragraphs split on `<br>` and misnested inline wrappers
 *   around block elements are descended into;
 * - `<table>` elements emit structured `TableBlock`s with `<caption>` preserved
 *   before the table;
 * - foreign links drop their `href` while retaining printed text verbatim.
 */
import { Result } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { courtParagraphNumbers } from "@stll/case-law-parsers/court-paragraph-numbers";
import {
  collapseHtmlWhitespace,
  isHtmlBlock,
} from "@stll/case-law-parsers/html-whitespace";
import { createFractionSpacer } from "@stll/case-law-parsers/mixed-fraction";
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
import {
  type Block,
  hasInlineChildren,
  type HeadingRole,
  type Inline,
  type ParagraphRole,
  type TableCell,
} from "@stll/legal-ast/document-ast";
import { normalizeInlineLine } from "@stll/legal-ast/inline-line";
import { sectionsFromAst } from "@stll/legal-ast/sections-from-ast";
import { positionalBlockAnchor } from "@stll/legal-ast/stable-block-anchors";

import type {
  CzNsSbirkaDocumentIdentity,
  CzNsSbirkaParsedDocument,
} from "./cz-ns-sbirka";

const SOURCE_SYSTEM = "sbirka.nsoud.cz";
const OWN_COURT_HOST = "nsoud.cz";
const TEXT_HEADING_SELECTOR = ".detail-section__table-heading";
const CENTRED_STYLE = /text-align:\s*center/iu;
const COLLECTION_REASONS_HEADING_RE = /^z\s+(?:odůvodnění|odôvodnenia)\s*:?$/iu;

const collapse = (text: string): string => text.replace(/\s+/gu, " ").trim();

/**
 * Only addresses of the Supreme Court's own site (and in-page/same-site
 * relative targets) survive as clickable links; every other host drops its
 * href while keeping its printed words unchanged.
 */
export const ownCollectionHref = (
  raw: string | undefined,
): string | undefined => {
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

type StructuredBlockDraft =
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
    const href = ownCollectionHref(element.attr("href"));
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

type WalkOptions = {
  inCell: boolean;
  initialMarks: readonly InlineMark[];
};

type WalkState = {
  readonly $: cheerio.CheerioAPI;
  readonly inCell: boolean;
  readonly drafts: StructuredBlockDraft[];
  groupCounter: number;
  currentGroup: number;
  buffer: Inline[];
  spacer: ReturnType<typeof createFractionSpacer>;
};

const bumpWalkGroup = (state: WalkState): void => {
  state.groupCounter += 1;
  state.currentGroup = state.groupCounter;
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
  if (!state.inCell) {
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

/**
 * One walk for blocks at any depth — in body markup, inside inline wrappers,
 * and inside table cells (including nested tables).
 */
const walkBlocks = (
  $: cheerio.CheerioAPI,
  root: cheerio.Cheerio<AnyNode>,
  options: WalkOptions,
): StructuredBlockDraft[] => {
  const state: WalkState = {
    $,
    inCell: options.inCell,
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
    if (tag === "p" && !ctx.inCell && !hasBlockDescendant(node)) {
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
        preserveLineBreaks: false,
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
    const addedMark = inlineMarkOf(tag, element);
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

const numberedStructuredBlocks = (
  drafts: readonly StructuredBlockDraft[],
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
    const draft: Exclude<StructuredBlockDraft, { type: "table" }> =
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

type SourceBlockGroup = {
  readonly type: Block["type"];
  readonly start: number;
  readonly after: number;
  readonly plainText: string;
};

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

/**
 * Structured single-post reading for entries without a v6 report edition.
 * Returns `null` when nothing readable survives.
 */
export const parseCzNsSbirkaStructuredText = (
  textHtml: string,
  identity: CzNsSbirkaDocumentIdentity,
): CzNsSbirkaParsedDocument | null => {
  const $ = load(`<body>${textHtml}</body>`);
  const body = $("body");
  const heading = body.children(TEXT_HEADING_SELECTOR).first();
  const rawHeadingInlines = walkInlines($, heading, {
    scripts: {
      sup: "unwrap-output-unchanged",
      sub: "unwrap-output-unchanged",
    },
  });
  const headingInlines = stripForeignLinks(rawHeadingInlines);
  heading.remove();
  const drafts = walkBlocks($, body, { inCell: false, initialMarks: [] });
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
    return null;
  }
  // Keep contents-list lines out of paragraph numbering so split OBSAH items
  // retain their printed markers verbatim.
  const printed = numberedStructuredBlocks([
    {
      type: "heading",
      role: "publisher-heading",
      inlines: headingInlines,
      sourceGroup: 0,
    },
    ...drafts,
  ]);
  const groups = groupBlocksBySource(printed.blocks, printed.sourceGroups);
  const contentsGroup = groups[findContentsGroupIndex(groups)];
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
  return {
    reportEdition: undefined,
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
  };
};
