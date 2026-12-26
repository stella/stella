import { panic } from "better-result";
import { decodeHTMLStrict, decodeXML } from "entities";

import {
  type Block,
  hasInlineChildren,
  type Inline,
  plainTextOf,
  projectPlainText,
} from "@stll/legal-ast/document-ast";
import { normalizeNumericIndices } from "@stll/text-normalize";

import type { CourtListenerFrontMatter } from "./front-matter";
import type { TextUnit } from "./outcome";
import type {
  CourtListenerTextFormat,
  CourtListenerTextOpinion,
  OpinionTextSelection,
  TextStructure,
} from "./select";
import { escapeStrayMarks } from "./stray-marks";

type Span = { start: number; end: number };
type Operation =
  | { kind: "copy" | "entity" | "space" | "line-break" | "markup" | "chrome" }
  | { kind: "page"; label: string }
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
    return panic("Unrecorded projection");
  }
  const changes: Projection[] = [];
  let i = 0;
  let j = 0;
  while (i < text.length || j < printed.length) {
    const end = runEnd(text, i);
    const next = runEnd(printed, j);
    if (end > i || next > j) {
      if (end === i) {
        return panic("Unrecorded separator");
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
        return panic("Unrecorded index");
      }
      changes.push({ kind: "numeric-index", start: i, end: past });
      i = past;
      j += normalized.length;
    } else {
      return panic("Unrecorded search");
    }
  }
  return changes;
};

const tag =
  /<\/?[a-zA-Z][\w:.-]*(?:[^"'<>]|"[^"]*"|'[^']*')*>|<\?xml\s[^?]*\?>|<!--[\s\S]*?-->/uy;
const reference = /&(?:#(?:[xX][\da-fA-F]+|\d+)|[a-zA-Z][\da-zA-Z]+);/uy;
const marker = /<(page-number|span|a)\b([^<>]*)>([^<>]*)<\/\1\s*>/iuy;
const backlink = /<a\b([^<>]*)>\s*([0-9]+|[a-zA-Z]|[*†‡]+)\s*<\/a\s*>/iuy;
const attribute = (attributes: string, key: string) =>
  new RegExp(`\\s${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "iu")
    .exec(attributes)
    ?.slice(1)
    .find((value) => value !== undefined);

// A return needs a surviving link as well as a unique pair of source ids.
const callsOf = (blocks: readonly Block[]) => {
  const calls = new Map<string, string[]>();
  const visit = (nodes: readonly Inline[]) => {
    for (const node of nodes) {
      if (node.type === "link" && node.href.startsWith("#")) {
        const key = node.href.slice(1);
        const labels = calls.get(key) ?? [];
        labels.push(plainTextOf(node.children).trim());
        calls.set(key, labels);
      }
      if (hasInlineChildren(node)) {
        visit(node.children);
      }
    }
  };
  for (const block of blocks) {
    if (block.type === "paragraph" || block.type === "heading") {
      visit(block.inlines);
    }
  }
  return calls;
};

const pageAt = (raw: string, index: number, label: string) => {
  marker.lastIndex = index;
  const match = marker.exec(raw);
  if (!match) {
    return null;
  }
  const [, name, attributes = "", payload = ""] = match;
  const classes = attribute(attributes, "class")?.split(/\s+/u) ?? [];
  if (!(
    name === "page-number" ||
    (name === "span" && classes.includes("star-pagination")) ||
    (name === "a" && classes.includes("page-label"))
  )) {
    return null;
  }
  const number = payload.replace(/\s+/gu, "").replace(/^\*/u, "");
  const declared =
    attribute(attributes, "label") ?? attribute(attributes, "data-label");
  if (
    !/^(?:Page)?\d+(?:[-–]\d+)?$/u.test(number) ||
    (declared !== undefined && declared !== label) ||
    number.replace(/^Page/u, "") !== label.replace(/^Page/u, "")
  ) {
    return panic("Unrecorded page");
  }
  return match[0];
};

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
  chrome?: ReadonlyMap<number, number> | undefined;
};

const noteTracker = (
  raw: string,
  calls: ReadonlyMap<string, string[]>,
  take: (source: string, op: Operation) => void,
) => {
  const ids = new Map<string, string | null>();
  const returned = new Set<string>();
  let noteId: string | undefined;
  let insideNote = false;
  const observe = (token: string) => {
    const id = attribute(token, "id");
    if (id) {
      ids.set(id, ids.has(id) ? null : token);
    }
    if (/^<(?:div|footnote)\b/iu.test(token)) {
      insideNote =
        /^<footnote\b/iu.test(token) ||
        (attribute(token, "class") ?? "").split(/\s+/u).includes("footnote");
      noteId = insideNote ? id : undefined;
    } else if (/^<\/(?:div|footnote)\b/iu.test(token)) {
      insideNote = false;
      noteId = undefined;
    }
  };
  const consumeReturn = (
    token: string,
    block: Block,
    index: number,
    at: number,
  ) => {
    observe(token);
    if (
      block.type === "paragraph" &&
      block.note &&
      at === 0 &&
      /^<a\s/iu.test(token)
    ) {
      backlink.lastIndex = index;
      const back = backlink.exec(raw);
      const call = attribute(back?.[1] ?? "", "href");
      if (
        back &&
        call?.startsWith("#") &&
        back[2] === block.note.label &&
        insideNote &&
        noteId &&
        !returned.has(noteId)
      ) {
        const callId = call.slice(1);
        const opening = ids.get(callId);
        const target = block.note.noteId ?? panic("Unrecorded backlink");
        const labels = calls.get(target);
        if (
          !opening ||
          !ids.get(noteId) ||
          !/^<a\s/iu.test(opening) ||
          attribute(opening, "href") !== `#${noteId}` ||
          labels?.length !== 1 ||
          labels[0] !== block.note.label
        ) {
          return panic("Unrecorded backlink");
        }
        returned.add(noteId);
        returned.add(callId);
        take(back[0], {
          kind: "note-return",
          call: callId,
          sourceId: noteId,
          target,
          label: block.note.label,
        });
        return true;
      }
    }
    return false;
  };
  const finish = () => {
    for (const id of returned) {
      if (!ids.get(id)) {
        return panic("Unrecorded ambiguity");
      }
    }
  };
  return { consumeReturn, finish };
};

const fieldRecord = ({
  row,
  field,
  structure,
  raw,
  blocks,
  duplicates,
  chrome,
}: FieldInput): FieldRecord => {
  const entries: Entry[] = [];
  const destinations: Destination[] = [];
  const markup = structure !== "plain";
  const decode = structure === "xml" ? decodeXML : decodeHTMLStrict;
  const calls = callsOf(blocks.filter((block) => !duplicates?.has(block.id)));
  let index = 0;
  let byte = 0;
  const take = (source: string, op: Operation) => {
    if (!source || !raw.startsWith(source, index)) {
      return panic("Unrecorded range");
    }
    const end = byte + Buffer.byteLength(source);
    entries.push({ ...op, start: byte, end });
    index += source.length;
    byte = end;
  };
  const notes = noteTracker(raw, calls, take);
  const consumeChrome = () => {
    const end = chrome?.get(index);
    if (end === undefined) {
      return false;
    }
    take(raw.slice(index, end), { kind: "chrome" });
    return true;
  };
  const copyEnd = (rendered: string, start: number, limit: number) => {
    let at = start;
    while (
      at < limit &&
      raw.charAt(index + at - start) === rendered.charAt(at) &&
      !whitespace.test(rendered.charAt(at))
    ) {
      if (markup && at > start && /[<&]/u.test(rendered.charAt(at))) {
        break;
      }
      at++;
    }
    return at;
  };
  const consume = (
    block: Block,
    cell: number,
    inlines: readonly Inline[],
    printed: string,
  ) => {
    const first = entries.length;
    const rendered = plainTextOf(inlines);
    const pages = pagePositions(inlines);
    let at = 0;
    let page = 0;
    while (at < rendered.length || page < pages.length) {
      if (index >= raw.length) {
        return panic("Unrecorded ending");
      }
      const anchor = pages[page];
      if (markup && raw.charAt(index) === "<") {
        if (consumeChrome()) {
          continue;
        }
        if (anchor?.offset === at) {
          const source = pageAt(raw, index, anchor.label);
          if (source !== null) {
            take(source, { kind: "page", label: anchor.label });
            page++;
            continue;
          }
        }
        tag.lastIndex = index;
        const token = tag.exec(raw)?.[0];
        if (token) {
          if (notes.consumeReturn(token, block, index, at)) {
            continue;
          }
          take(token, { kind: "markup" });
          if (/^<br[\s/>]/iu.test(token)) {
            at = runEnd(rendered, at);
          }
          continue;
        }
      }
      const after = runEnd(raw, index);
      if (after > index) {
        const spaces = raw.slice(index, after);
        take(spaces, {
          kind: /[\r\n\f]/u.test(spaces) ? "line-break" : "space",
        });
        at = runEnd(rendered, at);
        continue;
      }
      if (markup && raw.charAt(index) === "&") {
        reference.lastIndex = index;
        const entity = reference.exec(raw)?.[0];
        if (entity && decode(entity) !== entity) {
          const value = decode(entity);
          if (!rendered.startsWith(value, at)) {
            return panic("Unrecorded entity");
          }
          take(entity, { kind: "entity" });
          at += value.length;
          continue;
        }
      }
      const start = at;
      const limit = anchor?.offset ?? rendered.length;
      at = copyEnd(rendered, start, limit);
      if (start === at) {
        return panic(
          anchor?.offset === at ? "Unrecorded anchor" : "Unrecorded text",
        );
      }
      take(rendered.slice(start, at), { kind: "copy" });
    }
    const duplicateOf = duplicates?.get(block.id);
    destinations.push({
      block: block.id,
      cell,
      first,
      past: entries.length,
      projection: projectionOf(inlines, printed),
      ...(duplicateOf ? { duplicateOf } : {}),
    });
  };
  for (const block of blocks) {
    if (block.type === "image") {
      return panic("Unrecorded image");
    }
    if (block.type === "table") {
      for (const [cell, item] of block.rows.flat().entries()) {
        consume(block, cell, item.inlines, item.plainText);
      }
    } else {
      consume(block, 0, block.inlines, block.plainText);
    }
  }
  while (index < raw.length) {
    if (consumeChrome()) {
      continue;
    }
    const end = runEnd(raw, index);
    if (end > index) {
      const spaces = raw.slice(index, end);
      take(spaces, { kind: /[\r\n\f]/u.test(spaces) ? "line-break" : "space" });
      continue;
    }
    tag.lastIndex = index;
    const token = markup && tag.exec(raw)?.[0];
    if (!token) {
      return panic(
        blocks.length === 0 ? "Unrecorded apparatus" : "Unrecorded tail",
      );
    }
    take(token, { kind: "markup" });
  }
  notes.finish();
  return { row, field, structure, entries, destinations };
};

export const readingRecord = (
  front: CourtListenerFrontMatter,
  header: readonly Block[],
  rows: readonly Selected[],
) => {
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
      return panic("Unrecorded apparatus");
    }
    fields.push(
      fieldRecord({
        row: "cluster",
        field,
        raw,
        structure: field === "headmatter" || escaped.hasTag ? "html" : "plain",
        blocks: header.filter((block) => block.id.startsWith(`cl-${field}-`)),
      }),
    );
  }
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
        const targets = header.filter(
          (item) =>
            item.id.startsWith("cl-headmatter-") &&
            item.plainText === block.plainText,
        );
        const target = targets.at(0);
        if (!target || targets.length !== 1) {
          return panic("Unrecorded caption");
        }
        duplicates.set(block.id, target.id);
      }
    }
    fields.push(
      fieldRecord({
        row: row.id,
        field: selection.format,
        structure: selection.structure,
        raw: row[selection.format],
        chrome: selection.text.chrome,
        blocks,
        duplicates,
      }),
    );
  }
  return fields;
};
