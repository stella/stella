// parser-output-unchanged: the CourtListener note call helpers moved here unchanged; sources whose output changes bump their parser version.
/**
 * Links from a note call to its note.
 *
 * A footnote is stored as note blocks; the reader jumps from a call to the
 * note through an in-document link whose fragment is the note block's
 * `anchorId`. Every parser that keeps a publisher's calls goes through this
 * owner: it reads which links point in the document, and it rewrites or
 * unwraps call links once the note anchors are known, so a call never
 * points at a note the document does not hold. The structure-fidelity
 * census reads the same targets to find a labelled note no call reaches.
 */
import { Result } from "better-result";

import {
  type Block,
  hasInlineChildren,
  type Inline,
} from "@stll/legal-ast/document-ast";

import { appendTextInline } from "./shared-inlines";

/** A copy of `node` added to `target`, adjoining text merged as the walk merges it. */
export const appendInline = (target: Inline[], node: Inline) => {
  if (node.type === "text") {
    appendTextInline(target, node.text, node.anonymized === true);
  } else {
    target.push(node);
  }
};

/**
 * What becomes of one link: its new href, `null` to keep only its words,
 * or `undefined` to leave it as it is.
 */
export type Relink = (href: string) => string | null | undefined;

/**
 * The run rebuilt with each link `relink` names rewritten or unwrapped, or
 * `undefined` when it names none: a run without such a link is kept as the
 * walk built it.
 */
const relinked = (
  inlines: readonly Inline[],
  relink: Relink,
): Inline[] | undefined => {
  const result: Inline[] = [];
  let changed = false;
  for (const node of inlines) {
    if (!hasInlineChildren(node)) {
      appendInline(result, node);
      continue;
    }
    const rebuilt = relinked(node.children, relink);
    const children = rebuilt ?? node.children;
    const href = node.type === "link" ? relink(node.href) : undefined;
    if (href === null) {
      changed = true;
      for (const child of children) {
        appendInline(result, child);
      }
    } else if (href === undefined) {
      changed ||= rebuilt !== undefined;
      result.push(rebuilt === undefined ? node : { ...node, children });
    } else {
      changed = true;
      result.push({ type: "link", href, children });
    }
  }
  return changed ? result : undefined;
};

/** The inlines with each link `relink` names rewritten or unwrapped. */
export const relinkInlines = (
  inlines: readonly Inline[],
  relink: Relink,
): Inline[] => relinked(inlines, relink) ?? [...inlines];

/** Applies `transform` to each block's inlines, a table's cells' included. */
export const mapBlockInlines = (
  blocks: readonly Block[],
  transform: (inlines: Inline[]) => Inline[],
) => {
  for (const block of blocks) {
    if (block.type === "table") {
      for (const cell of block.rows.flat()) {
        cell.inlines = transform(cell.inlines);
      }
    } else if ("inlines" in block) {
      block.inlines = transform(block.inlines);
    }
  }
};

/** A fragment decoded, or as written when it is not valid percent-encoding. */
const decodedFragment = (encoded: string): string => {
  const decoded = Result.try(() => decodeURIComponent(encoded));
  return Result.isError(decoded) ? encoded : decoded.value;
};

/** The fragment an in-document link points at, or `undefined`. */
export const inDocumentTarget = (href: string): string | undefined =>
  href.startsWith("#") ? decodedFragment(href.slice(1)) : undefined;

const collectTargets = (inlines: readonly Inline[], targets: Set<string>) => {
  for (const node of inlines) {
    if (node.type === "link") {
      const target = inDocumentTarget(node.href);
      if (target !== undefined) {
        targets.add(target);
      }
    }
    if (hasInlineChildren(node)) {
      collectTargets(node.children, targets);
    }
  }
};

/** Every anchor an in-document link of the blocks points at. */
export const inDocumentLinkTargets = (
  blocks: readonly Block[],
): Set<string> => {
  const targets = new Set<string>();
  for (const block of blocks) {
    if (block.type === "table") {
      for (const cell of block.rows.flat()) {
        collectTargets(cell.inlines, targets);
      }
    } else if ("inlines" in block) {
      collectTargets(block.inlines, targets);
    }
  }
  return targets;
};

/**
 * Where a walk points a call while the note's anchor is not yet known: a
 * placeholder naming the note by its `noteId`, which
 * `resolveNoteCallLinks` turns into a link to the note's first block.
 */
const NOTE_CALL_PREFIX = "#stll-note-call:";

/** The placeholder href of a call to the note `noteId`. */
export const noteCallHref = (noteId: string): string =>
  `${NOTE_CALL_PREFIX}${encodeURIComponent(noteId)}`;

const calledNoteId = (href: string): string | undefined =>
  href.startsWith(NOTE_CALL_PREFIX)
    ? decodedFragment(href.slice(NOTE_CALL_PREFIX.length))
    : undefined;

/**
 * Each placeholder call pointed at the first block of its note, or left
 * with only its words when the document holds no such note.
 */
export const resolveNoteCallLinks = (blocks: readonly Block[]): void => {
  const anchorOfNote = new Map<string, string>();
  for (const block of blocks) {
    const noteId = "note" in block ? block.note?.noteId : undefined;
    if (noteId !== undefined && !anchorOfNote.has(noteId)) {
      anchorOfNote.set(noteId, block.anchorId);
    }
  }
  mapBlockInlines(blocks, (inlines) =>
    relinkInlines(inlines, (href) => {
      const noteId = calledNoteId(href);
      if (noteId === undefined) {
        return undefined;
      }
      const anchor = anchorOfNote.get(noteId);
      return anchor === undefined ? null : `#${encodeURIComponent(anchor)}`;
    }),
  );
};

/**
 * In-document links to an anchor no block carries, left with only their
 * words: a jump that would land nowhere (a backlink to a call inside a
 * sentence, a word processor's bookmark) is not offered.
 */
export const unwrapDanglingLinks = (blocks: readonly Block[]): void => {
  const anchors = new Set(blocks.map(({ anchorId }) => anchorId));
  mapBlockInlines(blocks, (inlines) =>
    relinkInlines(inlines, (href) => {
      const target = inDocumentTarget(href);
      return target === undefined || anchors.has(target) ? undefined : null;
    }),
  );
};
