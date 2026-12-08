import * as v from "valibot";

import type { Block, DocumentAst, HeadingBlock } from "./document-ast.js";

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
 * long the act is.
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

type AstWindow<TAst extends DocumentAst> = {
  ast: TAst;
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
export const windowDocumentAst = <TAst extends DocumentAst>(
  ast: TAst,
  budget: DocumentWindowBudget,
): AstWindow<TAst> => {
  const head = takeWithin(ast.blocks, budget.headBytes);
  if (head.taken.length === ast.blocks.length) {
    return {
      ast,
      headBytes: head.bytes,
      headBlockCount: ast.blocks.length,
      outlineComplete: true,
    };
  }
  const laterHeadings = ast.blocks.slice(head.taken.length).filter(isHeading);
  const outline = takeWithin(laterHeadings, budget.outlineBytes);
  return {
    ast: { ...ast, blocks: [...head.taken, ...outline.taken] },
    headBytes: head.bytes,
    headBlockCount: head.taken.length,
    outlineComplete: outline.taken.length === laterHeadings.length,
  };
};

/** What a text costs on the wire as a JSON string: its escapes, not its quotes. */
export const serializedTextBytes = (text: string): number =>
  serializedBytes(text) - 2;

/** The prefix of `bytes` within `limit`, ended at its last line break. */
const linePrefix = (bytes: Uint8Array, limit: number): string => {
  // A streaming decode holds back a code point the cut split, so the prefix
  // ends on a whole one.
  const prefix = new TextDecoder().decode(bytes.subarray(0, limit), {
    stream: true,
  });
  const lastBreak = prefix.lastIndexOf("\n");
  return lastBreak > 0 ? prefix.slice(0, lastBreak) : prefix;
};

/**
 * Bound a plain text to a byte budget, as it serializes (escapes counted),
 * cut at the last line break that fits (a paragraph stays whole) or, in a
 * text with none, at the last whole code point that fits. Null when the
 * whole text fits.
 */
const cutFulltext = (text: string, budgetBytes: number): string | null => {
  if (serializedTextBytes(text) <= budgetBytes) {
    return null;
  }
  const bytes = encoder.encode(text);
  // Escapes only lengthen a text, so a cut at the raw budget is the most
  // that can fit; each pass takes off what it still overran by.
  let limit = Math.max(0, budgetBytes);
  for (;;) {
    const prefix = linePrefix(bytes, limit);
    const overrun = serializedTextBytes(prefix) - budgetBytes;
    if (overrun <= 0 || limit === 0) {
      return overrun <= 0 ? prefix : "";
    }
    limit = Math.max(0, limit - overrun);
  }
};

export type DocumentText<TAst extends DocumentAst> = {
  documentAst: TAst | null;
  fulltext: string | null;
};

/**
 * Bound a read's document, its parsed blocks and its plain text together:
 * the blocks to `budget.headBytes`, the text to what the blocks leave of it,
 * and the later headings to `budget.outlineBytes`. A read that fits is
 * returned unchanged with a `whole` window.
 */
export const windowDocumentText = <TAst extends DocumentAst>(
  read: DocumentText<TAst>,
  budget: DocumentWindowBudget,
): DocumentText<TAst> & { documentWindow: DocumentWindow } => {
  const ast =
    read.documentAst === null
      ? null
      : windowDocumentAst(read.documentAst, budget);
  const cutText =
    read.fulltext === null
      ? null
      : cutFulltext(read.fulltext, budget.headBytes - (ast?.headBytes ?? 0));
  const blockCount = read.documentAst?.blocks.length ?? 0;
  const headBlockCount = ast?.headBlockCount ?? 0;
  if (headBlockCount === blockCount && cutText === null) {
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
