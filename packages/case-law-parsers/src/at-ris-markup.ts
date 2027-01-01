// parser-output-unchanged: [at-courts] blocksTextFidelity keeps the same printed-character comparison for RIS and checks projected plainText already written by withProjectedPlainText.
// parser-output-unchanged: [at-vfgh] blocksTextFidelity keeps the same printed-character comparison for RIS and checks projected plainText already written by withProjectedPlainText.
// parser-output-unchanged: [at-vwgh] blocksTextFidelity keeps the same printed-character comparison for RIS and checks projected plainText already written by withProjectedPlainText.
// parser-output-unchanged: [at-bvwg] blocksTextFidelity keeps the same printed-character comparison for RIS and checks projected plainText already written by withProjectedPlainText.
// parser-output-unchanged: [at-lvwg] blocksTextFidelity keeps the same printed-character comparison for RIS and checks projected plainText already written by withProjectedPlainText.
// parser-output-unchanged: [at-asylgh] blocksTextFidelity keeps the same printed-character comparison for RIS and checks projected plainText already written by withProjectedPlainText.
// parser-output-unchanged: [at-ubas] blocksTextFidelity keeps the same printed-character comparison for RIS and checks projected plainText already written by withProjectedPlainText.
// parser-output-unchanged: [at-uvs] blocksTextFidelity keeps the same printed-character comparison for RIS and checks projected plainText already written by withProjectedPlainText.
// parser-output-unchanged: [at-verg] blocksTextFidelity keeps the same printed-character comparison for RIS and checks projected plainText already written by withProjectedPlainText.
// parser-output-unchanged: [at-umse] blocksTextFidelity keeps the same printed-character comparison for RIS and checks projected plainText already written by withProjectedPlainText.
// parser-output-unchanged: [at-bks] blocksTextFidelity keeps the same printed-character comparison for RIS and checks projected plainText already written by withProjectedPlainText.
// parser-output-unchanged: [at-findok] The fiscal reader uses only the layout and comparison functions, which stay as they are.
// parser-output-unchanged: [at-findok] Margin numbers, list depth, tables, and em handling only affect readRisContent, not compareTextFidelity or normalizeInlineLayout.
// parser-output-unchanged: [at-findok] Zero-height table rows only affect readRisContent, which the fiscal reader does not use.
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: HTML parser bindings come from their package owner; DOM and serialization behavior are unchanged.
/**
 * The element vocabulary of Austria's RIS decision XML, and the one reader
 * of it.
 *
 * RIS spells characters as empty elements (`B<gdash/>VG`, `GmbH <amp/> Co`,
 * `KSV-Rating <lt/> 350`, `1<tab/>Der`), so reading an element's `.text()`
 * drops them silently. Every element the schema prints is listed in
 * {@link RIS_ELEMENTS} with what it contributes, so no element is handled by
 * accident. An element outside the table still contributes its text (a
 * decision missing a paragraph looks complete) and is returned by name, for
 * the caller to report. The retention projection keeps a table of its own on
 * purpose: it is the independent reading this one is checked against.
 */
import { panic } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import type { DecisionTextFidelity } from "@stll/api-contract/case-law-text-field";
import { sanitizeUrl } from "@stll/case-law-parsers/sanitize-url";
import { pushEach } from "@stll/collections";
import { type AnyNode, type Element, isTag, isText } from "@stll/html/nodes";
import type {
  Block,
  Inline,
  ParagraphListDepth,
  TableCell,
} from "@stll/legal-ast/document-ast";
import {
  hasInlineChildren,
  plainTextOf,
  projectPlainText,
} from "@stll/legal-ast/document-ast";
import { flattenInlineText, IMAGE_PLACEHOLDER } from "@stll/legal-ast/inline";
import { rewriteInlineWhitespace } from "@stll/legal-ast/inline-line";
import { readInlineLetterSpacing } from "@stll/legal-ast/letter-spacing";

type RisElementSpec =
  /** Wraps block elements; read child by child. */
  | { type: "container" }
  /** Printed page header or footer: not part of the decision. */
  | { type: "furniture" }
  | { type: "heading" }
  | { type: "paragraph" }
  | { type: "table" }
  /** The publisher's own paragraph separator. */
  | { type: "break" }
  /** A list marker (`1.`, `-`): printed, then a space before the item. */
  | { type: "label" }
  | {
      type: "mark";
      mark: "bold" | "italic" | "underline" | "superscript" | "subscript";
    }
  | { type: "link" }
  /** Typography with no inline of its own; its content is the text. */
  | { type: "transparent" }
  /** An empty element the schema prints as a character. */
  | { type: "character"; text: string }
  | { type: "line-break" }
  /**
   * A picture or another embedded file. Its `src` child is the address of the
   * file, which the decision does not print; the text keeps a marker where
   * the file stands, then whatever else the element holds.
   */
  | { type: "embedded-file" }
  /** An empty marker (a section change, a docket-sheet placeholder). */
  | { type: "empty" };

export const RIS_ELEMENTS = {
  abschnitt: { type: "container" },
  liste: { type: "container" },
  ziffernliste: { type: "container" },
  literaliste: { type: "container" },
  aufzaehlung: { type: "container" },
  strichliste: { type: "container" },
  kzinhalt: { type: "furniture" },
  fzinhalt: { type: "furniture" },
  ueberschrift: { type: "heading" },
  absatz: { type: "paragraph" },
  schluss: { type: "paragraph" },
  listelem: { type: "paragraph" },
  abstand: { type: "break" },
  symbol: { type: "label" },
  b: { type: "mark", mark: "bold" },
  i: { type: "mark", mark: "italic" },
  em: { type: "mark", mark: "italic" },
  u: { type: "mark", mark: "underline" },
  super: { type: "mark", mark: "superscript" },
  sup: { type: "mark", mark: "superscript" },
  sub: { type: "mark", mark: "subscript" },
  table: { type: "table" },
  caption: { type: "paragraph" },
  thead: { type: "container" },
  tbody: { type: "container" },
  tfoot: { type: "container" },
  tr: { type: "container" },
  td: { type: "container" },
  th: { type: "container" },
  link: { type: "link" },
  span: { type: "transparent" },
  feld: { type: "transparent" },
  gs: { type: "transparent" },
  n: { type: "transparent" },
  gldsym: { type: "transparent" },
  gdash: { type: "character", text: "-" },
  amp: { type: "character", text: "&" },
  lt: { type: "character", text: "<" },
  gt: { type: "character", text: ">" },
  tab: { type: "character", text: " " },
  nbsp: { type: "character", text: " " },
  br: { type: "line-break" },
  binary: { type: "embedded-file" },
  aw: { type: "empty" },
  // Where a word may be broken at a line end: prints nothing within a line.
  bdash: { type: "empty" },
  wechsel: { type: "empty" },
} as const;

const RIS_SPECS = new Map<string, RisElementSpec>(Object.entries(RIS_ELEMENTS));

/** An element's spec, `undefined` for a name outside the vocabulary. */
const specOf = (name: string): RisElementSpec | undefined =>
  RIS_SPECS.get(name);

export const isRisElement = (name: string): boolean => RIS_SPECS.has(name);

/** One printed unit of a decision, in document order. */
export type RisItem =
  | { type: "heading"; inlines: Inline[] }
  | {
      type: "paragraph";
      /** `absatz` (a printed line or paragraph), `schluss` or `listelem`. */
      element: "absatz" | "schluss" | "listelem" | "text";
      contentType: string | undefined;
      /** The publisher's layout class; `pre` keeps its lines. */
      layout: string | undefined;
      /** Positive margin number when `<absatz>` opens with `N<tab/>`. */
      marginNumber?: number | undefined;
      /** Nesting depth for `<listelem>` items (1..4). */
      listDepth?: ParagraphListDepth | undefined;
      /** True when emitted from inside a layout table cell. */
      fromTable?: true | undefined;
      inlines: Inline[];
    }
  | {
      type: "table";
      contentType: string | undefined;
      rows: TableCell[][];
    }
  | { type: "break" };

/** An embedded file by the address the document prints for it, if any. */
export type RisEmbeddedFile = { src: string | undefined };

export type RisReading = {
  items: RisItem[];
  /** One entry for each marker in the text, in document order. */
  embeddedFiles: RisEmbeddedFile[];
  /** Element names outside {@link RIS_ELEMENTS}, in first-seen order. */
  unknownElements: string[];
  /** Borderless layout tables read as paragraphs instead of TableBlocks. */
  layoutTables: number;
  zeroHeightRows: ZeroHeightRows;
};

/**
 * Rows the publisher prints with no height. A word processor ends a table with
 * one to set the column widths: `blank` counts those, which are no row of the
 * table. The others stay: `kept` counts the blank ones above the last row, so
 * a cell that runs through one shifts no column, and `printed` the ones that
 * carry text or a picture.
 */
export type ZeroHeightRows = { blank: number; kept: number; printed: number };

const attr = (element: Element, name: string): string | undefined => {
  const value = element.attribs[name];
  return value === undefined || value === "" ? undefined : value;
};

type Reader = {
  unknown: Set<string>;
  embeddedFiles: RisEmbeddedFile[];
  layoutTables: number;
  zeroHeightRows: ZeroHeightRows;
};

/**
 * An embedded file's address and its other children. The address is the first
 * `src` that holds text alone; anything else is read as content, so nothing
 * the element prints is taken for an address. Blank layout alone is no
 * content.
 */
const readEmbeddedFile = (element: Element) => {
  const address = element.children.find(
    (child) =>
      isTag(child) && child.name === "src" && child.children.every(isText),
  );
  const src =
    address !== undefined && isTag(address)
      ? address.children
          .map((child) => (isText(child) ? child.data : ""))
          .join("")
          .trim()
      : "";
  const others = element.children.filter((child) => child !== address);
  return {
    src: src === "" ? undefined : src,
    content: others.every((child) => isText(child) && child.data.trim() === "")
      ? []
      : others,
  };
};

const wrap = (
  mark: Extract<RisElementSpec, { type: "mark" }>["mark"],
  children: Inline[],
): Inline => ({ type: mark, children });

/** Sets a block read within a line apart from what stands beside it. */
const BLOCK_GAP: Inline = { type: "text", text: " " };

const readInlineNodes = (nodes: readonly AnyNode[], reader: Reader): Inline[] =>
  nodes.flatMap((node): Inline[] => {
    if (isText(node)) {
      return node.data === "" ? [] : [{ type: "text", text: node.data }];
    }
    if (!isTag(node)) {
      return [];
    }
    const spec = specOf(node.name);
    if (spec === undefined) {
      reader.unknown.add(node.name);
      return readInlineNodes(node.children, reader);
    }
    switch (spec.type) {
      case "furniture":
      case "empty": {
        return [];
      }
      case "break": {
        return [BLOCK_GAP];
      }
      case "character": {
        return [{ type: "text", text: spec.text }];
      }
      case "line-break": {
        return [{ type: "line-break" }];
      }
      case "embedded-file": {
        const { src, content } = readEmbeddedFile(node);
        reader.embeddedFiles.push({ src });
        return content.length === 0
          ? [IMAGE_PLACEHOLDER]
          : [
              IMAGE_PLACEHOLDER,
              { type: "text", text: " " },
              ...readInlineNodes(content, reader),
            ];
      }
      case "label": {
        return [
          ...readInlineNodes(node.children, reader),
          { type: "text", text: " " },
        ];
      }
      case "mark": {
        return [wrap(spec.mark, readInlineNodes(node.children, reader))];
      }
      case "link": {
        const children = readInlineNodes(node.children, reader);
        const href = sanitizeUrl(attr(node, "href") ?? "");
        return href === undefined || href === ""
          ? children
          : [{ type: "link", href, children }];
      }
      case "container":
      case "heading":
      case "paragraph":
      case "table": {
        return [
          BLOCK_GAP,
          ...readInlineNodes(node.children, reader),
          BLOCK_GAP,
        ];
      }
      case "transparent": {
        return readInlineNodes(node.children, reader);
      }
      default: {
        spec satisfies never;
        return panic("Unhandled RIS element type");
      }
    }
  });

/**
 * Collapse whitespace across the whole inline tree (the XML prints no
 * layout whitespace of its own), trim both ends, and drop empty wrappers,
 * leading, trailing and repeated line breaks. Breaks are judged on the
 * last leaf emitted in reading order, so a wrapper never hides one.
 */
export const normalizeInlineLayout = (inlines: readonly Inline[]): Inline[] => {
  let atStart = true;
  let lastLeaf: "none" | "content" | "line-break" = "none";
  const walk = (nodes: readonly Inline[]): Inline[] => {
    const out: Inline[] = [];
    for (const node of nodes) {
      if (node.type === "text") {
        let text = node.text.replaceAll(/[\s\u00a0]+/gu, " ");
        if (atStart && text.startsWith(" ")) {
          text = text.slice(1);
        }
        if (text === "") {
          continue;
        }
        atStart = text.endsWith(" ");
        lastLeaf = "content";
        out.push({ ...node, text });
        continue;
      }
      if (node.type === "line-break") {
        if (lastLeaf !== "content") {
          continue;
        }
        atStart = true;
        lastLeaf = "line-break";
        out.push(node);
        continue;
      }
      if (hasInlineChildren(node)) {
        const children = walk(node.children);
        if (children.length > 0) {
          out.push({ ...node, children });
        }
        continue;
      }
      lastLeaf = "content";
      out.push(node);
    }
    return out;
  };
  return trimEnd(walk(inlines));
};

const trimEnd = (nodes: Inline[]): Inline[] => {
  const last = nodes.at(-1);
  if (last === undefined) {
    return nodes;
  }
  if (last.type === "line-break") {
    return trimEnd(nodes.slice(0, -1));
  }
  if (last.type === "text") {
    const text = last.text.trimEnd();
    return text === ""
      ? trimEnd(nodes.slice(0, -1))
      : [...nodes.slice(0, -1), { ...last, text }];
  }
  if (hasInlineChildren(last)) {
    const children = trimEnd(last.children);
    return children.length === 0
      ? trimEnd(nodes.slice(0, -1))
      : [...nodes.slice(0, -1), { ...last, children }];
  }
  return nodes;
};

const isWhitespaceText = (node: AnyNode | undefined): boolean =>
  node !== undefined && isText(node) && node.data.trim() === "";

const simpleInlineText = (node: AnyNode): string | undefined => {
  if (isText(node)) {
    return node.data;
  }
  if (!isTag(node)) {
    return undefined;
  }
  const spec = specOf(node.name);
  if (spec?.type !== "transparent" && spec?.type !== "mark") {
    return undefined;
  }
  let text = "";
  for (const child of node.children) {
    const part = simpleInlineText(child);
    if (part === undefined) {
      return undefined;
    }
    text += part;
  }
  return text;
};

const hasVisibleContent = (node: AnyNode): boolean => {
  if (isText(node)) {
    return node.data.trim() !== "";
  }
  if (!isTag(node)) {
    return false;
  }
  const spec = specOf(node.name);
  if (
    spec?.type === "furniture" ||
    spec?.type === "empty" ||
    spec?.type === "line-break" ||
    spec?.type === "break"
  ) {
    return false;
  }
  if (spec?.type === "character") {
    return spec.text.trim() !== "";
  }
  if (spec?.type === "embedded-file") {
    return true;
  }
  return node.children.some((child) => hasVisibleContent(child));
};

/**
 * Leading positive integer immediately followed by `<tab/>` and visible
 * body content inside an `<absatz>` (e.g. VwGH/OLG `1<tab/>Mit dem...`).
 */
const extractTabMarginNumber = (
  children: readonly AnyNode[],
): number | undefined => {
  let index = 0;
  while (index < children.length && isWhitespaceText(children[index])) {
    index += 1;
  }
  const first = children[index];
  if (first === undefined) {
    return undefined;
  }
  const raw = simpleInlineText(first)?.trim();
  if (raw === undefined || !/^[1-9]\d{0,3}$/u.test(raw)) {
    return undefined;
  }
  index += 1;
  while (index < children.length && isWhitespaceText(children[index])) {
    index += 1;
  }
  const sep = children[index];
  if (sep === undefined || !isTag(sep) || sep.name !== "tab") {
    return undefined;
  }
  const hasRest = children
    .slice(index + 1)
    .some((node) => hasVisibleContent(node));
  return hasRest
    ? parseIntegerToken(raw, { sign: "unsigned" }).unwrapOr(undefined)
    : undefined;
};

/** A no-break space with no other white space beside it. */
const LONE_NO_BREAK_SPACE = /(?<!\s)\u00a0(?!\s)/gu;

/**
 * The line with its spaced letters read as words. RIS prints a lone no-break
 * space where others print a plain one, between the letters of a word as well
 * as before a party's initials (`des\u00a0A S A A`), so it is no word gap;
 * two or more are.
 */
const readSpacedLetters = (inlines: readonly Inline[]): Inline[] =>
  readInlineLetterSpacing(
    rewriteInlineWhitespace(inlines, (text) =>
      text.replaceAll(LONE_NO_BREAK_SPACE, " "),
    ),
  );

const pushBlock = (items: RisItem[], item: RisItem): void => {
  if (item.type === "break" || item.type === "table") {
    items.push(item);
    return;
  }
  // Spaced letters first: only the printed gaps tell a letter of a word from
  // the next word (`z u   R e c h t`), and the layout pass evens them out.
  const inlines = normalizeInlineLayout(readSpacedLetters(item.inlines));
  if (inlines.length > 0) {
    items.push({ ...item, inlines });
  }
};

const isBlockElement = (node: AnyNode): boolean => {
  if (!isTag(node)) {
    return false;
  }
  const type = specOf(node.name)?.type;
  return (
    type === "container" ||
    type === "heading" ||
    type === "paragraph" ||
    type === "table" ||
    type === "break"
  );
};

const VISIBLE_BORDER_RE =
  /border(?:-top|-bottom|-left|-right)?:\s*(?:solid|outset|inset|double|ridge|groove|dashed|dotted)/iu;

const collectTableRows = (element: Element): Element[] => {
  const rows: Element[] = [];
  for (const child of element.children) {
    if (!isTag(child)) {
      continue;
    }
    if (child.name === "tr") {
      rows.push(child);
    } else if (
      child.name === "thead" ||
      child.name === "tbody" ||
      child.name === "tfoot"
    ) {
      pushEach(rows, collectTableRows(child));
    }
  }
  return rows;
};

const hasZeroHeight = (row: Element): boolean =>
  attr(row, "height")?.trim() === "0";

const printsNothing = (row: Element, reader: Reader): boolean =>
  nonSpaceChars(
    plainTextOf(
      readInlineNodes(row.children, { ...reader, embeddedFiles: [] }),
    ),
  ) === "";

/** The table's rows, without those that only set the column widths. */
const collectPrintedRows = (table: Element, reader: Reader): Element[] =>
  collectTableRows(table).filter((row, index, rows) => {
    if (!hasZeroHeight(row)) {
      return true;
    }
    if (!printsNothing(row, reader)) {
      reader.zeroHeightRows.printed += 1;
      return true;
    }
    if (index < rows.length - 1) {
      reader.zeroHeightRows.kept += 1;
      return true;
    }
    reader.zeroHeightRows.blank += 1;
    return false;
  });

const parsePositiveSpan = (raw: string | undefined): number | undefined => {
  if (raw === undefined) {
    return undefined;
  }
  return parseIntegerToken(raw.trim(), { sign: "unsigned", min: 2 }).unwrapOr(
    undefined,
  );
};

const flattenTableIntoInlines = (
  rows: readonly (readonly TableCell[])[],
  target: Inline[],
): void => {
  for (const row of rows) {
    let rowStarted = false;
    for (const cell of row) {
      if (cell.inlines.length === 0) {
        continue;
      }
      if (target.length > 0) {
        target.push(
          rowStarted ? { type: "text", text: " " } : { type: "line-break" },
        );
      }
      pushEach(target, cell.inlines);
      rowStarted = true;
    }
  }
};

const readCellInlines = (cell: Element, reader: Reader): Inline[] => {
  const cellItems: RisItem[] = [];
  readRisBlocks(cell.children, reader, cellItems, {
    listDepth: 0,
    inTable: true,
  });
  const combined: Inline[] = [];
  for (const item of cellItems) {
    if (item.type === "break") {
      continue;
    }
    if (item.type === "table") {
      flattenTableIntoInlines(item.rows, combined);
      continue;
    }
    if (combined.length > 0) {
      combined.push({ type: "line-break" });
    }
    pushEach(combined, item.inlines);
  }
  return normalizeInlineLayout(combined);
};

const firstContentTypeIn = (element: Element): string | undefined => {
  const direct = attr(element, "ct");
  if (direct !== undefined) {
    return direct;
  }
  for (const child of element.children) {
    if (isTag(child)) {
      const found = firstContentTypeIn(child);
      if (found !== undefined) {
        return found;
      }
    }
  }
  return undefined;
};

const hasVisibleTableBorder = (
  table: Element,
  rows: readonly Element[],
): boolean => {
  if (VISIBLE_BORDER_RE.test(attr(table, "style") ?? "")) {
    return true;
  }
  for (const row of rows) {
    for (const child of row.children) {
      if (!isTag(child)) {
        continue;
      }
      if (child.name === "th") {
        return true;
      }
      if (
        child.name === "td" &&
        VISIBLE_BORDER_RE.test(attr(child, "style") ?? "")
      ) {
        return true;
      }
    }
  }
  return false;
};

const isTableRowContainer = (name: string): boolean =>
  name === "thead" || name === "tbody" || name === "tfoot";

const collectLeadingCaptionsAndCheckTable = (
  table: Element,
): { captions: Element[]; hasLooseContent: boolean } => {
  const captions: Element[] = [];
  let sawRowOrSection = false;
  for (const child of table.children) {
    if (isWhitespaceText(child)) {
      continue;
    }
    if (!isTag(child)) {
      return { captions, hasLooseContent: true };
    }
    if (child.name === "colgroup" || child.name === "col") {
      continue;
    }
    if (child.name === "caption" && !sawRowOrSection) {
      captions.push(child);
      continue;
    }
    if (child.name === "tr" || isTableRowContainer(child.name)) {
      sawRowOrSection = true;
      if (isTableRowContainer(child.name)) {
        for (const grand of child.children) {
          if (isWhitespaceText(grand)) {
            continue;
          }
          if (!isTag(grand) || grand.name !== "tr") {
            return { captions, hasLooseContent: true };
          }
        }
      }
      continue;
    }
    return { captions, hasLooseContent: true };
  }
  return { captions, hasLooseContent: false };
};

const readDataTable = (
  table: Element,
  rowEls: readonly Element[],
  reader: Reader,
):
  | {
      captions: Element[];
      table: Extract<RisItem, { type: "table" }>;
    }
  | undefined => {
  const { captions, hasLooseContent } =
    collectLeadingCaptionsAndCheckTable(table);
  if (hasLooseContent) {
    return undefined;
  }
  if (!hasVisibleTableBorder(table, rowEls)) {
    return undefined;
  }
  const rows: TableCell[][] = [];
  let maxCols = 0;
  for (const rowEl of rowEls) {
    const cells: TableCell[] = [];
    for (const child of rowEl.children) {
      if (isWhitespaceText(child)) {
        continue;
      }
      if (!isTag(child) || (child.name !== "td" && child.name !== "th")) {
        return undefined;
      }
      const inlines = readCellInlines(child, reader);
      const colSpan = parsePositiveSpan(attr(child, "colspan"));
      const rowSpan = parsePositiveSpan(attr(child, "rowspan"));
      cells.push({
        inlines,
        plainText: plainTextOf(inlines),
        ...(colSpan === undefined ? {} : { colSpan }),
        ...(rowSpan === undefined ? {} : { rowSpan }),
        ...(child.name === "th" ? { header: true as const } : {}),
      });
    }
    if (cells.length > 0) {
      maxCols = Math.max(maxCols, cells.length);
      rows.push(cells);
    }
  }
  if (rows.length < 2 || maxCols < 2) {
    return undefined;
  }
  return {
    captions,
    table: {
      type: "table",
      contentType: firstContentTypeIn(table),
      rows,
    },
  };
};

/**
 * Whether a block element sits in `node`, directly or inside unknown
 * wrappers at any depth: their paragraphs keep their own content types.
 */
const holdsBlock = (node: Element): boolean =>
  node.children.some(
    (child) =>
      isBlockElement(child) ||
      (isTag(child) && specOf(child.name) === undefined && holdsBlock(child)),
  );

const TYPED_LIST_CONTAINERS = new Set([
  "ziffernliste",
  "literaliste",
  "aufzaehlung",
  "strichliste",
]);

const MAX_LIST_DEPTH = 4 satisfies ParagraphListDepth;

const clampListDepth = (depth: number): ParagraphListDepth => {
  if (depth <= 1) {
    return 1;
  }
  if (depth === 2) {
    return 2;
  }
  if (depth === 3) {
    return 3;
  }
  return MAX_LIST_DEPTH;
};

/** A printed list level; `0` and a leading zero state none. */
const LIST_LEVEL_RE = /^[1-9]\d*$/u;

const childListDepth = (node: Element, currentDepth: number): number => {
  if (!TYPED_LIST_CONTAINERS.has(node.name)) {
    return currentDepth;
  }
  const level = attr(node, "ebene");
  if (level === undefined || !LIST_LEVEL_RE.test(level)) {
    return currentDepth + 1;
  }
  // A level too large to count is as deep as a list goes.
  return parseIntegerToken(level, { sign: "unsigned" }).unwrapOr(
    MAX_LIST_DEPTH,
  );
};

type ReadBlockContext = {
  readonly listDepth: number;
  readonly inTable: boolean;
};

const ROOT_BLOCK_CONTEXT: ReadBlockContext = {
  listDepth: 0,
  inTable: false,
};

// Inline content outside any paragraph element is one paragraph until a
// block element or a break ends it, so `vor <b>mitten</b> nach` stays one run.
const readRisBlocks = (
  nodes: readonly AnyNode[],
  reader: Reader,
  items: RisItem[],
  context: ReadBlockContext = ROOT_BLOCK_CONTEXT,
): void => {
  const { listDepth, inTable } = context;
  let run: AnyNode[] = [];
  const flushRun = (): void => {
    if (run.length === 0) {
      return;
    }
    pushBlock(items, {
      type: "paragraph",
      element: "text",
      contentType: undefined,
      layout: undefined,
      ...(inTable ? { fromTable: true as const } : {}),
      inlines: readInlineNodes(run, reader),
    });
    run = [];
  };
  for (const node of nodes) {
    if (!isTag(node)) {
      if (isText(node)) {
        run.push(node);
      }
      continue;
    }
    const spec = specOf(node.name);
    if (spec === undefined) {
      reader.unknown.add(node.name);
      if (holdsBlock(node)) {
        flushRun();
        readRisBlocks(node.children, reader, items, context);
        continue;
      }
    }
    switch (spec?.type) {
      case "furniture":
      case "empty": {
        break;
      }
      case "container": {
        flushRun();
        readRisBlocks(node.children, reader, items, {
          listDepth: childListDepth(node, listDepth),
          inTable,
        });
        break;
      }
      case "table": {
        flushRun();
        const savedEmbeddedCount = reader.embeddedFiles.length;
        const rowEls = collectPrintedRows(node, reader);
        const savedZeroHeightRows = { ...reader.zeroHeightRows };
        const tableResult = readDataTable(node, rowEls, reader);
        if (tableResult === undefined) {
          reader.embeddedFiles.length = savedEmbeddedCount;
          reader.zeroHeightRows = savedZeroHeightRows;
          reader.layoutTables += 1;
          readRisBlocks(node.children, reader, items, {
            listDepth,
            inTable: true,
          });
        } else {
          for (const caption of tableResult.captions) {
            pushBlock(items, {
              type: "paragraph",
              element: "absatz",
              contentType: tableResult.table.contentType,
              layout: undefined,
              inlines: readInlineNodes(caption.children, reader),
            });
          }
          pushBlock(items, tableResult.table);
        }
        break;
      }
      case "break": {
        flushRun();
        items.push({ type: "break" });
        break;
      }
      case "heading": {
        flushRun();
        pushBlock(items, {
          type: "heading",
          inlines: readInlineNodes(node.children, reader),
        });
        break;
      }
      case "paragraph": {
        flushRun();
        const element = node.name;
        const marginNumber =
          element === "absatz" && !inTable
            ? extractTabMarginNumber(node.children)
            : undefined;
        const itemListDepth =
          element === "listelem"
            ? clampListDepth(Math.max(1, listDepth))
            : undefined;
        pushBlock(items, {
          type: "paragraph",
          element:
            element === "schluss" || element === "listelem"
              ? element
              : "absatz",
          contentType: attr(node, "ct"),
          layout: attr(node, "typ"),
          ...(marginNumber === undefined ? {} : { marginNumber }),
          ...(itemListDepth === undefined ? {} : { listDepth: itemListDepth }),
          ...(inTable ? { fromTable: true as const } : {}),
          inlines: readInlineNodes(node.children, reader),
        });
        break;
      }
      case "label":
      case "mark":
      case "link":
      case "transparent":
      case "character":
      case "line-break":
      case "embedded-file":
      case undefined: {
        run.push(node);
        break;
      }
      default: {
        spec satisfies never;
        panic("Unhandled RIS element type");
      }
    }
  }
  flushRun();
};

/** Read the children of a `nutzdaten` element as printed units. */
export const readRisContent = (content: Element): RisReading => {
  const reader: Reader = {
    unknown: new Set(),
    embeddedFiles: [],
    layoutTables: 0,
    zeroHeightRows: { blank: 0, kept: 0, printed: 0 },
  };
  const items: RisItem[] = [];
  readRisBlocks(content.children, reader, items);
  return {
    items,
    embeddedFiles: reader.embeddedFiles,
    unknownElements: [...reader.unknown],
    layoutTables: reader.layoutTables,
    zeroHeightRows: reader.zeroHeightRows,
  };
};

const SPACE = /[\s\u00a0]/gu;

const nonSpaceChars = (text: string): string => text.replaceAll(SPACE, "");

const sourceNonSpace = (node: AnyNode): string => {
  if (isText(node)) {
    return nonSpaceChars(node.data);
  }
  if (!isTag(node)) {
    return "";
  }
  const spec = specOf(node.name);
  if (spec?.type === "furniture") {
    return "";
  }
  let printed = "";
  let children = node.children;
  if (spec?.type === "character") {
    // Its text, should it ever hold any, is read by nobody: a finding.
    printed = nonSpaceChars(spec.text);
  }
  if (spec?.type === "embedded-file") {
    printed = IMAGE_PLACEHOLDER.text;
    children = readEmbeddedFile(node).content;
  }
  for (const child of children) {
    printed += sourceNonSpace(child);
  }
  return printed;
};

const inlineNonSpace = (inlines: readonly Inline[]): string =>
  nonSpaceChars(flattenInlineText(inlines, "rendered"));

const projectedNonSpace = (inlines: readonly Inline[]): string =>
  nonSpaceChars(projectPlainText(inlines));

/** How many characters of `left` have no counterpart in `right`. */
const surplusChars = (left: string, right: string): number => {
  const counts = new Map<string, number>();
  for (const char of right) {
    counts.set(char, (counts.get(char) ?? 0) + 1);
  }
  let surplus = 0;
  for (const char of left) {
    const remaining = counts.get(char) ?? 0;
    if (remaining === 0) {
      surplus += 1;
      continue;
    }
    counts.set(char, remaining - 1);
  }
  return surplus;
};

/**
 * Compare the non-space characters the publisher printed (text, and what its
 * empty character elements print) with those `items` carry. A difference is a
 * typed marker so the ingestion adapter refuses the decision rather than
 * storing lost or duplicated text.
 */
export const risTextFidelity = (
  content: Element,
  items: readonly RisItem[],
): DecisionTextFidelity | undefined => {
  let printed = "";
  for (const child of content.children) {
    printed += sourceNonSpace(child);
  }
  let read = "";
  for (const item of items) {
    if (item.type === "table") {
      for (const row of item.rows) {
        for (const cell of row) {
          read += inlineNonSpace(cell.inlines);
        }
      }
    } else if (item.type !== "break") {
      read += inlineNonSpace(item.inlines);
    }
  }
  return orderedFidelity(printed, read);
};

/**
 * Compare the publisher's printed non-space characters against the final
 * document blocks (restoring any stripped margin-number prefixes).
 *
 * Each block's inlines are read in their printed form so signs that
 * `projectPlainText` writes for raised or lowered characters count as equal,
 * while each block's stored `plainText` must match `projectPlainText` of its
 * inlines so a lost delimiter (such as `10^6` stored as `106`) or any drift
 * between inlines and stored text stays an error.
 */
export const blocksTextFidelity = (
  printed: string,
  blocks: readonly Block[],
  strippedPrefixes?: ReadonlyMap<number, string>,
): DecisionTextFidelity | undefined => {
  let rendered = "";
  let projected = "";
  let stored = "";
  for (const [index, block] of blocks.entries()) {
    if (block.type === "table") {
      for (const row of block.rows) {
        for (const cell of row) {
          rendered += inlineNonSpace(cell.inlines);
          projected += projectedNonSpace(cell.inlines);
          stored += nonSpaceChars(cell.plainText);
        }
      }
    } else if (block.type === "paragraph") {
      rendered +=
        nonSpaceChars(strippedPrefixes?.get(index) ?? "") +
        inlineNonSpace(block.inlines);
      projected += projectedNonSpace(block.inlines);
      stored += nonSpaceChars(block.plainText);
    } else if (block.type === "heading") {
      rendered += inlineNonSpace(block.inlines);
      projected += projectedNonSpace(block.inlines);
      stored += nonSpaceChars(block.plainText);
    }
  }
  return (
    orderedFidelity(nonSpaceChars(printed), rendered) ??
    orderedFidelity(projected, stored)
  );
};

/**
 * Compare the publisher's printed non-space characters against the final
 * document blocks (restoring stripped margin-number prefixes), so any word
 * loss or doubling after line-wrapping or margin-number extraction is caught.
 */
export const risBlocksTextFidelity = (
  content: Element,
  blocks: readonly Block[],
  strippedPrefixes: ReadonlyMap<number, string>,
): DecisionTextFidelity | undefined => {
  let printed = "";
  for (const child of content.children) {
    printed += sourceNonSpace(child);
  }
  return blocksTextFidelity(printed, blocks, strippedPrefixes);
};

/**
 * Where two character sequences first differ, in code points as the counts
 * are; the shorter length if one extends the other.
 */
const firstDifference = (left: string, right: string): number => {
  const leftPoints = Array.from(left);
  const rightPoints = Array.from(right);
  const length = Math.min(leftPoints.length, rightPoints.length);
  for (let index = 0; index < length; index += 1) {
    if (leftPoints[index] !== rightPoints[index]) {
      return index;
    }
  }
  return length;
};

/**
 * The reading matches only when it carries the printed non-space characters
 * in the printed order. Counts say how many characters are missing or added;
 * equal counts in another order are `reordered`, never a match.
 */
const orderedFidelity = (
  printed: string,
  read: string,
): DecisionTextFidelity | undefined => {
  if (printed === read) {
    return undefined;
  }
  const missingChars = surplusChars(printed, read);
  const extraChars = surplusChars(read, printed);
  return {
    status: missingChars === 0 && extraChars === 0 ? "reordered" : "mismatch",
    missingChars,
    extraChars,
    firstDifferenceAt: firstDifference(printed, read),
  };
};
