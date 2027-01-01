// parser-output-unchanged: explicit script policies preserve the existing treatment of both HTML tags.
import { panic } from "better-result";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
// parser-output-unchanged: imports moved unchanged to @stll/case-law-parsers.
// parser-output-unchanged: lists are appended one element at a time instead of spread into push; same elements, same order.
// parser-output-unchanged: imports moved to @stll/case-law-parsers; runtime behavior unchanged.
// parser-output-unchanged: Map and own-property refactor preserves identical runtime output
// parser-output-unchanged: shared exclusion and text helpers discard the same script/style content as the existing walks.
/**
 * Block machinery shared by the CourtListener text formats: a builder that
 * numbers blocks under one opinion row's prefix and groups them into
 * structural units, and a walker from a publisher DOM to those blocks.
 *
 * Inline content goes through `walkInlines`; this module adds only what the
 * block level needs: footnote grouping, page anchors between blocks and
 * opinion containers. A format declares its vocabulary; the walk is one.
 */
// parser-output-unchanged: the note call link helpers moved to the shared note-call-links owner unchanged.
import {
  mapBlockInlines,
  relinkInlines,
} from "@stll/case-law-parsers/note-call-links";
import {
  appendTextInline,
  isExcludedHtmlTag,
  type ScriptPolicy,
  walkInlines,
} from "@stll/case-law-parsers/shared-inlines";
import { pushEach } from "@stll/collections";
import type * as cheerio from "@stll/html";
import {
  type AnyNode,
  createText,
  type Element,
  hasChildren,
  isCDATA,
  isTag,
  isText,
  type ParentNode,
} from "@stll/html/nodes";
// parser-output-unchanged: imports the document AST from its package owner
import {
  type Block,
  hasInlineChildren,
  type Inline,
  type ParagraphRole,
  plainTextOf,
  projectPlainText,
  type TableCell,
} from "@stll/legal-ast/document-ast";

import type { UnitPosition } from "./opinion-class";
import type { NoteCallCounts, TextUnit } from "./outcome";
import type { WalkRanges } from "./walk-ranges";

export type PageAnchor = Extract<Inline, { type: "page-anchor" }>;

/** A paragraph role, or `body`: whatever the enclosing opinion's class is. */
export type DraftRole = ParagraphRole | "body";

// ── Whitespace ──────────────────────────────────────────

const MARKUP_SPACE = /[ \t\n\r\f]+/gu;

const collapseRuns = (
  inlines: readonly Inline[],
  state: { space: boolean },
): Inline[] => {
  const result: Inline[] = [];
  for (const node of inlines) {
    if (node.type === "text") {
      let text = node.text.replace(MARKUP_SPACE, " ");
      if (state.space && text.startsWith(" ")) {
        text = text.slice(1);
      }
      if (text !== "") {
        state.space = text.endsWith(" ");
        appendTextInline(result, text, node.anonymized === true);
      }
    } else if (node.type === "line-break") {
      state.space = true;
      result.push(node);
    } else if (hasInlineChildren(node)) {
      const children = collapseRuns(node.children, state);
      if (children.length > 0) {
        result.push({ ...node, children });
      }
    } else {
      result.push(node);
    }
  }
  return result;
};

/** Drops trailing whitespace, looking through wrappers and past anchors. */
const trimTrailing = (inlines: readonly Inline[]): Inline[] => {
  const result = [...inlines];
  const anchors: Inline[] = [];
  while (result.length > 0) {
    const last = result.at(-1);
    if (last === undefined) {
      break;
    }
    if (last.type === "page-anchor") {
      anchors.unshift(last);
      result.pop();
      continue;
    }
    if (last.type === "line-break") {
      result.pop();
      continue;
    }
    if (last.type === "text") {
      const text = last.text.trimEnd();
      if (text !== "") {
        result[result.length - 1] = { ...last, text };
        break;
      }
      result.pop();
      continue;
    }
    if (!hasInlineChildren(last)) {
      break;
    }
    const children = trimTrailing(last.children);
    if (children.length > 0) {
      result[result.length - 1] = { ...last, children };
      break;
    }
    result.pop();
  }
  return [...result, ...anchors];
};

/**
 * Markup whitespace as a reader sees it: every run one space, none at either
 * end of the block. Markup indentation is not the court's text.
 */
const collapseMarkupWhitespace = (inlines: readonly Inline[]): Inline[] =>
  trimTrailing(collapseRuns(inlines, { space: true }));

const countAnchors = (inlines: readonly Inline[]): number => {
  let count = 0;
  for (const node of inlines) {
    if (node.type === "page-anchor") {
      count += 1;
    } else if (hasInlineChildren(node)) {
      count += countAnchors(node.children);
    }
  }
  return count;
};

// ── Note calls ──────────────────────────────────────────

/**
 * The walk links a note call to a placeholder, numbered per call, because
 * a note's anchor is only known once the note itself has been walked.
 */
const NOTE_CALL_HREF = "#stll-note-call-";
/** Where the pre-pass marks a call element with its number. */
const NOTE_CALL_ATTRIBUTE = "data-stll-note-call";

/** Placeholder call links resolved to their note, or unwrapped to their words. */
const resolveNoteCalls = (
  inlines: readonly Inline[],
  hrefOf: (call: string) => string | undefined,
): Inline[] =>
  relinkInlines(inlines, (href) =>
    href.startsWith(NOTE_CALL_HREF)
      ? (hrefOf(href.slice(NOTE_CALL_HREF.length)) ?? null)
      : undefined,
  );

/** A marked call's placeholder href, read from the mark a run's copies keep. */
const noteCallHref = (element: Element): string | undefined => {
  const call = element.attribs[NOTE_CALL_ATTRIBUTE];
  return call === undefined ? undefined : `${NOTE_CALL_HREF}${call}`;
};

/**
 * Points each placeholder call at its note's anchor. A call whose note kept
 * no block has no anchor to point at and keeps its words only.
 */
const linkNoteCalls = (
  blocks: readonly Block[],
  marked: MarkedNoteCalls,
  anchors: ReadonlyMap<Element, { noteId: string; labelled: boolean }>,
): NoteCallCounts => {
  const linked = new Set<string>();
  const unanchored = new Set<string>();
  const called = new Set<Element>();
  const hrefOf = (call: string): string | undefined => {
    const note = marked.targets.get(call);
    const anchor = note === undefined ? undefined : anchors.get(note);
    if (note === undefined || anchor === undefined) {
      unanchored.add(call);
      return undefined;
    }
    linked.add(call);
    called.add(note);
    return `#${encodeURIComponent(anchor.noteId)}`;
  };
  mapBlockInlines(blocks, (inlines) => resolveNoteCalls(inlines, hrefOf));
  return {
    linked: linked.size,
    ambiguous: marked.ambiguous,
    unmatchedMarks: marked.unmatchedMarks,
    unanchored: unanchored.size,
    uncalledNotes: [...anchors].filter(
      ([note, { labelled }]) => labelled && !called.has(note),
    ).length,
  };
};

// ── Builder ─────────────────────────────────────────────

type Frame = {
  readonly id: number;
  readonly kind: TextUnit["kind"];
  readonly domType: string | null;
  readonly position: UnitPosition;
};

type UnitBuilder = ReturnType<typeof createUnitBuilder>;

const outsideFrame = (id: number): Frame => ({
  id,
  kind: "outside",
  domType: null,
  position: "row",
});

const tableBlock = ({
  rows,
  number,
  note,
  prefix,
}: {
  rows: TableCell[][];
  number: number;
  note: { label: string; noteId: string; blocks: number } | null;
  prefix: string;
}): Block => {
  let anchorId = `${prefix}-t${number}`;
  if (note !== null) {
    anchorId =
      note.blocks === 0
        ? note.noteId
        : `${note.noteId}-${String(note.blocks + 1)}`;
  }
  return {
    id: `${prefix}-b${number}`,
    anchorId,
    type: "table",
    ...(note === null
      ? {}
      : {
          note: {
            type: "footnote" as const,
            label: note.label,
            noteId: note.noteId,
          },
        }),
    rows,
    plainText: rows
      .map((row) => row.map((cell) => cell.plainText).join("\t"))
      .join("\n"),
  };
};

const buildTextUnits = (
  units: { frame: Frame; blocks: Block[] }[],
  boundaries: TextUnit["boundaries"],
): TextUnit[] =>
  units.map(({ blocks, frame }) => ({
    kind: frame.kind,
    domType: frame.domType,
    position: frame.position,
    boundaries,
    blocks,
  }));

/**
 * Numbers one opinion row's blocks under `prefix` and groups them into units:
 * a unit closes wherever the innermost opinion element changes, so a nested
 * opinion and the text after it are separate runs.
 *
 * A footnote is several paragraphs sharing one `noteId` and repeating one
 * label. Page anchors met between blocks open the next inline block; a
 * paragraph holding nothing but anchors hands them on the same way.
 */
type BuilderOptions = {
  readonly ranges?: WalkRanges | undefined;
  readonly prefix: string;
  /** XML declares separate root opinions; extra HTML wrappers cannot inherit the row class. */
  readonly rootOpinionPolicy: "single" | "multiple";
  /** The role of body text under an opinion element of this DOM type. */
  readonly bodyRole: (
    domType: string | null,
    position: UnitPosition,
  ) => ParagraphRole;
  /** Blocks this row may still emit; past it the row is over the limit. */
  readonly blockAllowance: number;
  readonly boundaries: TextUnit["boundaries"];
};
export const createUnitBuilder = ({
  ranges,
  blockAllowance,
  bodyRole,
  boundaries,
  prefix,
  rootOpinionPolicy,
}: BuilderOptions) => {
  const units: { frame: Frame; blocks: Block[] }[] = [];
  const captionFrame = outsideFrame(-1);
  const frames: Frame[] = [];
  let nextFrame = 0;
  let rootOpinions = 0;
  let outside = outsideFrame(nextFrame);
  let blockNumber = 0;
  let overLimit = false;
  let noteNumber = 0;
  let pending: PageAnchor[] = [];
  let note: { label: string; noteId: string; blocks: number } | null = null;
  const counts = { pageAnchors: 0, notes: 0 };

  const current = (): Frame => frames.at(-1) ?? outside;

  /** The next block's number, or `null` once the allowance is spent. */
  const nextBlock = (): number | null => {
    if (blockNumber >= blockAllowance) {
      overLimit = true;
      return null;
    }
    blockNumber += 1;
    return blockNumber;
  };

  const push = (block: Block) => {
    ranges?.commit(block.id);
    const caption =
      block.type === "paragraph" &&
      block.note === undefined &&
      (block.role === "front-matter" ||
        block.role === "parties" ||
        block.role === "case-number");
    const frame =
      caption && current().kind === "opinion" ? captionFrame : current();
    const last = units.at(-1);
    if (last?.frame.id === frame.id) {
      last.blocks.push(block);
    } else {
      units.push({ frame, blocks: [block] });
    }
  };

  const withPending = (inlines: Inline[]): Inline[] => {
    if (pending.length === 0) {
      return inlines;
    }
    const opened = [...pending, ...inlines];
    pending = [];
    return opened;
  };

  const resolve = (role: DraftRole): ParagraphRole =>
    role === "body" ? bodyRole(current().domType, current().position) : role;

  const paragraph = (source: Inline[], role: DraftRole) => {
    const plainText = projectPlainText(source);
    if (plainText === "") {
      // Anchors of an empty paragraph belong to the next block.
      for (const node of source) {
        if (node.type === "page-anchor") {
          pending.push(node);
        }
      }
      return;
    }
    const number = nextBlock();
    if (number === null) {
      return;
    }
    const inlines = withPending(source);
    counts.pageAnchors += countAnchors(inlines);
    const id = `${prefix}-b${number}`;
    if (note === null) {
      push({
        id,
        anchorId: `${prefix}-p${number}`,
        type: "paragraph",
        role: resolve(role),
        inlines,
        plainText,
      });
      return;
    }
    note.blocks += 1;
    push({
      id,
      anchorId:
        note.blocks === 1 ? note.noteId : `${note.noteId}-${note.blocks}`,
      type: "paragraph",
      role: resolve(role),
      note: { type: "footnote", label: note.label, noteId: note.noteId },
      inlines,
      plainText,
    });
  };

  return {
    ranges,
    enterOpinion: (domType: string | null) => {
      nextFrame += 1;
      if (frames.length === 0) {
        rootOpinions += 1;
      }
      frames.push({
        id: nextFrame,
        kind: "opinion",
        domType,
        position: (() => {
          if (frames.length > 0) {
            return "nested";
          }
          if (rootOpinions === 1 || rootOpinionPolicy === "multiple") {
            return "row";
          }
          return "sibling";
        })(),
      });
    },
    exitOpinion: () => {
      frames.pop();
      if (frames.length === 0) {
        // Text after the last opinion is a new outside run, not the caption.
        nextFrame += 1;
        outside = outsideFrame(nextFrame);
      }
    },
    /** A heading inside a note is one of its paragraphs. */
    heading: (source: Inline[]) => {
      const plainText = projectPlainText(source);
      if (note !== null || plainText === "") {
        paragraph(source, "body");
        return;
      }
      const number = nextBlock();
      if (number === null) {
        return;
      }
      const inlines = withPending(source);
      counts.pageAnchors += countAnchors(inlines);
      push({
        id: `${prefix}-b${number}`,
        anchorId: `${prefix}-h${number}`,
        type: "heading",
        level: 2,
        role: "section-heading",
        inlines,
        plainText,
      });
    },
    paragraph,
    table: (rows: TableCell[][]) => {
      const cells = rows.flat();
      const number = cells.every((cell) => cell.plainText === "")
        ? null
        : nextBlock();
      if (number === null) {
        return;
      }
      const block = tableBlock({ rows, number, note, prefix });
      if (note !== null) {
        note.blocks += 1;
      }
      push(block);
    },
    /**
     * Blocks emitted until `endNote` are one footnote, anchored at its id;
     * `endNote` tells whether it kept a block, and so has that anchor.
     */
    beginNote: (label: string, element: Element): string => {
      ranges?.begin(element, note !== null);
      noteNumber += 1;
      note = { label, noteId: `${prefix}-fn${noteNumber}`, blocks: 0 };
      return note.noteId;
    },
    endNote: (): boolean => {
      const kept = note !== null && note.blocks > 0;
      if (note) {
        const last = kept ? units.at(-1)?.blocks.at(-1) : undefined;
        ranges?.endNote(note.noteId, last);
      }
      counts.notes += kept ? 1 : 0;
      note = null;
      return kept;
    },
    /** The blocks emitted so far. */
    blocks: (): Block[] => units.flatMap((unit) => unit.blocks),
    finish: (): {
      units: TextUnit[];
      pageAnchors: number;
      notes: number;
      overLimit: boolean;
    } => {
      const last = units.at(-1)?.blocks.at(-1);
      if (pending.length > 0 && last !== undefined && "inlines" in last) {
        // Anchors after the last block close it.
        pushEach(last.inlines, pending);
        counts.pageAnchors += pending.length;
        pending = [];
      }
      ranges?.finish(last?.id);
      // Only the row's own first opinion can open with its root title.
      return {
        units: buildTextUnits(units, boundaries),
        ...counts,
        overLimit,
      };
    },
  };
};

// ── DOM walk ────────────────────────────────────────────

/** What a format's elements mean at the block level. */
export type BodyVocabulary = {
  /** Positively identified page furniture; excluded from the source snapshot. */
  readonly excluded?: (element: Element) => boolean;
  /** Elements that are one paragraph each, by role. */
  readonly paragraphs: Readonly<Record<string, DraftRole>>;
  /**
   * An element whose attributes, not its name, give it a block meaning: a
   * paragraph role, or `heading`. Consulted before `paragraphs`.
   */
  readonly semantics?: (element: Element) => DraftRole | "heading" | undefined;
  /** Elements printed as an opinion's heading (an author line). */
  readonly headings: ReadonlySet<string>;
  /** Elements that only group blocks. */
  readonly containers: ReadonlySet<string>;
  /** Elements that are inline wherever they occur. */
  readonly inlines: ReadonlySet<string>;
  /** A structural opinion, with the publisher's type for it. */
  readonly opinion: (element: Element) => { domType: string | null } | null;
  /** A footnote, with its printed mark. */
  readonly footnote: (element: Element) => { label: string } | null;
  /** Inside a footnote, the element that only links back to its callout. */
  readonly backlink: (element: Element) => boolean;
  readonly pageAnchor: (element: Element) => PageAnchor | undefined;
  /**
   * A printed call to a note: the id it links to, or only its printed mark.
   * Absent, calls stay plain text.
   */
  readonly noteCall?: (element: Element) => NoteCall | null;
  readonly recordCall?: (call: Element, note: Element) => void;
  /** The ids a note can be linked to by. Absent, only its own `id`. */
  readonly noteIds?: (element: Element) => readonly string[];
};

/** How a printed note call names its note. */
export type NoteCall =
  | { readonly kind: "target"; readonly id: string }
  | { readonly kind: "mark"; readonly mark: string };

/** A printed note mark as written, without spacing or enclosing brackets. */
const noteMarkOf = (printed: string): string =>
  printed
    .replace(/\s+/gu, "")
    .replace(/^\[(.+)\]$/u, "$1")
    .replace(/^\((.+)\)$/u, "$1");

type MarkedNoteCalls = {
  /** Each marked call's note, by the call's number. */
  readonly targets: Map<string, Element>;
  /** Calls that fit several notes. */
  ambiguous: number;
  /** Printed marks that fit no note. */
  unmatchedMarks: number;
};

/**
 * Marks every note call below `root` that names exactly one note, and
 * returns each mark's note. A call by id needs one note with that id; a
 * call by its printed mark needs one note with that mark in its opinion,
 * or, when its opinion has none, in the whole document. Calls inside notes
 * and calls that fit no note or several stay plain text: a call is never
 * linked by guess.
 */
const markNoteCalls = (
  root: ParentNode,
  vocabulary: BodyVocabulary,
): MarkedNoteCalls => {
  const result = {
    targets: new Map<string, Element>(),
    ambiguous: 0,
    unmatchedMarks: 0,
  };
  const elements: Element[] = [];
  const collect = (parent: ParentNode) => {
    for (const child of parent.children) {
      if (isTag(child)) {
        if (Object.hasOwn(child.attribs, NOTE_CALL_ATTRIBUTE)) {
          // A publisher's own attribute of the same name is not a call.
          const { [NOTE_CALL_ATTRIBUTE]: _forged, ...attribs } = child.attribs;
          child.attribs = attribs;
        }
        // The walk never reads script or style content.
        if (!isExcludedHtmlTag(nameOf(child))) {
          elements.push(child);
          collect(child);
        }
      }
    }
  };
  collect(root);
  const { noteCall } = vocabulary;
  if (noteCall === undefined) {
    return result;
  }
  const notes = new Set<Element>();
  const byId = new Map<string, Element[]>();
  const byScopeMark = new Map<ParentNode, Map<string, Element[]>>();
  const byMark = new Map<string, Element[]>();
  const add = <K>(map: Map<K, Element[]>, key: K, note: Element) => {
    const list = map.get(key);
    if (list === undefined) {
      map.set(key, [note]);
    } else if (list.length === 1 && list[0] !== note) {
      list.push(note);
    }
  };
  const scopeOf = (element: Element): ParentNode => {
    let parent = element.parent;
    while (parent !== null && parent !== root && isTag(parent)) {
      if (vocabulary.opinion(parent) !== null) {
        return parent;
      }
      parent = parent.parent;
    }
    return root;
  };
  const hasAncestor = (
    element: Element,
    test: (parent: Element) => boolean,
  ): boolean => {
    let parent = element.parent;
    while (parent !== null && parent !== root && isTag(parent)) {
      if (test(parent)) {
        return true;
      }
      parent = parent.parent;
    }
    return false;
  };
  const calls = new Set<Element>();
  const holdsParagraphs = (element: Element): boolean =>
    element.children.some(
      (child) =>
        isTag(child) &&
        (Object.hasOwn(vocabulary.paragraphs, nameOf(child)) ||
          vocabulary.headings.has(nameOf(child)) ||
          vocabulary.containers.has(nameOf(child)) ||
          nameOf(child) === "table" ||
          holdsParagraphs(child)),
    );
  for (const element of elements) {
    const footnote = vocabulary.footnote(element);
    // A table's cells flow their content inline: a note there is no note.
    if (
      footnote === null ||
      vocabulary.excluded?.(element) === true ||
      hasAncestor(element, (parent) => nameOf(parent) === "table")
    ) {
      continue;
    }
    notes.add(element);
    const ids =
      vocabulary.noteIds?.(element) ??
      (element.attribs["id"] === undefined ? [] : [element.attribs["id"]]);
    for (const id of ids) {
      add(byId, id, element);
    }
    const mark = noteMarkOf(footnote.label);
    if (mark !== "") {
      const scope = scopeOf(element);
      const marks = byScopeMark.get(scope) ?? new Map<string, Element[]>();
      byScopeMark.set(scope, marks);
      add(marks, mark, element);
      add(byMark, mark, element);
    }
  }
  const candidates = (call: NoteCall, element: Element): Element[] => {
    if (call.kind === "target") {
      return byId.get(call.id) ?? [];
    }
    const mark = noteMarkOf(call.mark);
    return mark === ""
      ? []
      : (byScopeMark.get(scopeOf(element))?.get(mark) ??
          byMark.get(mark) ??
          []);
  };
  for (const element of elements) {
    const call = noteCall(element);
    // A call inside a note or inside another call is not a call of its own;
    // an element holding paragraphs is walked as blocks, never as a call.
    if (
      call === null ||
      notes.has(element) ||
      holdsParagraphs(element) ||
      hasAncestor(element, (parent) => notes.has(parent) || calls.has(parent))
    ) {
      continue;
    }
    const matches = candidates(call, element);
    const note = matches.at(0);
    if (note === undefined) {
      // An in-document link to something else is not a note call.
      result.unmatchedMarks += call.kind === "mark" ? 1 : 0;
      continue;
    }
    if (matches.length > 1) {
      result.ambiguous += 1;
      continue;
    }
    const printed = noteMarkOf(courtListenerNodeText(element));
    const label = noteMarkOf(vocabulary.footnote(note)?.label ?? "");
    if (!printed || (label && printed !== label)) {
      continue;
    }
    const number = String(result.targets.size + 1);
    element.attribs[NOTE_CALL_ATTRIBUTE] = number;
    result.targets.set(number, note);
    calls.add(element);
    if (call.kind === "target") {
      vocabulary.recordCall?.(element, note);
    }
  }
  return result;
};

/** An element's name without its namespace prefix, lower-cased. */
const nameOf = (element: Element): string =>
  (element.name.split(":").at(-1) ?? element.name).toLowerCase();

/** The parts of a table below the table itself. */
const TABLE_PARTS = new Set([
  "caption",
  "col",
  "colgroup",
  "colspec",
  "tbody",
  "td",
  "tfoot",
  "tgroup",
  "th",
  "thead",
  "tr",
]);

/** A row's cell elements. */
const CELLS = new Set(["td", "th"]);

/** A table's row groups, the CALS `tgroup` among them. */
const ROW_GROUPS = new Set(["tbody", "tfoot", "tgroup", "thead"]);

/**
 * Elements that render a picture, a formula or embedded content rather than
 * text. None is declared decorative, so each holds the opinion for its asset.
 */
const GRAPHICS = new Set([
  "canvas",
  "embed",
  "iframe",
  "image",
  "img",
  "math",
  "object",
  "picture",
  "svg",
  "video",
]);

/** A node's text with no markup, CDATA included. */
export const courtListenerNodeText = (node: AnyNode): string => {
  if (isText(node)) {
    return node.data;
  }
  return hasChildren(node)
    ? node.children.map(courtListenerNodeText).join("")
    : "";
};

/**
 * Replaces every CDATA section below `root` with a text node of its
 * content, so every walk reads it where it stands: CDATA is text in XML.
 */
export const cdataAsText = (root: ParentNode): void => {
  const stack: ParentNode[] = [root];
  while (stack.length > 0) {
    const parent = stack.pop();
    if (parent === undefined) {
      break;
    }
    for (const [index, child] of parent.children.entries()) {
      if (isCDATA(child)) {
        const text = createText(courtListenerNodeText(child));
        text.parent = parent;
        text.prev = child.prev;
        text.next = child.next;
        if (child.prev !== null) {
          child.prev.next = text;
        }
        if (child.next !== null) {
          child.next.prev = text;
        }
        parent.children[index] = text;
      } else if (hasChildren(child)) {
        stack.push(child);
      }
    }
  }
};

/** The graphic constructs below `root`, by element name. */
export const graphicsIn = (root: ParentNode): Record<string, number> => {
  const found = new Map<string, number>();
  const stack: AnyNode[] = [...root.children];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node === undefined) {
      break;
    }
    if (isTag(node) && GRAPHICS.has(nameOf(node))) {
      const name = nameOf(node);
      found.set(name, (found.get(name) ?? 0) + 1);
    }
    if (hasChildren(node)) {
      for (const child of node.children) {
        stack.push(child);
      }
    }
  }
  return Object.fromEntries(found);
};

/**
 * The source's visible text, read from the markup without the block walk:
 * every text node in document order less script, style and the declared
 * removals (printed page labels, note backlinks), broken into paragraphs at
 * every element that is not inline.
 */
export const sourceTextOf = (
  root: ParentNode,
  vocabulary: BodyVocabulary,
): {
  readonly printed: string;
  readonly paragraphs: readonly string[];
  readonly paginationCharacters: number;
  readonly backlinkCharacters: number;
} => {
  const paragraphs: string[] = [];
  let printedText = "";
  let current = "";
  let paginationCharacters = 0;
  let backlinkCharacters = 0;
  const close = () => {
    if (current.trim() !== "") {
      paragraphs.push(current);
    }
    current = "";
  };
  const visit = (node: AnyNode, inNote: boolean) => {
    if (isText(node) || isCDATA(node)) {
      const value = courtListenerNodeText(node);
      current += value;
      printedText += value;
      return;
    }
    if (
      !isTag(node) ||
      isExcludedHtmlTag(nameOf(node)) ||
      vocabulary.excluded?.(node)
    ) {
      return;
    }
    const anchor = vocabulary.pageAnchor(node);
    if (anchor !== undefined) {
      // Only the printed page (`*123`) leaves the text: anything more a
      // marker holds stays in the source, where the block walk has lost it.
      const markerText = courtListenerNodeText(node);
      printedText += markerText;
      const printed = markerText.replace(/\s+/gu, "");
      const label = `*${anchor.label}`;
      const rest = printed.startsWith(label)
        ? printed.slice(label.length)
        : printed.replace(/^\*?/u, "").replace(anchor.label, "");
      paginationCharacters += printed.length - rest.length;
      if (rest !== "") {
        current += ` ${rest} `;
      } else if (/^\s|\s$/u.test(markerText)) {
        // walkInlines retains a separator owned by either edge of the marker.
        current += " ";
      }
      return;
    }
    if (inNote && vocabulary.backlink(node)) {
      const value = courtListenerNodeText(node);
      printedText += value;
      backlinkCharacters += value.trim().length;
      return;
    }
    const name = nameOf(node);
    if (name === "br") {
      current += " ";
      return;
    }
    const inline = vocabulary.inlines.has(name);
    if (!inline) {
      close();
    }
    const note = vocabulary.footnote(node) !== null;
    for (const child of node.children) {
      visit(child, note);
    }
    if (!inline) {
      close();
    }
  };
  for (const child of root.children) {
    visit(child, false);
  }
  close();
  return {
    printed: printedText,
    paragraphs,
    paginationCharacters,
    backlinkCharacters,
  };
};

export const publishedBlockText = (block: Block): string => {
  switch (block.type) {
    case "table":
      return block.rows
        .flat()
        .map(({ inlines }) => plainTextOf(inlines))
        .join(" ");
    case "image":
      return block.plainText;
    case "heading":
    case "paragraph":
      return plainTextOf(block.inlines);
    default: {
      block satisfies never;
      return panic(`Unhandled block: ${String(block)}`);
    }
  }
};

/**
 * Whether the blocks hold exactly the source's visible characters, in the
 * source's order. Whitespace is layout and not compared; a character lost,
 * repeated or moved anywhere fails it, however small against the rest.
 */
export const conservesText = (
  source: string,
  units: readonly TextUnit[],
): boolean => {
  const visibleSource = source.replace(/\s/gu, "");
  const visibleBlocks = units
    .flatMap(({ blocks }) => blocks.map(publishedBlockText))
    .join(" ")
    .replace(/\s/gu, "");
  return visibleSource === visibleBlocks;
};

/**
 * Walks tables into `builder`: each grid as table blocks, and everything
 * else visible in a table (a caption, text between rows) as paragraphs
 * beside the grid, in document order.
 */
const createTableWalker = ({
  builder,
  isBlock,
  readRun,
  vocabulary,
}: {
  readonly builder: UnitBuilder;
  readonly isBlock: (element: Element) => boolean;
  readonly readRun: (nodes: readonly AnyNode[]) => Inline[];
  readonly vocabulary: BodyVocabulary;
}) => {
  /**
   * An element's text as one inline run, with a line break wherever a block
   * inside it ends: a cell holding paragraphs or a nested table keeps its
   * parts apart instead of welding their words together.
   */
  const flowInlines = (element: Element): Inline[] => {
    const parts: Inline[][] = [];
    let run: AnyNode[] = [];
    const flush = () => {
      if (run.length > 0) {
        parts.push(readRun(run));
        run = [];
      }
    };
    for (const child of element.children) {
      if (isText(child)) {
        run.push(child);
        continue;
      }
      if (!isTag(child) || isExcludedHtmlTag(nameOf(child))) {
        continue;
      }
      if (vocabulary.pageAnchor(child) !== undefined || !isBlock(child)) {
        run.push(child);
        continue;
      }
      flush();
      parts.push(flowInlines(child));
    }
    flush();
    const flowed: Inline[] = [];
    for (const part of parts) {
      if (part.length === 0) {
        continue;
      }
      if (flowed.length > 0) {
        flowed.push({ type: "line-break" });
      }
      pushEach(flowed, part);
    }
    return flowed;
  };

  const cellOf = (cell: AnyNode): TableCell | null => {
    if (isText(cell)) {
      builder.ranges?.visit([cell], vocabulary.pageAnchor);
      const inlines = collapseMarkupWhitespace([
        { type: "text", text: cell.data },
      ]);
      return inlines.length === 0
        ? null
        : { inlines, plainText: projectPlainText(inlines) };
    }
    if (!isTag(cell) || isExcludedHtmlTag(nameOf(cell))) {
      return null;
    }
    const inlines = flowInlines(cell);
    builder.ranges?.through(cell);
    const colSpanResult = parseIntegerToken(cell.attribs["colspan"]?.trim(), {
      sign: "unsigned",
      min: 2,
    });
    const rowSpanResult = parseIntegerToken(cell.attribs["rowspan"]?.trim(), {
      sign: "unsigned",
      min: 2,
    });
    return {
      inlines,
      plainText: projectPlainText(inlines),
      ...(colSpanResult.isOk() ? { colSpan: colSpanResult.value } : {}),
      ...(rowSpanResult.isOk() ? { rowSpan: rowSpanResult.value } : {}),
      ...(nameOf(cell) === "th" ? { header: true as const } : {}),
    };
  };

  /**
   * A table's grid as table blocks, and everything else visible in it (a
   * caption, text between rows) as paragraphs beside the grid, in document
   * order. Text a row holds outside its cells becomes a cell of its own.
   */
  const walkTable = (table: Element, inherited: DraftRole) => {
    let rows: TableCell[][] = [];
    const flushRows = () => {
      if (rows.length > 0) {
        builder.table(rows);
        rows = [];
      }
    };
    const visitRows = (container: Element) => {
      for (const child of container.children) {
        if (isText(child)) {
          if (child.data.trim() !== "") {
            flushRows();
            builder.paragraph(readRun([child]), inherited);
          }
          continue;
        }
        if (!isTag(child) || isExcludedHtmlTag(nameOf(child))) {
          continue;
        }
        const name = nameOf(child);
        if (name === "tr") {
          rows.push(
            child.children.flatMap((cell) => {
              const read = cellOf(cell);
              if (read) {
                builder.ranges?.finishCell();
              }
              return read === null ? [] : [read];
            }),
          );
        } else if (ROW_GROUPS.has(name)) {
          visitRows(child);
        } else if (name === "caption") {
          flushRows();
          builder.paragraph(flowInlines(child), inherited);
        } else if (
          !CELLS.has(name) &&
          courtListenerNodeText(child).trim() === ""
        ) {
          // Column declarations and other empty parts carry no text.
        } else {
          flushRows();
          builder.paragraph(flowInlines(child), inherited);
        }
      }
    };
    visitRows(table);
    flushRows();
  };

  return walkTable;
};

type WalkedBody = {
  readonly unknownConstructs: Record<string, number>;
  readonly noteCalls: NoteCallCounts;
};

/**
 * Walks `root`'s children into `builder`. Every visible element contributes
 * its text somewhere: an element outside the vocabulary is walked as a
 * container when it holds blocks and read as an `unknown` paragraph when it
 * does not, and counted either way.
 */
const preformatted = (nodes: readonly Inline[]): Inline[] =>
  nodes.flatMap((node): Inline[] => {
    if (hasInlineChildren(node)) {
      return [{ ...node, children: preformatted(node.children) }];
    }
    if (node.type !== "text") {
      return [node];
    }
    return node.text
      .replace(/\r\n?/gu, "\n")
      .split("\n")
      .flatMap((text, index): Inline[] => {
        const result: Inline[] = [];
        if (index > 0) {
          result.push({ type: "line-break" });
        }
        if (text !== "") {
          result.push({ ...node, text });
        }
        return result;
      });
  });

export const walkBody = ({
  scripts,
  $,
  builder,
  root,
  vocabulary,
}: {
  readonly $: cheerio.CheerioAPI;
  readonly root: ParentNode;
  readonly vocabulary: BodyVocabulary;
  readonly builder: UnitBuilder;
  readonly scripts: ScriptPolicy;
}): WalkedBody => {
  const unknownConstructs = new Map<string, number>();
  const noteCalls = markNoteCalls(root, vocabulary);
  /** Each walked note that kept a block, by its element. */
  const noteAnchors = new Map<Element, { noteId: string; labelled: boolean }>();
  const inlineOptions = {
    scripts,
    // Publisher links are provenance, not Stella links: their words stay.
    sanitizeHref: () => undefined,
    pageAnchor: vocabulary.pageAnchor,
    // Read from the mark, which a run's copied elements keep.
    noteCall: noteCallHref,
  };
  const containsBlock = new WeakMap<Element, boolean>();

  const isInline = (element: Element): boolean => {
    const name = nameOf(element);
    return vocabulary.inlines.has(name) || name === "br";
  };

  const isKnownBlock = (element: Element): boolean => {
    const name = nameOf(element);
    return (
      vocabulary.containers.has(name) ||
      vocabulary.headings.has(name) ||
      vocabulary.semantics?.(element) !== undefined ||
      Object.hasOwn(vocabulary.paragraphs, name) ||
      name === "table" ||
      vocabulary.opinion(element) !== null ||
      vocabulary.footnote(element) !== null
    );
  };

  const isKnown = (element: Element): boolean =>
    isInline(element) ||
    isKnownBlock(element) ||
    TABLE_PARTS.has(nameOf(element));

  /** Whether a declared block element sits anywhere below `element`. */
  const holdsBlocks = (element: Element): boolean => {
    const cached = containsBlock.get(element);
    if (cached !== undefined) {
      return cached;
    }
    const holds = element.children.some(
      (child) => isTag(child) && (isKnownBlock(child) || holdsBlocks(child)),
    );
    containsBlock.set(element, holds);
    return holds;
  };

  /**
   * At the block level an undeclared element is a block of its own: merged
   * into a neighbouring run its text would read as that run's.
   */
  const isBlock = (element: Element): boolean =>
    !isInline(element) || holdsBlocks(element);

  const count = (element: Element) => {
    const name = nameOf(element);
    unknownConstructs.set(name, (unknownConstructs.get(name) ?? 0) + 1);
  };

  const readInlines = (
    element: Element,
    original?: readonly AnyNode[],
  ): Inline[] => {
    builder.ranges?.through(original?.at(-1) ?? element);
    builder.ranges?.visit(original ?? element.children, vocabulary.pageAnchor);
    const inlines = walkInlines($, $(element), inlineOptions);
    return nameOf(element) === "pre"
      ? preformatted(inlines)
      : collapseMarkupWhitespace(inlines);
  };

  const readRun = (nodes: readonly AnyNode[]): Inline[] => {
    const wrapper = $("<cl-run></cl-run>");
    for (const node of nodes) {
      wrapper.append($(node).clone());
    }
    const [element] = wrapper.toArray();
    return element !== undefined && isTag(element)
      ? readInlines(element, nodes)
      : [];
  };

  const countInlineUnknowns = (element: Element) => {
    for (const child of element.children) {
      if (isTag(child)) {
        if (!isKnown(child)) {
          count(child);
        }
        countInlineUnknowns(child);
      }
    }
  };

  const walkContainer = (
    container: ParentNode,
    inherited: DraftRole,
    skip: (element: Element) => boolean = () => false,
  ) => {
    let run: AnyNode[] = [];
    const flush = () => {
      if (run.length > 0) {
        builder.paragraph(readRun(run), inherited);
        run = [];
      }
    };
    for (const child of container.children) {
      if (isText(child)) {
        run.push(child);
        continue;
      }
      if (!isTag(child) || isExcludedHtmlTag(nameOf(child)) || skip(child)) {
        continue;
      }
      if (vocabulary.pageAnchor(child) !== undefined || !isBlock(child)) {
        countInlineUnknowns(child);
        run.push(child);
        continue;
      }
      flush();
      walkBlock(child, inherited);
    }
    flush();
  };

  const walkNote = (element: Element, label: string, inherited: DraftRole) => {
    const noteId = builder.beginNote(label, element);
    walkContainer(element, inherited, (child) => {
      if (!vocabulary.backlink(child)) {
        return false;
      }
      builder.ranges?.add(child, {
        kind: "return",
        sourceId: element.attribs["id"] ?? "",
        call: child.attribs["href"]?.slice(1) ?? "",
        label: courtListenerNodeText(child).trim(),
      });
      return true;
    });
    if (builder.endNote()) {
      noteAnchors.set(element, { noteId, labelled: noteMarkOf(label) !== "" });
    }
  };

  const walkTable = createTableWalker({
    builder,
    isBlock,
    readRun,
    vocabulary,
  });

  const walkBlock = (element: Element, inherited: DraftRole) => {
    const name = nameOf(element);
    const opinion = vocabulary.opinion(element);
    if (opinion !== null) {
      builder.enterOpinion(opinion.domType);
      walkContainer(element, "body");
      builder.exitOpinion();
      return;
    }
    const footnote = vocabulary.footnote(element);
    if (footnote !== null) {
      walkNote(element, footnote.label, inherited);
      return;
    }
    if (name === "table") {
      walkTable(element, inherited);
      return;
    }
    const semantic = vocabulary.semantics?.(element);
    const heading =
      semantic === "heading" ||
      (semantic === undefined && vocabulary.headings.has(name));
    if (heading && !holdsBlocks(element)) {
      countInlineUnknowns(element);
      builder.heading(readInlines(element));
      return;
    }
    const declared =
      semantic === undefined || semantic === "heading"
        ? vocabulary.paragraphs[name]
        : semantic;
    const role: DraftRole =
      declared === undefined || declared === "body" ? inherited : declared;
    if (!isKnown(element)) {
      count(element);
    }
    if (vocabulary.containers.has(name) || holdsBlocks(element)) {
      walkContainer(element, role);
      return;
    }
    countInlineUnknowns(element);
    builder.paragraph(
      readInlines(element),
      isKnown(element) ? role : "unknown",
    );
  };

  walkContainer(root, "body");
  return {
    unknownConstructs: Object.fromEntries(unknownConstructs),
    noteCalls: linkNoteCalls(builder.blocks(), noteCalls, noteAnchors),
  };
};
