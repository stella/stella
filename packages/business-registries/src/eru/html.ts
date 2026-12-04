import { parseIntegerToken } from "@stll/agent-input/numeric-token";

import { decodeRegistryNumericEntity } from "../shared/decode-registry-numeric-entity.js";

// The register serves fixed, server-generated XHTML tables. These helpers read
// exactly that markup: tables found by id or class (aware of nested tables),
// their rows and cells, and cell text with entities decoded. They are not a
// general HTML parser and do not need to be one.

const NAMED_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: " ",
  quot: '"',
};

const ENTITY_RE = /&(?:#x[\da-f]+|#\d+|[a-z]+);/giu;
const COMMENT_RE = /<!--[\s\S]*?-->/gu;
const TAG_RE = /<[^<>]*>/gu;
const BREAK_RE = /<br\s*\/?>/giu;
const TABLE_TAG_RE = /<(\/?)table\b[^>]*>/giu;
const ROW_RE = /<tr\b([^>]*)>([\s\S]*?)<\/tr>/giu;
const CELL_RE = /<(td|th)\b([^>]*)>([\s\S]*?)<\/\1>/giu;
const WHITESPACE_RE = /\s+/gu;

export const decodeEntities = (text: string): string =>
  text.replaceAll(ENTITY_RE, (entity) => {
    if (entity.startsWith("&#")) {
      return decodeRegistryNumericEntity(entity);
    }
    const name = entity.slice(1, -1).toLowerCase();
    return Object.hasOwn(NAMED_ENTITIES, name)
      ? (NAMED_ENTITIES[name] ?? entity)
      : entity;
  });

export const stripComments = (html: string): string =>
  html.replaceAll(COMMENT_RE, "");

/** Collapse every run of whitespace, including no-break spaces, to one space. */
export const collapseWhitespace = (text: string): string =>
  text.replaceAll(WHITESPACE_RE, " ").trim();

/** The visible text of a fragment, whitespace collapsed. */
export const htmlText = (html: string): string =>
  collapseWhitespace(decodeEntities(html.replaceAll(TAG_RE, " ")));

/** The visible lines of a fragment, split at `<br>` and empty lines dropped. */
export const linesOf = (html: string): string[] =>
  html
    .split(BREAK_RE)
    .map(htmlText)
    .filter((line) => line.length > 0);

/** The value of an attribute in an opening tag, entities decoded. */
export const htmlAttribute = (tag: string, name: string): string | null => {
  const match = new RegExp(
    `\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`,
    "iu",
  ).exec(tag);
  if (!match) {
    return null;
  }
  return decodeEntities(match[1] ?? match[2] ?? "");
};

export type HtmlTable = {
  openTag: string;
  /** Inner markup, nested tables included. */
  inner: string;
  start: number;
};

/** Every table in the document, outermost and nested, in document order. */
export const tablesOf = (html: string): HtmlTable[] => {
  const tables: HtmlTable[] = [];
  const open: { openTag: string; start: number; innerStart: number }[] = [];
  for (const match of html.matchAll(TABLE_TAG_RE)) {
    if (match[1] === "/") {
      const opened = open.pop();
      if (opened) {
        tables.push({
          openTag: opened.openTag,
          inner: html.slice(opened.innerStart, match.index),
          start: opened.start,
        });
      }
      continue;
    }
    open.push({
      openTag: match[0],
      start: match.index,
      innerStart: match.index + match[0].length,
    });
  }
  return tables.toSorted((a, b) => a.start - b.start);
};

const hasClass = (tag: string, className: string): boolean =>
  (htmlAttribute(tag, "class") ?? "").split(/\s+/u).includes(className);

/** Tables carrying an id or a class name, in document order. */
export const tablesNamed = (html: string, name: string): HtmlTable[] =>
  tablesOf(html).filter(
    ({ openTag }) =>
      htmlAttribute(openTag, "id") === name || hasClass(openTag, name),
  );

/** Remove nested tables so only a table's own rows remain. */
const withoutNestedTables = (inner: string): string => {
  let depth = 0;
  let cursor = 0;
  let kept = "";
  for (const match of inner.matchAll(TABLE_TAG_RE)) {
    if (match[1] === "/") {
      depth = Math.max(depth - 1, 0);
      if (depth === 0) {
        cursor = match.index + match[0].length;
      }
      continue;
    }
    if (depth === 0) {
      kept += inner.slice(cursor, match.index);
    }
    depth += 1;
  }
  return depth === 0 ? kept + inner.slice(cursor) : kept;
};

export type HtmlCell = {
  tag: "td" | "th";
  attributes: string;
  html: string;
  text: string;
  colspan: number;
};

export type HtmlRow = {
  attributes: string;
  cells: HtmlCell[];
};

const cellsOf = (rowHtml: string): HtmlCell[] =>
  [...rowHtml.matchAll(CELL_RE)].map((match) => {
    const attributes = match[2] ?? "";
    const html = match[3] ?? "";
    const colspan = parseIntegerToken(
      htmlAttribute(`<x${attributes}>`, "colspan")?.trim() ?? "1",
      { sign: "unsigned", min: 1 },
    ).unwrapOr(1);
    return {
      tag: match[1]?.toLowerCase() === "th" ? "th" : "td",
      attributes,
      html,
      text: htmlText(html),
      colspan,
    };
  });

/** A table's own rows; rows of nested tables are excluded. */
export const rowsOf = (table: HtmlTable): HtmlRow[] =>
  [...withoutNestedTables(table.inner).matchAll(ROW_RE)].map((match) => ({
    attributes: match[1] ?? "",
    cells: cellsOf(match[2] ?? ""),
  }));

/** Rows anywhere in a fragment whose `class` names one of `classNames`. */
export const rowsWithClass = (
  html: string,
  classNames: readonly string[],
): HtmlRow[] =>
  [...html.matchAll(ROW_RE)]
    .filter((match) =>
      classNames.some((className) =>
        hasClass(`<tr${match[1] ?? ""}>`, className),
      ),
    )
    .map((match) => ({
      attributes: match[1] ?? "",
      cells: cellsOf(match[2] ?? ""),
    }));

const EXCERPT_CHARS = 80;

/** Page text quoted in an error, cut to a readable length. */
export const pageExcerpt = (text: string): string =>
  text.length <= EXCERPT_CHARS ? text : `${text.slice(0, EXCERPT_CHARS - 1)}…`;
