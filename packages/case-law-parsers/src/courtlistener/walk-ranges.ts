import { type AnyNode, type Element, isTag, isText } from "@stll/html/nodes";
import type { Block } from "@stll/legal-ast/document-ast";

import type { PageAnchor } from "./blocks";

type Piece =
  | { kind: "text" }
  | { kind: "page"; label: string }
  | {
      kind: "return";
      noteOnly?: string;
      call: string;
      sourceId: string;
      label: string;
    }
  | { kind: "chrome" };
type Range = {
  start: number;
  end: number;
  block?: string;
  cell?: number;
} & Piece;

type Edit = { start: number; end: number; value: string };
export const applyEdits = (raw: string, edits: Edit[]) => {
  let from = 0;
  let text = "";
  const changes: { at: number; delta: number }[] = [];
  for (const { start, end, value } of edits.toSorted(
    (a, b) => a.start - b.start,
  )) {
    if (start < from || end > raw.length) {
      return null;
    }
    text += raw.slice(from, start) + value;
    from = end;
    changes.push({ at: text.length, delta: end - text.length });
  }
  text += raw.slice(from);
  const shift = (index: number) => {
    let lo = 0;
    let hi = changes.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if ((changes[mid]?.at ?? Infinity) <= index) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return index + (changes[lo - 1]?.delta ?? 0);
  };
  return { text, shift };
};

type RemovedReturn = {
  anchor: Element;
  sourceId: string;
  label: string;
};

// HTML locations refer to the escaped, sometimes wrapped fragment. XML
// indices are inclusive and start after the declaration.
export class WalkRanges {
  readonly spans = new Map<number, Range>();
  private readonly returns = new WeakMap<Element, RemovedReturn[]>();
  remove({ note, ...entry }: RemovedReturn & { note: Element }) {
    this.invalid ||= !entry.anchor.sourceCodeLocation;
    const removed = this.returns.get(note) ?? [];
    removed.push(entry);
    this.returns.set(note, removed);
  }
  private removed: RemovedReturn[] = [];
  private next = 0;
  begin(note: Element, nested: boolean) {
    this.nestedNote ||= nested;
    this.removed = this.returns.get(note) ?? [];
    this.next = 0;
  }
  // HTML detached these anchors before the walk. Feed them back in source
  // order, including anchors after the last word inside a paragraph.
  through(node?: AnyNode) {
    const end = node ? node.sourceCodeLocation?.endOffset : Infinity;
    while (this.next < this.removed.length) {
      const entry = this.removed[this.next];
      if (!entry?.anchor.sourceCodeLocation || end === undefined) {
        this.invalid = true;
        return;
      }
      if (entry.anchor.sourceCodeLocation.startOffset >= end) {
        break;
      }
      this.next++;
      const { anchor, sourceId, label } = entry;
      this.add(anchor, {
        kind: "return",
        sourceId,
        call: anchor.attribs["href"]?.slice(1) ?? "",
        label,
      });
    }
  }
  endNote(noteId: string, last?: Block) {
    this.through();
    this.removed = [];
    this.commit(noteId, { last });
    this.refuseUnplaced();
  }
  private pending: Range[] = [];
  private cell = 0;
  private readonly shift: (offset: number) => number;
  invalid = false;
  nestedNote = false;
  private pendingStart = 0;
  constructor(
    raw: string,
    parsed: string,
    offset = 0,
    shift?: (i: number) => number,
  ) {
    if (shift || raw === parsed) {
      this.shift = shift ?? ((i) => i + offset);
      return;
    }
    const edits: Edit[] = [];
    for (let i = 0, j = 0; i < raw.length; i++, j++) {
      if (raw[i] !== parsed[j]) {
        const value = Bun.escapeHTML(raw.charAt(i));
        edits.push({ start: i, end: i + 1, value });
        j += value.length - 1;
      }
    }
    const result = applyEdits(raw, edits);
    this.invalid = result?.text !== parsed;
    this.shift = result?.shift ?? (() => -1);
  }
  private line = 0;
  private readonly lines = new Map<number, Range[]>();
  private layoutPart(raw: string, start: number) {
    let offset = start;
    for (const part of raw.split(/(\r\n?|[\n\f])/u)) {
      if (/^[\r\n\f]/u.test(part)) {
        this.line++;
      } else if (part.trim()) {
        const spans = this.lines.get(this.line) ?? [];
        spans.push({ kind: "text", start: offset, end: offset + part.length });
        this.lines.set(this.line, spans);
      }
      offset += part.length;
    }
  }
  layout(raw: string, node?: AnyNode) {
    if (!node) {
      this.layoutPart(raw, 0);
      return;
    }
    if (isTag(node)) {
      this.line++;
      return;
    }
    const location = node.sourceCodeLocation;
    if (!location) {
      return;
    }
    // HTML consumes the first newline following a pre start tag.
    const parent = node.parent;
    const leading =
      parent &&
      isTag(parent) &&
      parent.name === "pre" &&
      parent.sourceCodeLocation?.startTag?.endOffset === location.startOffset;
    const at = this.shift(location.startOffset);
    const start = leading
      ? at + (/^\r\n?|^\n/u.exec(raw.slice(at, at + 2))?.[0].length ?? 0)
      : at;
    this.layoutPart(raw.slice(start, this.shift(location.endOffset)), start);
  }
  layoutBlocks() {
    const next = this.lines.values();
    return (count: number) => {
      for (let i = 0; i < count; i++) {
        for (const span of next.next().value ?? []) {
          this.spans.set(span.start, span);
          this.pending.push(span);
        }
      }
    };
  }
  add(node: AnyNode, piece: Piece) {
    const location = node.sourceCodeLocation;
    const start = this.shift(location?.startOffset ?? node.startIndex ?? -1);
    const end = this.shift(location?.endOffset ?? (node.endIndex ?? -2) + 1);
    const span = { start, end, ...piece };
    this.invalid ||= start < 0 || end <= start || this.spans.has(start);
    this.spans.set(start, span);
    if (piece.kind !== "chrome") {
      this.pending.push(span);
    }
  }
  visit(
    nodes: readonly AnyNode[],
    page: (element: Element) => PageAnchor | undefined,
  ) {
    for (const node of nodes) {
      if (isText(node)) {
        if (node.data.trim()) {
          this.add(node, { kind: "text" });
        }
      } else if (isTag(node)) {
        const anchor = page(node);
        if (anchor) {
          this.add(node, { kind: "page", label: anchor.label });
        } else {
          this.visit(node.children, page);
        }
      }
    }
  }
  finishCell() {
    for (; this.pendingStart < this.pending.length; this.pendingStart++) {
      const span = this.pending[this.pendingStart];
      if (span) {
        span.cell = this.cell;
      }
    }
    this.cell++;
  }
  commit(block: string, closing?: { last: Block | undefined }) {
    if (this.nestedNote || this.invalid) {
      this.pending = [];
      return;
    }
    const last = closing?.last;
    const cell = last?.type === "table" ? last.rows.flat().length - 1 : 0;
    this.pending = this.pending.filter((span) => {
      if (closing) {
        if (span.kind !== "return") {
          return true;
        }
        if (!last) {
          span.noteOnly = block;
          return false;
        }
        span.cell = cell;
      }
      span.block = last?.id ?? block;
      return false;
    });
    this.pendingStart = 0;
    this.cell = 0;
  }
  /** A page mark may wait for the next block; anything else has lost its own. */
  private refuseUnplaced() {
    this.invalid ||= this.pending.some(({ kind }) => kind !== "page");
  }
  /** Page marks after the last block close it, as the builder places them. */
  finish(block: string | undefined) {
    this.refuseUnplaced();
    if (block) {
      this.commit(block);
    }
    this.invalid ||= this.pending.length > 0;
    this.pending = [];
  }
}
