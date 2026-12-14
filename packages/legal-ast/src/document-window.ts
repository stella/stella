import * as v from "valibot";

import {
  type Block,
  documentParts,
  type HeadingBlock,
} from "./document-ast.js";

/**
 * How much of a document a read carries. `whole` is the document as stored;
 * `head` is its opening blocks within a byte budget, cut at a block
 * boundary, followed by the headings after the cut so a reader can still show
 * the whole structure. A page rendered on a server reads the head, so what one
 * render holds is bounded by the budget rather than by the document; the
 * browser reads the whole document afterwards.
 */
export const DOCUMENT_WINDOW_KIND = {
  whole: "whole",
  head: "head",
} as const;

export type DocumentWindowKind =
  (typeof DOCUMENT_WINDOW_KIND)[keyof typeof DOCUMENT_WINDOW_KIND];

/**
 * A head read's blocks are the document's first `headBlockCount` blocks,
 * then headings from later in the document (every one of them when
 * `outlineComplete`, else the first ones that fit the outline budget).
 */
export type DocumentHeadWindow = {
  kind: typeof DOCUMENT_WINDOW_KIND.head;
  /** How many of the read's blocks are the document's opening. */
  headBlockCount: number;
  /** Blocks the whole document holds. */
  blockCount: number;
  /** Characters the whole plain text holds, when the read carries text. */
  fulltextLength: number | null;
  outlineComplete: boolean;
};

export type DocumentWindow =
  { kind: typeof DOCUMENT_WINDOW_KIND.whole } | DocumentHeadWindow;

const countSchema = v.pipe(v.number(), v.integer(), v.minValue(0));

export const documentWindowSchema = v.variant("kind", [
  v.object({ kind: v.literal(DOCUMENT_WINDOW_KIND.whole) }),
  v.object({
    kind: v.literal(DOCUMENT_WINDOW_KIND.head),
    headBlockCount: countSchema,
    blockCount: countSchema,
    fulltextLength: v.nullable(countSchema),
    outlineComplete: v.boolean(),
  }),
]) satisfies v.GenericSchema<DocumentWindow>;

/**
 * The `window` a document read takes. Absent reads the whole document; a
 * page rendered on a server asks for `head`.
 */
export const documentWindowQuerySchema = v.optional(
  v.picklist(Object.values(DOCUMENT_WINDOW_KIND)),
  DOCUMENT_WINDOW_KIND.whole,
);

export const WHOLE_DOCUMENT_WINDOW = {
  kind: DOCUMENT_WINDOW_KIND.whole,
} as const satisfies DocumentWindow;

export type DocumentWindowBudget = {
  /** UTF-8 bytes the head's blocks and text may serialize to, together. */
  headBytes: number;
  /** UTF-8 bytes the later headings may serialize to, together. */
  outlineBytes: number;
};

/**
 * The window a page rendered on a server reads. Measured on the web
 * server's render path, one render holds about a hundred times the JSON
 * bytes of the document it renders (the parsed read, the dehydrated query
 * state, the markup), so this keeps one render to tens of megabytes however
 * long the document is.
 */
export const SERVER_RENDER_DOCUMENT_WINDOW = {
  headBytes: 224 * 1024,
  outlineBytes: 64 * 1024,
} as const satisfies DocumentWindowBudget;

const encoder = new TextEncoder();

/** UTF-8 bytes of a value's JSON form: what it costs on the wire. */
export const serializedBytes = (value: unknown): number =>
  encoder.encode(JSON.stringify(value)).byteLength;

/**
 * Take items from the front while their serialized sizes fit the budget.
 * Stops at the first item that does not fit: a window is a prefix, so a
 * smaller item after a large one is never pulled forward.
 */
const takeWithin = <T>(
  items: readonly T[],
  budget: number,
): { taken: T[]; bytes: number } => {
  const taken: T[] = [];
  let bytes = 0;
  for (const item of items) {
    const size = serializedBytes(item);
    if (bytes + size > budget) {
      break;
    }
    taken.push(item);
    bytes += size;
  }
  return { taken, bytes };
};

const isHeading = (block: Block): block is HeadingBlock =>
  block.type === "heading";

/**
 * What a window reads of a document AST: its blocks and their types. A
 * parsed `DocumentAst` and its wire form (`WireDocumentAst`, without the
 * derivable plain text) both are one, so either is bounded by what it costs
 * as it is sent.
 */
type WindowableBlocks = readonly { type: string }[];

type WindowableEdition = { sourceRowId: string; blocks: WindowableBlocks };

export type WindowableAst = {
  blocks: WindowableBlocks;
  furtherEditions?: readonly WindowableEdition[];
};

const editionBytesWithin = (
  editions: readonly WindowableEdition[],
  budget: number,
): number | null => {
  if (editions.length === 0) {
    return 0;
  }
  // Measure the array and each row's envelope separately so the window need
  // not serialize a whole edition whose opening already exhausts the budget.
  let bytes = 2 + editions.length - 1;
  for (const { sourceRowId, blocks } of editions) {
    bytes +=
      serializedBytes({ sourceRowId, blocks: [] }) +
      Math.max(0, blocks.length - 1);
    for (const block of blocks) {
      if (bytes > budget) {
        return null;
      }
      bytes += serializedBytes(block);
    }
  }
  return bytes <= budget ? bytes : null;
};

type Windowed<TAst extends WindowableAst> = Omit<TAst, "furtherEditions"> & {
  furtherEditions?: NonNullable<TAst["furtherEditions"]>;
};

type AstWindow<TAst extends WindowableAst> = {
  ast: Windowed<TAst>;
  omittedEditions: number;
  blockCount: number;
  /** Serialized bytes of the head's blocks (the later headings excluded). */
  headBytes: number;
  headBlockCount: number;
  outlineComplete: boolean;
};

/**
 * Bound a document to a head and the headings after it. A document whose
 * blocks fit the head budget is returned whole, so most reads never change;
 * a longer one keeps the blocks before the first one that does not fit, then
 * the headings after the cut up to the outline budget.
 *
 * The head's blocks serialize to at most `headBytes`, and the later headings
 * to at most `outlineBytes`, by construction: both are prefixes chosen by
 * summing the sizes they are measured with.
 */
export const windowDocumentAst = <TAst extends WindowableAst>(
  ast: TAst,
  budget: DocumentWindowBudget,
): AstWindow<TAst> => {
  const { primary, editions } = documentParts(ast);
  const head = takeWithin(primary, budget.headBytes);
  const primaryFits = head.taken.length === primary.length;
  const blockCount = editions.reduce(
    (count, { blocks }) => count + blocks.length,
    primary.length,
  );
  const editionBytes = primaryFits
    ? editionBytesWithin(editions, budget.headBytes - head.bytes)
    : null;
  if (editionBytes !== null) {
    return {
      ast,
      omittedEditions: 0,
      blockCount,
      headBytes: head.bytes + editionBytes,
      headBlockCount: primary.length,
      outlineComplete: true,
    };
  }
  // A head read leaves further editions for the whole read after hydration.
  const laterHeadings = primary
    .slice(head.taken.length)
    .filter((block) => block.type === "heading");
  const outline = takeWithin(laterHeadings, budget.outlineBytes);
  const { furtherEditions: _editions, ...base } = ast;
  const partial = { ...base, blocks: [...head.taken, ...outline.taken] };
  return {
    ast: partial,
    omittedEditions: editions.length,
    blockCount,
    headBytes: head.bytes,
    headBlockCount: head.taken.length,
    outlineComplete: outline.taken.length === laterHeadings.length,
  };
};

/** What a text costs on the wire as a JSON string: its escapes, not its quotes. */
export const serializedTextBytes = (text: string): number =>
  serializedBytes(text) - 2;

/** Control characters JSON writes as a two-byte escape (`\b`, `\t`, `\n`, `\f`, `\r`). */
const SHORT_ESCAPES: ReadonlySet<number> = new Set([
  0x08, 0x09, 0x0a, 0x0c, 0x0d,
]);

/** What one code point costs in a JSON string, in UTF-8 bytes. */
const serializedCodePointBytes = (point: number): number => {
  if (point === 0x22 || point === 0x5c) {
    return 2;
  }
  if (point < 0x20) {
    return SHORT_ESCAPES.has(point) ? 2 : 6;
  }
  if (point < 0x80) {
    return 1;
  }
  if (point < 0x8_00) {
    return 2;
  }
  if (point >= 0xd8_00 && point <= 0xdf_ff) {
    // A lone surrogate is written as a `\uXXXX` escape.
    return 6;
  }
  return point < 0x1_00_00 ? 3 : 4;
};

/**
 * Bound a plain text to a byte budget, as it serializes (escapes counted),
 * cut at the last line break that fits (a paragraph stays whole) or, in a
 * text with none past its first character, at the last whole code point
 * that fits (a cut never leaves an empty text that could hold more). Null when the
 * whole text fits. One pass, and no further than the budget.
 */
const cutFulltext = (text: string, budgetBytes: number): string | null => {
  let bytes = 0;
  let lastBreak = -1;
  for (let index = 0; index < text.length;) {
    const point = text.codePointAt(index) ?? 0;
    bytes += serializedCodePointBytes(point);
    if (bytes > budgetBytes) {
      return text.slice(0, lastBreak > 0 ? lastBreak : index);
    }
    if (point === 0x0a) {
      lastBreak = index;
    }
    index += point > 0xff_ff ? 2 : 1;
  }
  return null;
};

export type DocumentText<TAst extends WindowableAst> = {
  documentAst: TAst | null;
  fulltext: string | null;
};

/**
 * Bound a read's document, its parsed blocks and its plain text together:
 * the blocks to `budget.headBytes`, the text to what the blocks leave of it,
 * and the later headings to `budget.outlineBytes`. A read that fits is
 * returned unchanged with a `whole` window.
 */
export const windowDocumentText = <TAst extends WindowableAst>(
  read: DocumentText<TAst>,
  budget: DocumentWindowBudget,
): DocumentText<Windowed<TAst>> & { documentWindow: DocumentWindow } => {
  const ast =
    read.documentAst === null
      ? null
      : windowDocumentAst(read.documentAst, budget);
  const remaining = budget.headBytes - (ast?.headBytes ?? 0);
  const cutText =
    read.fulltext === null ? null : cutFulltext(read.fulltext, remaining);
  const blockCount = ast?.blockCount ?? 0;
  const headBlockCount = ast?.headBlockCount ?? 0;
  const primaryBlockCount = read.documentAst?.blocks.length ?? 0;
  if (
    headBlockCount === primaryBlockCount &&
    (ast?.omittedEditions ?? 0) === 0 &&
    cutText === null
  ) {
    return { ...read, documentWindow: WHOLE_DOCUMENT_WINDOW };
  }
  return {
    documentAst: ast?.ast ?? null,
    fulltext: cutText ?? read.fulltext,
    documentWindow: {
      kind: DOCUMENT_WINDOW_KIND.head,
      headBlockCount,
      blockCount,
      fulltextLength: read.fulltext === null ? null : read.fulltext.length,
      outlineComplete: ast?.outlineComplete ?? true,
    },
  };
};

/**
 * A head read's blocks, split back into the document's opening and the
 * headings after it. A whole read is all head.
 */
export const documentHeadParts = (
  blocks: readonly Block[],
  window: DocumentWindow,
): { head: Block[]; laterHeadings: HeadingBlock[] } =>
  window.kind === DOCUMENT_WINDOW_KIND.whole
    ? { head: [...blocks], laterHeadings: [] }
    : {
        head: blocks.slice(0, window.headBlockCount),
        laterHeadings: blocks.slice(window.headBlockCount).filter(isHeading),
      };
