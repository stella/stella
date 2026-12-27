import { panic } from "better-result";

import { type AnyNode, type Element, isTag, isText } from "@stll/html/nodes";

import type { PageAnchor } from "./blocks";

type Piece =
  | { kind: "text" }
  | { kind: "page"; label: string }
  | { kind: "return"; call: string; sourceId: string; label: string }
  | { kind: "chrome" };
type Range = {
  start: number;
  end: number;
  block?: string;
  cell?: number;
} & Piece;

// HTML locations refer to the escaped, sometimes wrapped fragment. XML
// indices are inclusive and start after the declaration.
export class WalkRanges {
  readonly spans = new Map<number, Range>();
  private readonly returns = new WeakMap<
    Element,
    { anchor: Element; sourceId: string }[]
  >();
  remove({
    note,
    anchor,
    sourceId,
  }: {
    note: Element;
    anchor: Element;
    sourceId: string;
  }) {
    const removed = this.returns.get(note) ?? [];
    removed.push({ anchor, sourceId });
    this.returns.set(note, removed);
  }
  begin(note: Element) {
    for (const { anchor, sourceId } of this.returns.get(note) ?? []) {
      this.add(anchor, {
        kind: "return",
        sourceId,
        call: anchor.attribs["href"]?.slice(1) ?? "",
        label: anchor.children
          .filter(isText)
          .map((node) => node.data)
          .join("")
          .trim(),
      });
    }
  }
  private pending: Range[] = [];
  private cell = 0;
  private readonly shift: (offset: number) => number;
  constructor(raw: string, parsed: string, offset = 0) {
    if (raw === parsed) {
      this.shift = (index) => index + offset;
      return;
    }
    const changes = new Map<number, number>();
    let i = 0;
    for (let j = 0; j < parsed.length; j++) {
      if (raw[i] !== parsed[j]) {
        const escaped = Bun.escapeHTML(raw.charAt(i));
        if (!escaped || !parsed.startsWith(escaped, j)) {
          this.shift = () => -1;
          return;
        }
        j += escaped.length - 1;
      }
      i++;
      changes.set(j + 1, i + offset);
    }
    this.shift = (index) => (index === 0 ? offset : (changes.get(index) ?? -1));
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
    for (const span of this.pending) {
      span.cell ??= this.cell;
    }
    this.cell++;
  }
  commit(block: string) {
    for (const span of this.pending) {
      span.block = block;
    }
    this.pending = [];
    this.cell = 0;
  }
  finish(block: string | undefined) {
    if (block) {
      this.commit(block);
    }
    if (this.spans.has(-1)) {
      panic("Unrecorded DOM location");
    }
  }
}
