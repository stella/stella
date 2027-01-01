// parser-output-unchanged: explicit script policies preserve the existing treatment of both HTML tags.
// parser-output-unchanged: Mixed tracking and hard gaps reproduce every recorded ruling and instruction.
// parser-output-unchanged: read the same ordered chunks by index without allocating iterator pairs.
// parser-output-unchanged: uses parseIntegerToken/parseDecimalToken from @stll/agent-input/numeric-token; parsed values unchanged.
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: inline lists are appended through pushEach instead of spread into push; same inlines, same order.
// parser-output-unchanged: imports moved to @stll/case-law-parsers; runtime behavior unchanged.
// parser-output-unchanged: parser primitives moved to @stll/legal-ast without behavior changes.
// parser-output-unchanged: HTML loads through @stll/html, which reproduces cheerio.load output; parsed content is unchanged.
// parser-output-unchanged: The retention check moved to the pipeline; dropping the parser's own validation call leaves its blocks and fulltext unchanged.
// parser-output-unchanged: AST validation reuses the unmodified parsed document; diagnostics and stored parser output remain unchanged.
/**
 * Czech Supreme Administrative Court (NSS) HTML parser.
 *
 * Converts Aspose.Words HTML from vyhledavac.nssoud.cz
 * /DokumentOriginal/Html/{id} into a canonical DocumentAst.
 *
 * The HTML uses <p> elements with inline styles for alignment
 * and <span> elements with font-weight/font-style for emphasis.
 * Paragraph numbers appear as [N] at the start of paragraphs.
 *
 * Structure:
 *   case number + "pokračování"
 *   [OBRÁZEK] / ČESKÁ REPUBLIKA
 *   ROZSUDEK / USNESENÍ + JMÉNEM REPUBLIKY
 *   intro paragraph ("Nejvyšší správní soud rozhodl...")
 *   takto:
 *   I. / II. / III. ... (ruling items)
 *   Odůvodnění:
 *   I. Section heading / II. Section heading ...
 *   [1] ... [2] ... (numbered paragraphs)
 *   Poučení:
 *   V Brně dne ...
 *   Judge name + title
 */

import { Result } from "better-result";

import {
  parseDecimalToken,
  parseIntegerToken,
} from "@stll/agent-input/numeric-token";
import { courtParagraphNumbers } from "@stll/case-law-parsers/court-paragraph-numbers";
import {
  inlineStyleDeclaresProperty,
  inlineStyleValue,
} from "@stll/case-law-parsers/inline-style";
import { unwrapDanglingLinks } from "@stll/case-law-parsers/note-call-links";
import {
  inlinesToPlainText,
  isExcludedHtmlTag,
  ownTableRows,
  stripFurniturePrefix,
  visibleHtmlText,
  walkInlines as walkInlinesShared,
} from "@stll/case-law-parsers/shared-inlines";
import { pushEach } from "@stll/collections";
import { load } from "@stll/html";
import type * as cheerio from "@stll/html";
import { isComment, isTag, isText } from "@stll/html/nodes";
import type { AnyNode } from "@stll/html/nodes";
import {
  isHeadingTitleShape,
  labelledHeading,
} from "@stll/legal-ast/case-law-heading";
import { closedQuotationParagraphStarts } from "@stll/legal-ast/closed-quotation-paragraphs";
import { opensWithCourtParagraphMarker } from "@stll/legal-ast/court-paragraph-numbers";
import {
  CZ_CLOSING_RE as CLOSING_RE,
  CZ_JUDGE_TITLE_RE as SIGNATURE_RE,
  CZ_TAKTO,
  CZ_TAKTO_TAIL_RE,
  isCzechSignatoryName,
  isCzechTaktoLine,
} from "@stll/legal-ast/czech-document-roles";
// parser-output-unchanged: imports the document AST from its package owner
// parser-output-unchanged: The output is typed as a decision document AST; the emitted AST is unchanged.
import type {
  Block,
  DecisionDocumentAst,
  Inline,
  ParagraphBlock,
} from "@stll/legal-ast/document-ast";
import { hasInlineChildren } from "@stll/legal-ast/document-ast";
import { normalizeInlineLine } from "@stll/legal-ast/inline-line";
import { withAttestedLetterSpacing } from "@stll/legal-ast/letter-spacing";
import {
  continuesAcrossPageBreak,
  CZ_RUNNING_HEADER_SOURCE,
  withoutSoftHyphens,
} from "@stll/legal-ast/page-furniture";
import { BRACKET_PARAGRAPH_MARKER_RE } from "@stll/legal-ast/printed-paragraph-labels";
import {
  type OpinionHeadingKind,
  separateOpinionHeading,
  separateOpinionHeadingEndsAsSentence,
} from "@stll/legal-ast/separate-opinion-heading";
import {
  collapsePrintedSpacing,
  isLetterSpacedEmphasis,
  normalizeUnicode,
} from "@stll/text-normalize";

// ── Public API ─────────────────────────────────────────────

export type ParseNssDecisionInput = {
  caseNumber: string;
  ecli: string | undefined;
  court: string;
  decisionDate: string | undefined;
  decisionType: string | undefined;
  sourceUrl: string | undefined;
  /** Rich HTML from /DokumentOriginal/Html/{id}. */
  html: string;
  /** Structured metadata from the detail page. */
  detailMetadata: Record<string, unknown>;
};

type ParseNssDecisionOutput = {
  documentAst: DecisionDocumentAst;
  fulltext: string;
};

export const parseNssDecisionHtml = (
  input: ParseNssDecisionInput,
): ParseNssDecisionOutput => {
  const $ = load(input.html);
  const chunks = extractChunks($);
  const blocks = courtParagraphNumbers(
    withAttestedLetterSpacing(classifyChunks(chunks)),
    {
      parser: "cz-nss",
      caseNumber: input.caseNumber,
      url: input.sourceUrl,
    },
  );
  // A backlink from a note to its call, or a reference to a word
  // processor's bookmark, points inside a sentence, not at a block.
  unwrapDanglingLinks(blocks);

  const fulltext = blocks
    .flatMap((b) => (b.plainText ? [b.plainText] : []))
    .join("\n\n");

  const ast: DecisionDocumentAst = {
    version: 1,
    source: {
      system: "nssoud.cz",
      documentId: input.caseNumber,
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
    blocks,
  };

  return { documentAst: ast, fulltext };
};

// ── Inline walking ─────────────────────────────────────────

/**
 * Walk a cheerio element tree and produce Inline nodes.
 * Handles the Aspose.Words span-based markup where bold/italic
 * are expressed via inline styles rather than semantic tags.
 */
const walkInlines = (
  $: cheerio.CheerioAPI,
  el: cheerio.Cheerio<AnyNode>,
): Inline[] =>
  walkInlinesShared($, el, {
    scripts: {
      sup: "unwrap-output-unchanged",
      sub: "unwrap-output-unchanged",
    },
    parseImgAlt: true,
    parseSpanStyle: true,
  });

// ── Chunk extraction ───────────────────────────────────────

type PChunk = {
  inlines: Inline[];
  plainText: string;
  centered: boolean;
  bold: boolean;
  letterSpacing: boolean;
  fontSize: number;
  paragraphLayout: "first-line" | "continuation" | "unknown";
  footnote: { anchorId: string; label: string } | null;
} & (
  | { kind: "paragraph" | "table-row"; listItemIndex: null; decimalList: false }
  | {
      kind: "list-item";
      /** The index of an ordered item; null for a bullet. */
      listItemIndex: number | null;
      /** Whether its list prints Arabic numerals. */
      decimalList: boolean;
    }
);

const FOOTNOTE_CONTAINER_SELECTOR = "div[id^='_ftn']";
const FOOTNOTE_ID_RE = /^_ftn(?<label>\d+)$/u;

const footnoteOf = (el: cheerio.Cheerio<AnyNode>): PChunk["footnote"] => {
  const container = el.closest(FOOTNOTE_CONTAINER_SELECTOR).first();
  const id = container.attr("id");
  const label =
    id === undefined ? undefined : FOOTNOTE_ID_RE.exec(id)?.groups?.["label"];

  return id === undefined || label === undefined
    ? null
    : { anchorId: id, label };
};

const SINGLE_LETTER_RE = /^\p{L}$/u;

type SpacedBoldRun = {
  children: Inline[];
  endIndex: number;
};

/**
 * Applied to whitespace-only text, this matches every character HTML
 * collapses: U+00A0 is the one it renders at its written width.
 */
const COLLAPSIBLE_WHITESPACE_RE = /[^\u00a0]/gu;

/**
 * Carry the part of a stepped-over whitespace node that belongs to the
 * gap between two letters. Only the non-breaking spaces count: HTML
 * collapses ordinary whitespace, so the newline and indentation a
 * pretty-printed export puts between two wrappers paint nothing and must
 * not widen a letter separator into a word boundary. Whatever survives is
 * appended as a fresh node, because the caller merges text nodes by
 * mutating them in place.
 */
const appendNonCollapsibleGap = (step: Inline[], text: string): void => {
  const gap = text.replace(COLLAPSIBLE_WHITESPACE_RE, "");
  if (gap.length > 0) {
    step.push({ type: "text", text: gap });
  }
};

const collectSpacedBoldRun = (
  source: readonly Inline[],
  startIndex: number,
): SpacedBoldRun | null => {
  const first = source.at(startIndex);
  if (first?.type !== "bold") {
    return null;
  }

  const firstText = inlinesToPlainText(first.children).replace(/\s/gu, " ");
  if (!SINGLE_LETTER_RE.test(firstText.trim())) {
    return null;
  }

  const children = [...first.children];
  let endIndex = startIndex;

  while (endIndex + 1 < source.length) {
    const step: Inline[] = [];
    let separatorIndex = endIndex + 1;
    const gapBeforeSeparator = source.at(separatorIndex);
    if (
      gapBeforeSeparator?.type === "text" &&
      gapBeforeSeparator.text.trim().length === 0
    ) {
      appendNonCollapsibleGap(step, gapBeforeSeparator.text);
      separatorIndex += 1;
    }

    const separator = source.at(separatorIndex);
    if (
      separator?.type !== "bold" ||
      inlinesToPlainText(separator.children).trim().length !== 0
    ) {
      break;
    }
    pushEach(step, separator.children);

    let letterIndex = separatorIndex + 1;
    const gapBeforeLetter = source.at(letterIndex);
    if (
      gapBeforeLetter?.type === "text" &&
      gapBeforeLetter.text.trim().length === 0
    ) {
      appendNonCollapsibleGap(step, gapBeforeLetter.text);
      letterIndex += 1;
    }

    const letter = source.at(letterIndex);
    if (letter?.type !== "bold") {
      break;
    }
    const letterText = inlinesToPlainText(letter.children).replace(/\s/gu, " ");
    if (!SINGLE_LETTER_RE.test(letterText.trim())) {
      break;
    }

    pushEach(children, step);
    pushEach(children, letter.children);
    endIndex = letterIndex;
  }

  if (endIndex === startIndex) {
    return null;
  }

  const text = inlinesToPlainText(children).replace(/\s/gu, " ").trim();
  return isLetterSpacedEmphasis(text) ? { children, endIndex } : null;
};

/**
 * Aspose expresses letter-spacing as one emphasized node per letter. Merge
 * identical wrappers first, ignoring indentation between single-letter
 * wrappers only when their complete run proves the pattern. Then recover word
 * boundaries: one source space joins letters, while two or more source spaces
 * separate words.
 */
const normalizeNssInlines = (
  source: Inline[],
  spacedEmphasis = false,
): Inline[] => {
  const merged: Inline[] = [];

  for (let index = 0; index < source.length; index++) {
    const node = source[index];
    if (node === undefined) {
      continue;
    }

    const previous = merged.at(-1);
    const spacedBoldRun = collectSpacedBoldRun(source, index);
    if (spacedBoldRun !== null) {
      // The run goes on the bold it follows, like any adjacent bold: a word
      // whose first letter has a wrapper of its own ("P ", then "o u č e n
      // í :") is still one spaced word.
      if (previous?.type === "bold") {
        pushEach(previous.children, spacedBoldRun.children);
      } else {
        merged.push({ type: "bold", children: spacedBoldRun.children });
      }
      index = spacedBoldRun.endIndex;
      continue;
    }

    // Aspose also encodes each tracking space as a separate span.
    // Preserve the count when adjacent spans form a word boundary.
    if (node.type === "text" && node.text === "\u00a0") {
      node.text = " ";
    }
    if (node.type === "text" && previous?.type === "text") {
      previous.text += node.text;
      continue;
    }
    if (node.type === "bold" && previous?.type === "bold") {
      pushEach(previous.children, node.children);
      continue;
    }
    if (node.type === "italic" && previous?.type === "italic") {
      pushEach(previous.children, node.children);
      continue;
    }
    if (
      node.type === "link" &&
      previous?.type === "link" &&
      previous.href === node.href
    ) {
      pushEach(previous.children, node.children);
      continue;
    }
    merged.push(node);
  }

  const normalized = merged.map((node): Inline => {
    if (node.type === "line-break") {
      return node;
    }
    if (node.type === "text") {
      const printed = withoutSoftHyphens(node.text);
      // Aspose mixes ordinary and nonbreaking tracking in a bold heading.
      // Only the source markup can identify that treatment independently.
      const emphasis = spacedEmphasis && isLetterSpacedEmphasis(printed);
      const whitespaceNormalized = printed.replace(
        emphasis ? /\s/gu : /[^\S\u00a0]/gu,
        " ",
      );
      // A bold node set wholly in spaced letters is emphasis however short
      // its words: every run in it is a spaced word. The gap around a spaced
      // word is the word boundary: "n e j s o u" and the spaces after it
      // read as "nejsou ", not "nejsou".
      const text = collapsePrintedSpacing(whitespaceNormalized, {
        emphasis,
      });
      return node.anonymized === true
        ? { type: "text", text, anonymized: true }
        : { type: "text", text };
    }
    if (node.type === "bold") {
      return {
        type: "bold",
        children: normalizeNssInlines(node.children, true),
      };
    }
    if (node.type === "italic") {
      return {
        type: "italic",
        children: normalizeNssInlines(node.children, spacedEmphasis),
      };
    }
    if (node.type === "link") {
      return {
        type: "link",
        href: node.href,
        children: normalizeNssInlines(node.children, spacedEmphasis),
      };
    }
    return node;
  });

  // A spaced word keeps the gap after it, so a text that follows with a gap
  // of its own would double it.
  for (const [index, node] of normalized.entries()) {
    const before = normalized[index - 1];
    if (
      node.type === "text" &&
      before !== undefined &&
      inlinesToPlainText([before]).endsWith(" ")
    ) {
      node.text = node.text.replace(/^ +/u, "");
    }
  }
  return normalized;
};

/** Convert a 1-based index to a Roman numeral. */
const toRoman = (n: number): string => {
  const vals = [10, 9, 5, 4, 1] as const;
  const syms = ["X", "IX", "V", "IV", "I"] as const;
  let result = "";
  let remaining = n;
  for (let i = 0; i < vals.length; i++) {
    const value = vals.at(i);
    const symbol = syms.at(i);
    if (value === undefined || symbol === undefined) {
      continue;
    }
    while (remaining >= value) {
      result += symbol;
      remaining -= value;
    }
  }
  return result;
};

const TEXT_ALIGN_VALUES: ReadonlySet<string> = new Set([
  "left",
  "right",
  "center",
  "justify",
  "start",
  "end",
]);

/** The alignment an element's own style gives it, read as the cascade reads it. */
const textAlignOf = (node: AnyNode | undefined): string | undefined =>
  node !== undefined && isTag(node)
    ? inlineStyleValue(node, (property, value) =>
        property === "text-align" && TEXT_ALIGN_VALUES.has(value)
          ? { value }
          : undefined,
      )?.value
    : undefined;

const styleCentres = (node: AnyNode | undefined): boolean =>
  textAlignOf(node) === "center";

/**
 * How a paragraph's first line sits: indented, or flush and justified as a
 * paragraph continued from the previous page. An indent this reader cannot
 * measure (`1em`) leaves the layout unknown.
 */
const paragraphLayoutOf = (
  node: AnyNode | undefined,
): PChunk["paragraphLayout"] => {
  const indent =
    node !== undefined && isTag(node)
      ? inlineStyleValue(node, (property, value) => {
          if (property !== "text-indent") {
            return undefined;
          }
          const points = parseDecimalToken(
            value.endsWith("pt") ? value.slice(0, -2) : value,
          );
          return { value: Result.isOk(points) ? points.value : null };
        })
      : undefined;
  if (indent !== undefined && indent.value !== null && indent.value > 0) {
    return "first-line";
  }
  const unindented = indent === undefined || indent.value === 0;
  return unindented && textAlignOf(node) === "justify"
    ? "continuation"
    : "unknown";
};

const FONT_WEIGHT_KEYWORD_RE = /^(?:normal|bold|bolder|lighter)$/u;
const NUMERIC_FONT_WEIGHT_RE = /^\d{1,4}$/u;
const BOLD_WEIGHT = 600;
/** CSS rejects a numeric weight outside 1–1000; the earlier one stays. */
const MAX_FONT_WEIGHT = 1000;

const fontWeightBoldness = (value: string): boolean | undefined => {
  if (FONT_WEIGHT_KEYWORD_RE.test(value)) {
    return value === "bold" || value === "bolder";
  }
  if (!NUMERIC_FONT_WEIGHT_RE.test(value)) {
    return undefined;
  }
  const weight = parseDecimalToken(value).unwrapOr(0);
  return weight >= 1 && weight <= MAX_FONT_WEIGHT
    ? weight >= BOLD_WEIGHT
    : undefined;
};

/**
 * Whether an element's own style sets it bold (`true`) or not (`false`), read
 * as the cascade reads it; `undefined` when it declares no weight.
 */
const ownBoldness = (node: AnyNode | undefined): boolean | undefined =>
  node !== undefined && isTag(node)
    ? inlineStyleValue(node, (property, value) => {
        if (property !== "font-weight") {
          return undefined;
        }
        const bold = fontWeightBoldness(value);
        return bold === undefined ? undefined : { value: bold };
      })?.value
    : undefined;

/** Elements a browser sets bold by default. */
const BOLD_TAGS: ReadonlySet<string> = new Set(["b", "strong"]);

const SOFT_HYPHEN_OR_SPACE = /[\s\u00ad]/gu;

/** A block reads as bold when nearly all of its text is set bold. */
const BOLD_SHARE = 0.7;

const NON_SPACE = /\S/gu;

/**
 * How many visible non-space characters of a block are set bold: each text
 * takes the weight of its nearest element that declares one, as CSS inherits
 * it, so normal text inside a bold span is not counted.
 */
const boldCharacterCount = (root: AnyNode | undefined): number => {
  let count = 0;
  const visit = (node: AnyNode, bold: boolean): void => {
    if (isText(node)) {
      // `plainText` drops soft hyphens, so the count does too.
      count += bold ? node.data.replaceAll(SOFT_HYPHEN_OR_SPACE, "").length : 0;
      return;
    }
    if (!isTag(node) || isExcludedHtmlTag(node.name)) {
      return;
    }
    const weight = ownBoldness(node) ?? (BOLD_TAGS.has(node.name) || bold);
    for (const child of node.children) {
      visit(child, weight);
    }
  };
  if (root !== undefined) {
    visit(root, false);
  }
  return count;
};

/**
 * Whether nearly all of a block's visible text is set bold. `plainText` is
 * trimmed and non-empty, so it holds a non-space character and a bold block
 * holds at least one bold character.
 */
const mostlyBold = (node: AnyNode | undefined, plainText: string): boolean =>
  boldCharacterCount(node) >=
  (plainText.match(NON_SPACE)?.length ?? 0) * BOLD_SHARE;

/**
 * One leaf paragraph or <div> as a chunk, its heading cues read from the
 * inline style: centring, font size, a mostly-bold run and letter spacing.
 * `null` when the block has no text.
 */
const styledBlockChunk = (
  $: cheerio.CheerioAPI,
  $el: cheerio.Cheerio<AnyNode>,
): PChunk | null => {
  const style = $el.attr("style") ?? "";
  const inlines = normalizeNssInlines(walkInlines($, $el));
  const plainText = inlinesToPlainText(inlines).trim();
  if (!plainText) {
    return null;
  }

  return {
    inlines,
    plainText,
    centered: styleCentres($el.get(0)),
    bold: mostlyBold($el.get(0), plainText),
    letterSpacing: $el
      .find("span")
      .addBack()
      .toArray()
      .some(
        (el) => isTag(el) && inlineStyleDeclaresProperty(el, "letter-spacing"),
      ),
    fontSize: parseFontSize(style),
    paragraphLayout: paragraphLayoutOf($el.get(0)),
    kind: "paragraph",
    listItemIndex: null,
    decimalList: false,
    footnote: footnoteOf($el),
  };
};

/**
 * Extract content chunks from the HTML body.
 * Handles <p> elements, <ol type="I"><li> ruling items, and
 * <ul><li> bullet lists (Aspose renders enumerations in the
 * reasoning, such as case-file inventories, as unordered lists).
 */
const extractChunks = ($: cheerio.CheerioAPI): PChunk[] => {
  const chunks: PChunk[] = [];

  // Skip the first-page header div (Aspose artifact)
  const body = $("body");
  body
    .find("div")
    .filter((_, el) => inlineStyleDeclaresProperty(el, "-aw-headerfooter-type"))
    .remove();

  const blockSelector =
    "p, ol, ul, table, div, blockquote, h1, h2, h3, h4, h5, h6";
  const visitContents = ($container: cheerio.Cheerio<AnyNode>): void => {
    let run: AnyNode[] = [];
    const flush = (): void => {
      if (run.length === 0) {
        return;
      }
      const $run = $("<div></div>").append($(run).clone());
      const chunk = styledBlockChunk($, $run);
      if (chunk !== null) {
        chunks.push(chunk);
      }
      run = [];
    };
    $container.contents().each((_, child) => {
      const $child = $(child);
      if ($child.is(blockSelector) || $child.find(blockSelector).length > 0) {
        flush();
        visit(child);
        return;
      }
      run.push(child);
    });
    flush();
  };

  const visit = (el: AnyNode): void => {
    if (isComment(el)) {
      return;
    }
    const $el = $(el);
    const tag = "tagName" in el ? el.tagName.toLowerCase() : "";
    if (isExcludedHtmlTag(tag)) {
      return;
    }
    if (
      tag === "body" ||
      (tag &&
        $el.find(blockSelector).length > 0 &&
        tag !== "table" &&
        tag !== "ol" &&
        tag !== "ul")
    ) {
      visitContents($el);
      return;
    }
    if (isText(el)) {
      const plainText = el.data.trim();
      if (plainText) {
        chunks.push({
          inlines: [{ type: "text", text: plainText }],
          plainText,
          centered: false,
          bold: false,
          letterSpacing: false,
          fontSize: 12,
          paragraphLayout: "unknown",
          kind: "paragraph",
          listItemIndex: null,
          decimalList: false,
          footnote: null,
        });
      }
      return;
    }

    if (tag === "table") {
      $el.children("caption").each((_caption, caption) => {
        const chunk = styledBlockChunk($, $(caption));
        if (chunk !== null) {
          chunks.push(chunk);
        }
      });
      // A table whose every row is one cell lays the page out rather than
      // tabulating anything: some courts set the whole reasoning in one.
      // Its cells are read as the body is, paragraph by paragraph.
      const rows = ownTableRows($el);
      if (
        rows.length > 0 &&
        rows.toArray().every((row) => $(row).children("td, th").length === 1)
      ) {
        rows.each((_tr, trEl) => {
          visitContents($(trEl).children("td, th").first());
        });
        return;
      }
      // Extract each row as a paragraph. Cell values are
      // joined with " | " to preserve tabular structure
      // in plain text (e.g., cost breakdowns, fee summaries).
      rows.each((_tr, trEl) => {
        const cells: string[] = [];
        const cellInlines: Inline[] = [];

        $(trEl)
          .children("td, th")
          .each((_td, tdEl) => {
            const cellText = tableCellText($(tdEl));
            if (cellText) {
              cells.push(cellText);
              if (cellInlines.length > 0) {
                cellInlines.push({
                  type: "text",
                  text: " | ",
                });
              }
              cellInlines.push({
                type: "text",
                text: cellText,
              });
            }
          });

        const plainText = cells.join(" | ");
        if (!plainText) {
          return;
        }

        chunks.push({
          inlines: cellInlines,
          plainText,
          centered: false,
          bold: false,
          letterSpacing: false,
          fontSize: 12,
          paragraphLayout: "unknown",
          kind: "table-row",
          listItemIndex: null,
          decimalList: false,
          footnote: footnoteOf($el),
        });
      });
      return;
    }

    if (tag === "ol" || tag === "ul") {
      // Ruling items: <ol type="I"><li>... Bulleted <ul> items
      // carry no number, so they stay unnumbered chunks rather
      // than acquiring a Roman prefix the document never had.
      const ordered = tag === "ol";
      const decimalList = ordered && ($el.attr("type") ?? "1") === "1";
      const startAttr = $el.attr("start");
      let listStart = startAttr
        ? parseIntegerToken(startAttr.trim()).unwrapOr(1)
        : 1;

      $el.contents().each((_li, liEl) => {
        if (!("tagName" in liEl) || liEl.tagName.toLowerCase() !== "li") {
          visit(liEl);
          return;
        }
        const $li = $(liEl);
        const inlines = normalizeNssInlines(walkInlines($, $li));
        const plainText = inlinesToPlainText(inlines).trim();

        if (!plainText) {
          listStart++;
          return;
        }

        // A centred bold item is the court's numbered section heading.
        chunks.push({
          inlines,
          plainText,
          centered: styleCentres(liEl),
          bold: mostlyBold(liEl, plainText),
          letterSpacing: false,
          fontSize: 12,
          paragraphLayout: "unknown",
          kind: "list-item",
          listItemIndex: ordered ? listStart : null,
          decimalList,
          footnote: footnoteOf($li),
        });
        listStart++;
      });
      return;
    }

    // Regular <p>
    const chunk = styledBlockChunk($, $el);
    if (chunk !== null) {
      chunks.push(chunk);
    }
  };
  visitContents(body);

  return chunks;
};

const CELL_BLOCK_SELECTOR = "p, div, li, br, h1, h2, h3, h4, h5, h6";

/**
 * The text of one table cell. The paragraphs a cell holds ("U. H.",
 * "doručovací adresa X") are words apart, as the page shows them, not run
 * together.
 */
const tableCellText = ($cell: cheerio.Cheerio<AnyNode>): string => {
  const $copy = $cell.clone();
  $copy.find(CELL_BLOCK_SELECTOR).after(" ");
  return withoutSoftHyphens(visibleHtmlText($copy))
    .replace(/\s+/gu, " ")
    .trim();
};

const parseFontSize = (style: string): number => {
  const match = /font-size:\s*(?<size>\d+)pt/u.exec(style);
  return match ? parseIntegerToken(match.groups?.["size"]).unwrapOr(12) : 12;
};

// ── Patterns ───────────────────────────────────────────────

/**
 * Page furniture Aspose repeats at the top of every page: image placeholders
 * for the court emblem, then the running header ("pokračování 2 1 As
 * 23/2012-45", "pokračování -2- 52A 35/2012") on every page after the first.
 *
 * It is often glued to the first paragraph of the page's body rather than set
 * as its own paragraph, so the furniture is peeled off the chunk instead of
 * the chunk being dropped for starting with it. Every part is optional, so an
 * ordinary paragraph matches the empty string and is left alone.
 */
const PAGE_FURNITURE_RE = new RegExp(
  String.raw`^(?:\[OBRÁZEK\]\s*)*(?:${CZ_RUNNING_HEADER_SOURCE})?\s*`,
  "u",
);

/** Decorative lines carrying no content once the furniture is peeled. */
const DECORATIVE_LINE_RE = /^(?:pokračování|ČESKÁ REPUBLIKA)$/u;

type ChunkContent = ReturnType<typeof normalizeInlineLine>;

/**
 * Peel page furniture off a chunk, or report it as wholly decorative.
 *
 * Null means nothing but furniture was in the chunk. Anything else is body
 * text that shared a paragraph with the header, which is the common case: a
 * page opening mid-sentence carries the whole of that page's first paragraph
 * behind the emblem.
 */
const stripPageFurniture = (chunk: PChunk): ChunkContent | null => {
  const text = inlinesToPlainText(chunk.inlines).trimStart();
  const prefix = PAGE_FURNITURE_RE.exec(text)?.at(0) ?? "";
  const image = text.startsWith("[OBRÁZEK]");
  const hasBody = text.slice(prefix.length).trim().length > 0;
  // Without a layout boundary, an apparent header prefix may be ordinary prose.
  if (hasBody && prefix.trim().length > 0 && !image && !prefix.includes("\n")) {
    return normalizeInlineLine(chunk.inlines);
  }
  const normalized = normalizeInlineLine(
    stripFurniturePrefix(chunk.inlines, PAGE_FURNITURE_RE),
  );
  const { plainText } = normalized;

  return plainText && !DECORATIVE_LINE_RE.test(plainText) ? normalized : null;
};

/**
 * Decision titles keyed by their semantic letters. Older Aspose exports split
 * one title across spans and insert ordinary or non-breaking spaces between
 * letters. Comparing the compact form keeps that presentation noise out of
 * the AST while preserving one canonical title for readers and search.
 */
/** The formula beside the title, in the one spelling the AST carries. */
const OPENING_FORMULA = "JMÉNEM REPUBLIKY";

const DECISION_TITLE_BY_COMPACT_TEXT = {
  ROZSUDEK: "ROZSUDEK",
  USNESENÍ: "USNESENÍ",
  JMÉNEMREPUBLIKY: OPENING_FORMULA,
} as const;

type CanonicalDecisionTitle =
  (typeof DECISION_TITLE_BY_COMPACT_TEXT)[keyof typeof DECISION_TITLE_BY_COMPACT_TEXT];

const isDecisionTitleKey = (
  value: string,
): value is keyof typeof DECISION_TITLE_BY_COMPACT_TEXT =>
  value in DECISION_TITLE_BY_COMPACT_TEXT;

const canonicalDecisionTitle = (
  plainText: string,
): CanonicalDecisionTitle | null => {
  const compact = normalizeUnicode(plainText, "NFKC")
    .toLocaleUpperCase("cs-CZ")
    .replace(/\s+/gu, "");

  return isDecisionTitleKey(compact)
    ? DECISION_TITLE_BY_COMPACT_TEXT[compact]
    : null;
};

/** "Odůvodnění:" separator. */
const ODUVODNENI_RE =
  /^(?:O\s*d\s*ů\s*v\s*o\s*d\s*n\s*ě\s*n\s*í|Odůvodnění)\s*(?::\s*)?$/iu;

/** "Poučení:" as standalone or inline prefix. */
const POUCENI_STANDALONE_RE =
  /^(?:P\s*o\s*u\s*č\s*e\s*n\s*í|Poučení)\s*(?::\s*)?$/iu;
const POUCENI_INLINE_RE = /^(?:P\s*o\s*u\s*č\s*e\s*n\s*í|Poučení)\s*:\s*/iu;

/**
 * Ruling item: Roman numeral + period + text.
 * Only matched in the výrok zone (before Odůvodnění).
 */
const RULING_ITEM_RE = /^(?:X{0,3}(?:IX|IV|V?I{0,3}))\.\s+(?:.+)/u;

/**
 * Section heading in Odůvodnění: Roman numeral + title text.
 * May include sub-headings like "III. A", "III. B".
 */
const SECTION_HEADING_RE =
  /^(?:X{0,3}(?:IX|IV|V?I{0,3}))\.\s*(?:[A-Z]\s+)?[A-ZÁČĎÉĚÍŇÓŘŠŤÚŮÝŽ]/u;

/**
 * Subsection heading in Odůvodnění: the section's Roman numeral with an
 * Arabic or a letter subsection, then a capitalised title ("IV.1 Rozhodná
 * právní úprava", "IV. 2. Judikatura", "III. a) Právní názor osmého senátu").
 */
const SUBSECTION_HEADING_RE =
  /^(?=[IVX])(?:X{0,3}(?:IX|IV|V?I{0,3}))\.\s*(?:\d{1,2}\.?|\p{Ll}\))\s*\p{Lu}/u;

/**
 * NSS headings of a separate opinion name the judge, the decision and its
 * docket on one line ("Odlišné stanovisko soudce Petra Mikeše dle § 55a
 * soudního řádu správního k rozhodnutí … ve věci sp. zn. 9 As 264/2020").
 */
const SEPARATE_OPINION_HEADING_MAX_CHARS = 300;

/**
 * The heading of a separate opinion printed after the decision. A title, so
 * it does not end the way a sentence reporting the opinions does
 * ("Odlišná stanoviska k rozsudku … uplatnili soudci …."); it may end on the
 * docket it names ("… č. j. 7 As 155/2015 – 160.").
 */
const separateOpinionHeadingKind = (
  plainText: string,
): OpinionHeadingKind | undefined =>
  separateOpinionHeadingEndsAsSentence(plainText)
    ? undefined
    : separateOpinionHeading(plainText, SEPARATE_OPINION_HEADING_MAX_CHARS)
        ?.kind;

const DOCUMENT_PHASE = {
  PREAMBLE: "preamble",
  HOLDING: "holding",
  REASONING: "reasoning",
  INSTRUCTION: "instruction",
  /** A dissenting opinion, after the decision's closing and signatures. */
  DISSENTING_OPINION: "dissenting-opinion",
  /** A concurring opinion, after the decision's closing and signatures. */
  CONCURRING_OPINION: "concurring-opinion",
} as const;

type DocumentPhase = (typeof DOCUMENT_PHASE)[keyof typeof DOCUMENT_PHASE];

/**
 * The role of an ordinary paragraph by where it stands: the introduction
 * names the court and the parties, a separate opinion is the dissenting
 * judge's. Neither is the court's reasoning, which the court numbers.
 */
const PHASE_PARAGRAPH_ROLE = {
  [DOCUMENT_PHASE.PREAMBLE]: "intro",
  [DOCUMENT_PHASE.HOLDING]: undefined,
  [DOCUMENT_PHASE.REASONING]: undefined,
  [DOCUMENT_PHASE.INSTRUCTION]: undefined,
  [DOCUMENT_PHASE.DISSENTING_OPINION]: "dissent",
  // A concurring judge agrees with the outcome; the opinion is that judge's
  // reasoning, not a dissent.
  [DOCUMENT_PHASE.CONCURRING_OPINION]: "argumentation",
} as const satisfies Record<DocumentPhase, ParagraphBlock["role"]>;

/**
 * Closing line: "V Brně dne ...", "Praha 10. březen 2026",
 * or just "City + date" pattern.
 */
// ── Block classification ───────────────────────────────────

type NamesSignatoryOptions = {
  centered: boolean;
  plainText: string;
  phase: DocumentPhase;
  previous: Block | undefined;
};

/**
 * Whether a short line can be the name a judge signs above the office: set
 * centred like the signature, or a bare name directly under the closing,
 * however the editor indented it. The closing ends the instruction, so a
 * name under it is no longer part of the instruction.
 */
const namesSignatory = ({
  centered,
  plainText,
  phase,
  previous,
}: NamesSignatoryOptions): boolean => {
  const underClosing =
    previous?.type === "paragraph" && previous.role === "closing";
  return (
    (centered || (underClosing && isCzechSignatoryName(plainText))) &&
    plainText.length < 60 &&
    (phase !== DOCUMENT_PHASE.INSTRUCTION || underClosing)
  );
};

const makeAnchorId = (prefix: string, index: number): string =>
  `${prefix}-${index}`;

/** The phases whose ordinary paragraphs are reasoning, the court's or a judge's. */
const REASONING_PHASES: ReadonlySet<DocumentPhase> = new Set([
  DOCUMENT_PHASE.REASONING,
  DOCUMENT_PHASE.DISSENTING_OPINION,
  DOCUMENT_PHASE.CONCURRING_OPINION,
]);

const OPINION_PHASE = {
  dissent: DOCUMENT_PHASE.DISSENTING_OPINION,
  concurring: DOCUMENT_PHASE.CONCURRING_OPINION,
} as const satisfies Record<OpinionHeadingKind, DocumentPhase>;

const HEADING_MAX_CHARS = 120;

/**
 * The level of a heading in the reasoning: a Roman-numbered section (3) or
 * one of its subsections ("IV.1 Rozhodná právní úprava", 4). A subsection
 * is a title, so it never ends the way a sentence does.
 */
const reasoningHeadingLevel = (plainText: string): 3 | 4 | null => {
  if (plainText.length >= HEADING_MAX_CHARS) {
    return null;
  }
  if (SECTION_HEADING_RE.test(plainText)) {
    return 3;
  }
  return SUBSECTION_HEADING_RE.test(plainText) && !plainText.endsWith(".")
    ? 4
    : null;
};

const LETTERED_HEADING_RE = /^\p{Ll}\)\s+(?<title>\p{Lu}[^\n]*)$/u;

const hasOnlyItalicText = (inlines: readonly Inline[]): boolean =>
  inlines.every((inline) => {
    if (inline.type === "italic") {
      return true;
    }
    if (inline.type === "text") {
      return inline.text.trim() === "";
    }
    return !hasInlineChildren(inline) || hasOnlyItalicText(inline.children);
  });

/** The court centres lettered reasoning titles in italics directly above
 * the numbered prose they introduce. */
const isItalicSubheading = (
  chunk: PChunk,
  content: ChunkContent,
  next: PChunk | undefined,
): boolean => {
  if (
    chunk.kind !== "paragraph" ||
    !chunk.centered ||
    content.plainText.length >= HEADING_MAX_CHARS ||
    next?.kind !== "paragraph" ||
    next.footnote !== null ||
    !opensWithCourtParagraphMarker(next.plainText)
  ) {
    return false;
  }
  const title = LETTERED_HEADING_RE.exec(content.plainText)?.groups?.["title"];
  return (
    title !== undefined &&
    isHeadingTitleShape(title) &&
    hasOnlyItalicText(content.inlines)
  );
};

const reasoningHeading = ({
  chunk,
  content,
  next,
  reasoning,
  quoted,
}: {
  chunk: PChunk;
  content: ChunkContent;
  next: PChunk | undefined;
  reasoning: boolean;
  quoted: boolean;
}): { level: 3 | 4; role?: "section-heading" } | null => {
  if (!reasoning) {
    return null;
  }
  const level = reasoningHeadingLevel(content.plainText);
  if (level !== null) {
    return { level };
  }
  return !quoted && isItalicSubheading(chunk, content, next)
    ? { level: 4, role: "section-heading" }
    : null;
};

const phaseRole = (
  phase: DocumentPhase,
): Pick<ParagraphBlock, "role"> | Record<string, never> => {
  const role = PHASE_PARAGRAPH_ROLE[phase];
  return role === undefined ? {} : { role };
};

/**
 * A list item's text with the number Word prints before it: in the
 * reasoning it is the paragraph's number ("1. Napadeným …").
 */
const withListMarker = (
  chunk: PChunk,
  { inlines, plainText }: ChunkContent,
): { inlines: Inline[]; plainText: string } => {
  if (!chunk.decimalList || chunk.listItemIndex === null) {
    return { inlines, plainText };
  }
  const marker = `${String(chunk.listItemIndex)}. `;
  return {
    inlines: [{ type: "text", text: marker }, ...inlines],
    plainText: `${marker}${plainText}`,
  };
};

type CutParagraph = {
  paragraph: ParagraphBlock;
  layout: PChunk["paragraphLayout"];
};

type FinishCutParagraphOptions = {
  cut: CutParagraph | null;
  chunk: PChunk;
  content: ChunkContent;
  afterPageFurniture: boolean;
};

/** Only page furniture or the publisher's continuation layout joins chunks. */
const finishesCutParagraph = ({
  cut,
  chunk,
  content: { inlines, plainText },
  afterPageFurniture,
}: FinishCutParagraphOptions): boolean => {
  if (cut === null || chunk.footnote !== null || chunk.kind !== "paragraph") {
    return false;
  }
  const atPageBoundary =
    (cut.layout === "first-line" && chunk.paragraphLayout === "continuation") ||
    afterPageFurniture ||
    chunk.plainText.startsWith("[OBRÁZEK]") ||
    PAGE_FURNITURE_RE.exec(chunk.plainText)?.groups?.["headerDocket"] !==
      undefined;
  if (
    !atPageBoundary ||
    !continuesAcrossPageBreak(cut.paragraph.plainText, plainText)
  ) {
    return false;
  }
  cut.paragraph.inlines.push({ type: "text", text: " " });
  pushEach(cut.paragraph.inlines, inlines);
  cut.paragraph.plainText = `${cut.paragraph.plainText} ${plainText}`;
  return true;
};

/** An Arabic numeral and a title; Roman section titles have their own reader. */
const ARABIC_LABEL_RE = /^\d/u;

/**
 * A centred bold numbered line after Odůvodnění is the court's numbered
 * section heading (`1. Vymezení věci`), not a numbered paragraph. Word sets
 * it as a list item or, for a section it renumbered by hand, as a paragraph
 * that prints its own numeral.
 */
const numberedSectionHeading = (
  chunk: PChunk,
  content: ChunkContent,
  phase: DocumentPhase,
) => {
  if (!chunk.centered || !chunk.bold || !REASONING_PHASES.has(phase)) {
    return null;
  }
  if (chunk.listItemIndex !== null) {
    return chunk.decimalList
      ? labelledHeading(withListMarker(chunk, content).plainText)
      : null;
  }
  return ARABIC_LABEL_RE.test(content.plainText)
    ? labelledHeading(content.plainText)
    : null;
};

/** How the preamble hands over to the operative part, if this line does. */
const taktoLead = (
  phase: DocumentPhase,
  plainText: string,
): "line" | "tail" | null => {
  if (phase !== DOCUMENT_PHASE.PREAMBLE) {
    return null;
  }
  if (isCzechTaktoLine(plainText)) {
    return "line";
  }
  return CZ_TAKTO_TAIL_RE.test(plainText) ? "tail" : null;
};

/** The title is a heading; the formula is the court's wording under it. */
const decisionTitleBlock = (
  title: CanonicalDecisionTitle,
  id: string,
  index: number,
): Block =>
  title === OPENING_FORMULA
    ? {
        id,
        anchorId: makeAnchorId("p", index),
        type: "paragraph",
        role: "opening-formula",
        inlines: [{ type: "text", text: title }],
        plainText: title,
      }
    : {
        id,
        anchorId: makeAnchorId("h", index),
        type: "heading",
        level: 1,
        role: "decision-title",
        inlines: [{ type: "text", text: title }],
        plainText: title,
      };

const classifyChunks = (chunks: readonly PChunk[]): Block[] => {
  let blockCounter = 0;
  const makeBlockId = (): string => {
    blockCounter += 1;
    return `b${blockCounter}`;
  };
  const blocks: Block[] = [];
  let blockIndex = 0;

  let phase: DocumentPhase = DOCUMENT_PHASE.PREAMBLE;
  const footnoteOccurrences = new Map<string, number>();
  let sawCaseNumber = false;
  let sawTitle = false;
  let sawClosing = false;
  /**
   * The reasoning paragraph just emitted, which the next chunk may finish:
   * a page break cuts a paragraph in two, sometimes behind a running header.
   */
  let cutParagraph: CutParagraph | null = null;
  let afterPageFurniture = false;

  const quotedStarts = closedQuotationParagraphStarts(
    chunks.map(({ plainText }) => plainText),
    new Set(),
  );
  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
    const chunk = chunks[chunkIndex];
    if (chunk === undefined) {
      continue;
    }
    const { centered, bold, letterSpacing: _letterSpacing } = chunk;

    const content = stripPageFurniture(chunk);
    if (content === null) {
      afterPageFurniture = true;
      continue;
    }
    const { plainText, inlines } = content;
    const continuing: CutParagraph | null = cutParagraph;
    cutParagraph = null;
    const continued = finishesCutParagraph({
      cut: continuing,
      chunk,
      content,
      afterPageFurniture,
    });
    afterPageFurniture = false;
    if (continued) {
      cutParagraph = continuing;
      continue;
    }

    if (chunk.footnote !== null) {
      // A footnote the publisher set over several paragraphs arrives as
      // several chunks of one container. Every part keeps the container's
      // id as its `noteId` and repeats the label, so the reader groups
      // them; only the first part owns the container's own anchor, which
      // is what the in-text reference links to.
      const occurrence =
        (footnoteOccurrences.get(chunk.footnote.anchorId) ?? 0) + 1;
      footnoteOccurrences.set(chunk.footnote.anchorId, occurrence);
      blockIndex += 1;
      blocks.push({
        id: makeBlockId(),
        anchorId:
          occurrence === 1
            ? chunk.footnote.anchorId
            : `${chunk.footnote.anchorId}-${occurrence}`,
        type: "paragraph",
        note: {
          type: "footnote",
          label: chunk.footnote.label,
          noteId: chunk.footnote.anchorId,
        },
        inlines,
        plainText,
      });
      continue;
    }

    const decisionTitle = canonicalDecisionTitle(plainText);

    // Case number: first content before the title, centered
    // Case number line (e.g. "2 As 3/2025 - 56")
    if (
      !sawTitle &&
      centered &&
      decisionTitle === null &&
      !sawCaseNumber &&
      /\d/u.test(plainText)
    ) {
      sawCaseNumber = true;
      blockIndex += 1;
      blocks.push({
        id: makeBlockId(),
        anchorId: makeAnchorId("p", blockIndex),
        type: "paragraph",
        role: "case-number",
        inlines,
        plainText,
      });
      continue;
    }

    // Decision title (ROZSUDEK, USNESENÍ) or the formula beneath it
    if (decisionTitle !== null) {
      sawTitle = true;
      blockIndex += 1;
      blocks.push(decisionTitleBlock(decisionTitle, makeBlockId(), blockIndex));
      continue;
    }

    // "takto:" separator (centered, bold, letter-spaced)
    if (taktoLead(phase, plainText) === "line") {
      phase = DOCUMENT_PHASE.HOLDING;
      blockIndex += 1;
      blocks.push({
        id: makeBlockId(),
        anchorId: makeAnchorId("p", blockIndex),
        type: "paragraph",
        role: "intro",
        inlines: [{ type: "text", text: CZ_TAKTO }],
        plainText: CZ_TAKTO,
      });
      continue;
    }

    // Some exports keep the introductory sentence and separator in one
    // paragraph. Preserve that prose as prose, then open the same structural
    // zone for the ordered or unnumbered holdings that follow it.
    if (taktoLead(phase, plainText) === "tail") {
      blockIndex += 1;
      blocks.push({
        id: makeBlockId(),
        anchorId: makeAnchorId("p", blockIndex),
        type: "paragraph",
        role: "intro",
        inlines,
        plainText,
      });
      phase = DOCUMENT_PHASE.HOLDING;
      continue;
    }

    // "Odůvodnění:" separator
    if (!quotedStarts.has(chunkIndex) && ODUVODNENI_RE.test(plainText)) {
      phase = DOCUMENT_PHASE.REASONING;
      blockIndex += 1;
      blocks.push({
        id: makeBlockId(),
        anchorId: makeAnchorId("h", blockIndex),
        type: "heading",
        level: 2,
        role: "section-heading",
        inlines: [{ type: "text", text: "Odůvodnění:" }],
        plainText: "Odůvodnění:",
      });
      continue;
    }

    // "Poučení:" standalone
    if (POUCENI_STANDALONE_RE.test(plainText)) {
      phase = DOCUMENT_PHASE.INSTRUCTION;
      blockIndex += 1;
      blocks.push({
        id: makeBlockId(),
        anchorId: makeAnchorId("h", blockIndex),
        type: "heading",
        level: 2,
        role: "section-heading",
        inlines: [{ type: "text", text: "Poučení:" }],
        plainText: "Poučení:",
      });
      continue;
    }

    // "Poučení:" inline (bold prefix + text in same <p>)
    if (POUCENI_INLINE_RE.test(plainText) && bold) {
      phase = DOCUMENT_PHASE.INSTRUCTION;
      blockIndex += 1;
      blocks.push({
        id: makeBlockId(),
        anchorId: makeAnchorId("h", blockIndex),
        type: "heading",
        level: 2,
        role: "section-heading",
        inlines: [{ type: "text", text: "Poučení:" }],
        plainText: "Poučení:",
      });

      // The rest is the poučení text
      const pouceniMatch = POUCENI_INLINE_RE.exec(plainText);
      if (pouceniMatch) {
        const rest = plainText.slice(pouceniMatch[0].length).trim();
        if (rest) {
          blockIndex += 1;
          blocks.push({
            id: makeBlockId(),
            anchorId: makeAnchorId("p", blockIndex),
            type: "paragraph",
            inlines: [{ type: "text", text: rest }],
            plainText: rest,
          });
        }
      }
      continue;
    }

    // A line the court numbered ("[3] Věc projednal senát …") is body text,
    // never a closing or a signature, however it reads: classifying it away
    // would leave a gap in the court's numbering.
    const courtNumbered = opensWithCourtParagraphMarker(plainText);

    // A separate opinion follows the decision's closing; its paragraphs are
    // the judge's own, numbered from 1 again.
    const opinionKind =
      sawClosing && !quotedStarts.has(chunkIndex)
        ? separateOpinionHeadingKind(plainText)
        : undefined;
    if (opinionKind !== undefined) {
      phase = OPINION_PHASE[opinionKind];
      blockIndex += 1;
      blocks.push({
        id: makeBlockId(),
        anchorId: makeAnchorId("h", blockIndex),
        type: "heading",
        level: 2,
        role: "section-heading",
        inlines,
        plainText,
      });
      continue;
    }

    // Closing: "V Brně dne ..."
    if (
      !courtNumbered &&
      !quotedStarts.has(chunkIndex) &&
      CLOSING_RE.test(plainText)
    ) {
      sawClosing = true;
      blockIndex += 1;
      blocks.push({
        id: makeBlockId(),
        anchorId: makeAnchorId("p", blockIndex),
        type: "paragraph",
        role: "closing",
        inlines,
        plainText,
      });
      continue;
    }

    // Signature: judge title (short, centered lines only)
    if (
      !courtNumbered &&
      SIGNATURE_RE.test(plainText) &&
      plainText.length < 80
    ) {
      blockIndex += 1;
      blocks.push({
        id: makeBlockId(),
        anchorId: makeAnchorId("p", blockIndex),
        type: "paragraph",
        role: "signature",
        inlines,
        plainText,
      });
      continue;
    }

    // Judge name: short text right before the signature line.
    if (
      namesSignatory({
        centered,
        plainText,
        phase,
        previous: blocks.at(-1),
      })
    ) {
      const nextChunk = chunks[chunks.indexOf(chunk) + 1];
      if (nextChunk && SIGNATURE_RE.test(nextChunk.plainText)) {
        blockIndex += 1;
        blocks.push({
          id: makeBlockId(),
          anchorId: makeAnchorId("p", blockIndex),
          type: "paragraph",
          role: "signature",
          inlines,
          plainText,
        });
        continue;
      }
    }

    const sectionHeading = numberedSectionHeading(chunk, content, phase);
    if (sectionHeading !== null) {
      blockIndex += 1;
      blocks.push({
        id: makeBlockId(),
        anchorId: makeAnchorId("h", blockIndex),
        type: "heading",
        level: 3,
        inlines: [{ type: "text", text: sectionHeading.text }],
        plainText: sectionHeading.text,
      });
      continue;
    }

    // <ol> list items: holding paragraphs before Odůvodnění,
    // numbered paragraphs after
    if (chunk.listItemIndex !== null) {
      if (phase === DOCUMENT_PHASE.HOLDING) {
        // Reconstruct the full text with Roman numeral prefix
        const roman = `${toRoman(chunk.listItemIndex)}.`;
        const fullInlines: Inline[] = [
          { type: "text", text: `${roman} ` },
          ...inlines,
        ];
        const fullPlain = `${roman} ${plainText}`;
        blockIndex += 1;
        blocks.push({
          id: makeBlockId(),
          anchorId: makeAnchorId("p", blockIndex),
          type: "paragraph",
          role: "holding",
          inlines: fullInlines,
          plainText: fullPlain,
        });
      } else {
        blockIndex += 1;
        blocks.push({
          id: makeBlockId(),
          anchorId: makeAnchorId("p", blockIndex),
          type: "paragraph",
          ...phaseRole(phase),
          ...withListMarker(chunk, content),
        });
      }
      continue;
    }

    // A numbered paragraph starts reasoning even when the publisher omitted
    // or misspelled its separator. Keep the phase transition durable so later
    // unnumbered reasoning cannot leak back into the holding section.
    if (
      phase === DOCUMENT_PHASE.HOLDING &&
      BRACKET_PARAGRAPH_MARKER_RE.test(plainText)
    ) {
      phase = DOCUMENT_PHASE.REASONING;
    }

    // A single unnumbered výrok is a regular paragraph in Aspose HTML.
    // Its position, between the two structural separators, is definitive.
    if (phase === DOCUMENT_PHASE.HOLDING) {
      blockIndex += 1;
      blocks.push({
        id: makeBlockId(),
        anchorId: makeAnchorId("p", blockIndex),
        type: "paragraph",
        role: "holding",
        inlines,
        plainText,
      });
      continue;
    }

    // Ruling items by text pattern (before Odůvodnění):
    // detected by Roman numeral prefix, emitted as holding
    // paragraphs with the full original text preserved.
    if (phase === DOCUMENT_PHASE.PREAMBLE && RULING_ITEM_RE.test(plainText)) {
      blockIndex += 1;
      blocks.push({
        id: makeBlockId(),
        anchorId: makeAnchorId("p", blockIndex),
        type: "paragraph",
        role: "holding",
        inlines,
        plainText,
      });
      continue;
    }

    const reasoning = REASONING_PHASES.has(phase);

    const heading = reasoningHeading({
      chunk,
      content,
      next: chunks[chunkIndex + 1],
      reasoning,
      quoted: quotedStarts.has(chunkIndex),
    });
    if (heading !== null) {
      blockIndex += 1;
      blocks.push({
        id: makeBlockId(),
        anchorId: makeAnchorId("h", blockIndex),
        type: "heading",
        ...heading,
        inlines,
        plainText,
      });
      continue;
    }

    // A numbered paragraph ("[1] …") stays whole here: whether its marker is
    // the court's numbering is decided over the whole decision, by
    // `courtParagraphNumbers` once every block is classified.
    // Default: paragraph
    blockIndex += 1;
    const paragraph: ParagraphBlock = {
      id: makeBlockId(),
      anchorId: makeAnchorId("p", blockIndex),
      type: "paragraph",
      ...phaseRole(phase),
      inlines,
      plainText,
    };
    blocks.push(paragraph);
    if (reasoning && chunk.kind === "paragraph") {
      cutParagraph = { paragraph, layout: chunk.paragraphLayout };
    }
  }

  return blocks;
};
