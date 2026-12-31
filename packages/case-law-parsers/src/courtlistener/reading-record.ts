import { decodeHTMLStrict, decodeXML } from "entities";

import {
  type Block,
  hasInlineChildren,
  type Inline,
  plainTextOf,
  projectPlainText,
} from "@stll/legal-ast/document-ast";
import { normalizeNumericIndices } from "@stll/text-normalize";

import type { CourtListenerFrontMatter, FrontRecords } from "./front-matter";
import type { TextUnit } from "./outcome";
import type {
  CourtListenerTextFormat,
  CourtListenerTextOpinion,
  OpinionTextSelection,
  TextStructure,
} from "./select";
import { escapeStrayMarks } from "./stray-marks";
import { WalkRanges } from "./walk-ranges";

type Span = { start: number; end: number };
type Operation =
  | { kind: "copy" | "entity" | "space" | "line-break" | "markup" | "chrome" }
  | { kind: "page"; label: string; block: string; offset: number }
  | {
      kind: "note-return";
      call: string;
      target: string;
      label: string;
      sourceId: string;
    };
type Entry = Span & Operation;
type Projection =
  | { kind: "space" | "line-break" | "letter-join"; start: number; end: number }
  | { kind: "numeric-index"; start: number; end: number };
type Destination = {
  block: string;
  cell: number;
  first: number;
  past: number;
  projection: Projection[];
  duplicateOf?: string;
};

/** Half-open UTF-8 byte ranges within one original field. Destination ranges
 * index entries, projection offsets index the rendered cell in UTF-16. */
type FieldRecord = {
  row: string;
  field: CourtListenerTextFormat | keyof CourtListenerFrontMatter;
  structure: TextStructure;
  entries: Entry[];
  destinations: Destination[];
  shared?: string[];
};

type Selected = {
  opinion: CourtListenerTextOpinion;
  selection: Extract<OpinionTextSelection, { status: "parsed" }>;
  units: readonly TextUnit[];
};

const whitespace = /\s/u;
const runEnd = (text: string, start: number) => {
  let index = start;
  while (index < text.length && whitespace.test(text.charAt(index))) {
    index++;
  }
  return index;
};

const projectionOf = (inlines: readonly Inline[], printed: string) => {
  const text = plainTextOf(inlines);
  if (projectPlainText(inlines) !== printed) {
    return "Unrecorded projection";
  }
  const changes: Projection[] = [];
  let i = 0;
  let j = 0;
  while (i < text.length || j < printed.length) {
    const end = runEnd(text, i);
    const next = runEnd(printed, j);
    if (end > i || next > j) {
      if (end === i) {
        return "Unrecorded separator";
      }
      let kind: "space" | "line-break" | "letter-join" = text
        .slice(i, end)
        .includes("\n")
        ? "line-break"
        : "space";
      if (next === j && i > 0 && end < text.length) {
        kind = "letter-join";
      }
      changes.push({ kind, start: i, end });
      i = end;
      j = next;
    } else if (text.charAt(i) === printed.charAt(j)) {
      i++;
      j++;
    } else if (printed.charAt(j) === "^" && /\d/u.test(text.charAt(i))) {
      changes.push({ kind: "numeric-index", start: i, end: i });
      j++;
    } else if (printed.charAt(j) === "^" && i > 0) {
      let past = i;
      while (/[⁰¹²³⁴⁵⁶⁷⁸⁹]/u.test(text.charAt(past))) {
        past++;
      }
      const prefix = text.charAt(i - 1);
      const normalized = normalizeNumericIndices(
        prefix + text.slice(i, past),
      ).slice(prefix.length);
      if (!normalized.startsWith("^") || !printed.startsWith(normalized, j)) {
        return "Unrecorded index";
      }
      changes.push({ kind: "numeric-index", start: i, end: past });
      i = past;
      j += normalized.length;
    } else {
      return "Unrecorded search";
    }
  }
  return changes;
};

const tag =
  /<\/?[a-zA-Z](?:[^"'<>]|"[^"]*"|'[^']*')*>|<\?xml\s[^?]*\?>|<!--[\s\S]*?-->/uy;
const reference = /&(?:#(?:[xX][\da-fA-F]+|\d+)|[a-zA-Z][\da-zA-Z]+);/uy;
const wordBorders = (value: string) =>
  value
    .replace(/\s+/gu, " ")
    .replace(/(?<![\p{L}\p{N}]) | (?![\p{L}\p{N}])/gu, "");
const pagePositions = (nodes: readonly Inline[]) => {
  const pages: { offset: number; label: string }[] = [];
  let offset = 0;
  const visit = (items: readonly Inline[]) => {
    for (const item of items) {
      if (item.type === "page-anchor") {
        pages.push({ offset, label: item.label });
      } else if (hasInlineChildren(item)) {
        visit(item.children);
      } else {
        offset += plainTextOf([item]).length;
      }
    }
  };
  visit(nodes);
  return pages;
};

type FieldInput = Pick<FieldRecord, "row" | "field" | "structure"> & {
  raw: string;
  blocks: readonly Block[];
  duplicates?: ReadonlyMap<string, string>;
  ranges?: WalkRanges | undefined;
  shared?: string[] | undefined;
  prefix?: number;
};

const sourceReader = (raw: string, structure: TextStructure) => {
  const entries: Entry[] = [];

  let index = 0;
  let byte = 0;
  let invalid = false;
  const take = (end: number, op: Operation) => {
    if (end <= index || end > raw.length) {
      invalid = true;
      return;
    }
    const past = byte + Buffer.byteLength(raw.slice(index, end));
    entries.push({ ...op, start: byte, end: past });
    byte = past;
    index = end;
  };
  const decode = structure === "xml" ? decodeXML : decodeHTMLStrict;
  const spaces = (end: number) =>
    take(end, {
      kind: /[\r\n\f]/u.test(raw.slice(index, end)) ? "line-break" : "space",
    });
  const before = (limit: number) => index < limit;
  const gap = (limit: number) => {
    let space = "";
    while (before(limit)) {
      const end = runEnd(raw, index);
      if (end > index) {
        space = " ";
        spaces(Math.min(limit, end));
        continue;
      }
      tag.lastIndex = index;
      const token = structure === "plain" ? undefined : tag.exec(raw)?.[0];
      if (!token || index + token.length > limit) {
        invalid = true;
        return space;
      }
      if (/^<br\b/iu.test(token)) {
        space = " ";
      }
      take(index + token.length, { kind: "markup" });
    }
    return space;
  };
  const text = (limit: number) => {
    let visible = "";
    while (before(limit)) {
      const end = runEnd(raw, index);
      if (end > index) {
        visible += " ";
        spaces(Math.min(end, limit));
        continue;
      }
      if (structure !== "plain" && raw[index] === "&") {
        reference.lastIndex = index;
        const entity = reference.exec(raw)?.[0];
        if (
          entity &&
          index + entity.length <= limit &&
          decode(entity) !== entity
        ) {
          visible += decode(entity);
          take(index + entity.length, { kind: "entity" });
          continue;
        }
      }
      let past = index + 1;
      while (past < limit && !/[\s&]/u.test(raw.charAt(past))) {
        past++;
      }
      visible += raw.slice(index, past);
      take(past, { kind: "copy" });
    }
    return visible;
  };
  return { entries, take, text, gap, at: () => index, invalid: () => invalid };
};
const fieldRecord = ({
  row,
  field,
  structure,
  raw,
  blocks,
  duplicates,
  ranges,
  shared,
  prefix = 0,
}: FieldInput): FieldRecord | string => {
  const destinations: Destination[] = [];
  const { entries, take, text, gap, at, invalid } = sourceReader(
    raw,
    structure,
  );
  if (ranges?.nestedNote) {
    return "nested-note";
  }
  if (!ranges || ranges.invalid) {
    return "Unrecorded structure";
  }
  const spans = [...ranges.spans.values()].toSorted(
    (a, b) => a.start - b.start,
  );
  let cursor = 0;
  // A note made only of returns has no rendered destination.
  const consumeEmptyNotes = () => {
    let span = spans.at(cursor);
    while (span?.kind === "return" && span.noteOnly) {
      gap(span.start - prefix);
      take(span.end - prefix, {
        kind: "note-return",
        target: span.noteOnly,
        call: span.call,
        label: span.label,
        sourceId: span.sourceId,
      });
      span = spans.at(++cursor);
    }
  };
  const consume = (
    block: Block,
    cell: number,
    inlines: readonly Inline[],
    printed: string,
  ) => {
    consumeEmptyNotes();
    const first = entries.length;
    let visible = "";
    const duplicateOf = duplicates?.get(block.id);
    const pages = pagePositions(inlines);
    const rendered = plainTextOf(inlines);
    let from = 0;
    let counted = 0;
    let page = 0;
    while (cursor < spans.length) {
      const span = spans.at(cursor);
      if (
        !span ||
        (span.kind !== "chrome" &&
          (span.block !== block.id || (span.cell ?? 0) !== cell))
      ) {
        break;
      }
      cursor++;
      visible += gap(span.start - prefix);
      if (at() !== span.start - prefix) {
        return "Unrecorded overlap";
      }
      const end = span.end - prefix;
      switch (span.kind) {
        case "text":
          visible += text(end);
          break;
        case "chrome":
          take(end, { kind: "chrome" });
          break;
        case "page": {
          const mark = pages[page++];
          if (
            !mark ||
            mark.label !== span.label ||
            visible.slice(counted).replace(/\s+/gu, " ").trimStart() !==
              rendered
                .slice(from, mark.offset)
                .replace(/\s+/gu, " ")
                .trimStart()
          ) {
            return "Unrecorded page";
          }
          counted = visible.length;
          from = mark.offset;
          take(end, {
            kind: "page",
            label: span.label,
            block: duplicateOf ?? block.id,
            offset: mark.offset,
          });
          break;
        }
        case "return": {
          const note = "note" in block ? block.note : undefined;
          if (
            !note?.noteId ||
            (note.label !== span.label && span.label !== "↩") ||
            !span.call ||
            !span.sourceId
          ) {
            return "Unrecorded backlink";
          }
          take(end, {
            kind: "note-return",
            target: note.noteId,
            call: span.call,
            label: span.label,
            sourceId: span.sourceId,
          });
          break;
        }
      }
    }
    if (
      page !== pages.length ||
      wordBorders(visible) !== wordBorders(rendered)
    ) {
      return "Unrecorded text";
    }

    const projection = projectionOf(inlines, printed);
    if (typeof projection === "string") {
      return projection;
    }
    destinations.push({
      block: block.id,
      cell,
      first,
      past: entries.length,
      projection,
      ...(duplicateOf ? { duplicateOf } : {}),
    });
    return undefined;
  };
  for (const block of blocks) {
    if (block.type === "image") {
      return "Unrecorded image";
    }
    if (block.type === "table") {
      for (const [cell, item] of block.rows.flat().entries()) {
        const problem = consume(block, cell, item.inlines, item.plainText);
        if (problem) {
          return problem;
        }
      }
    } else {
      const problem = consume(block, 0, block.inlines, block.plainText);
      if (problem) {
        return problem;
      }
    }
  }
  consumeEmptyNotes();
  if (cursor !== spans.length) {
    return "Unrecorded destination";
  }
  gap(raw.length);
  if (invalid()) {
    return "Unrecorded markup";
  }
  return {
    row,
    field,
    structure,
    entries,
    destinations,
    ...(shared ? { shared } : {}),
  };
};

const sameCaption = (block: Block, target: Block) =>
  target.type === "paragraph" &&
  block.type === "paragraph" &&
  (!block.inlines.some((i) => i.type === "page-anchor") ||
    JSON.stringify(pagePositions(block.inlines)) ===
      JSON.stringify(pagePositions(target.inlines)));
const captionTargets = (header: readonly Block[]) => {
  const captions = new Map<string, Block | null>();
  for (const block of header) {
    if (block.id.startsWith("cl-headmatter-")) {
      captions.set(
        block.plainText,
        captions.has(block.plainText) ? null : block,
      );
    }
  }
  return captions;
};
export const readingRecord = ({
  front,
  header,
  rows,
  fields: recorded,
}: {
  front: CourtListenerFrontMatter;
  header: readonly Block[];
  rows: readonly Selected[];
  fields: FrontRecords | undefined;
}) => {
  const fields: FieldRecord[] = [];
  for (const field of [
    "headmatter",
    "headnotes",
    "syllabus",
    "summary",
  ] as const) {
    const raw = front[field];
    if (!raw) {
      continue;
    }
    const escaped = escapeStrayMarks(raw);
    if (escaped.status === "unsettled") {
      return "Unrecorded apparatus";
    }
    const source = recorded?.get(field);
    const plain = field !== "headmatter" && !escaped.hasTag;
    const ranges =
      source?.ranges ?? (raw.trim() ? undefined : new WalkRanges(raw, raw));
    const prefix = field === "headmatter" ? 0 : field.length + 2;
    if (plain && ranges && source) {
      if (source.blocks.length !== 1) {
        return "Unrecorded field";
      }
      ranges.spans.clear();
      ranges.spans.set(0, {
        kind: "text",
        start: 0,
        end: raw.length,
        block: source.blocks[0]?.id ?? "",
      });
    }
    const record = fieldRecord({
      row: "cluster",
      field,
      raw,
      structure: plain ? "plain" : "html",
      blocks: source?.blocks ?? [],
      ranges,
      shared: source?.shared,
      prefix: plain ? 0 : prefix,
    });
    if (typeof record === "string") {
      return record;
    }
    fields.push(record);
  }
  const captions = captionTargets(header);
  for (const {
    opinion: { row },
    selection,
    units,
  } of rows) {
    const kept = new Set(
      units.flatMap((unit) => unit.blocks.map((block) => block.id)),
    );
    const blocks = selection.text.units.flatMap((unit) => unit.blocks);
    const duplicates = new Map<string, string>();
    for (const block of blocks) {
      if (!kept.has(block.id)) {
        const target = captions.get(block.plainText);
        if (!target || !sameCaption(block, target)) {
          return "Unrecorded caption";
        }
        duplicates.set(block.id, target.id);
      }
    }
    const record = fieldRecord({
      row: row.id,
      field: selection.format,
      structure: selection.structure,
      raw: row[selection.format],
      ranges: selection.text.ranges,
      blocks,
      duplicates,
    });
    if (typeof record === "string") {
      return record;
    }
    fields.push(record);
  }
  return fields;
};
