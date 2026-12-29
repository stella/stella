/**
 * Whether a proposed replacement already stands at its own place. The hash its
 * operation carries is the paragraph the proposal was read from: only a
 * paragraph that the proposal alone changed gives it again.
 */

import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Fragment } from "@tiptap/pm/model";
import { Transform } from "@tiptap/pm/transform";

import { createFolioAIEditSnapshot } from "@stll/folio-core/ai-edits";
import { buildCleanBlockText } from "@stll/folio-core/ai-edits/clean-text";
import type { FolioAIEditOperation } from "@stll/folio-react";

export type ReplaceOperation = Extract<
  FolioAIEditOperation,
  { type: "replaceBlock" | "replaceInBlock" }
>;

export const isReplacement = (
  operation: FolioAIEditOperation,
): operation is ReplaceOperation =>
  operation.type === "replaceBlock" || operation.type === "replaceInBlock";

/** The text of a paragraph in a document of its own, as a save has it. */
const readAlone = (alone: ProseMirrorNode) =>
  buildCleanBlockText(alone.child(0), 0, {
    fieldResults: "text",
    view: "saved-without-suggestions",
  });

const contentHashOf = (alone: ProseMirrorNode) => {
  const { anchors, blocks } = createFolioAIEditSnapshot(alone);
  const id = blocks.at(0)?.id;
  return id === undefined ? undefined : anchors[id]?.contentHash;
};

type TrackedMark = "deletion" | "insertion";

/** `alone` without the text marked `dropped`, and the other marks taken off.
 *  Only text: a replacement puts in and takes out nothing else. */
const settleTracked = (
  alone: ProseMirrorNode,
  { dropped, taken }: { dropped: TrackedMark; taken: TrackedMark },
) => {
  const paragraph = alone.child(0);
  const has = ({ isText, marks }: ProseMirrorNode, name: TrackedMark) =>
    isText && marks.some(({ type }) => type.name === name);
  const settled = paragraph.children
    .filter((node) => !has(node, dropped))
    .map((node) =>
      has(node, taken)
        ? node.mark(node.marks.filter(({ type }) => type.name !== taken))
        : node,
    );
  return alone.copy(Fragment.from(paragraph.copy(Fragment.from(settled))));
};

/** Whether `replace` stands in `alone` where taking it back for `find` gives
 *  the paragraph that was read, with nothing of someone's inside it. */
const isReplacedInBlock = (
  alone: ProseMirrorNode,
  { find, replace }: Extract<ReplaceOperation, { type: "replaceInBlock" }>,
  read: string,
): boolean => {
  if (find.length === 0 || replace.length === 0) {
    return false;
  }
  const { offsets, text } = readAlone(alone);
  const present = contentHashOf(alone);
  for (
    let at = text.indexOf(replace);
    at !== -1;
    at = text.indexOf(replace, at + 1)
  ) {
    const from = offsets[at];
    const last = offsets[at + replace.length - 1];
    if (from === undefined || last === undefined) {
      return false;
    }
    const hashWith = (words: string) =>
      contentHashOf(
        new Transform(alone).replaceWith(
          from,
          last + 1,
          alone.type.schema.text(words, alone.nodeAt(from)?.marks),
        ).doc,
      );
    if (hashWith(find) === read && hashWith(replace) === present) {
      return true;
    }
  }
  return false;
};

const isWholeBlockReplaced = (
  alone: ProseMirrorNode,
  { styleId, text }: Extract<ReplaceOperation, { type: "replaceBlock" }>,
): boolean => {
  if (styleId !== undefined || text.length === 0) {
    return false;
  }
  const plain = alone
    .child(0)
    .copy(Fragment.from(alone.type.schema.text(text)));
  return (
    contentHashOf(alone.copy(Fragment.from(plain))) === contentHashOf(alone)
  );
};

type StandingReplacementOptions = {
  document: ProseMirrorNode;
  paragraph: ProseMirrorNode;
  /** The paragraph's content hash in `document`. */
  contentHash: string;
  operation: ReplaceOperation;
};

export const isReplacementStanding = ({
  document,
  paragraph,
  contentHash,
  operation,
}: StandingReplacementOptions): boolean => {
  const read = operation.precondition?.blockContentHash;
  if (read === undefined || read === contentHash) {
    return false;
  }
  const alone = document.copy(Fragment.from(paragraph));
  const accepted = settleTracked(alone, {
    dropped: "deletion",
    taken: "insertion",
  });
  if (contentHashOf(accepted) !== contentHashOf(alone)) {
    const original = settleTracked(alone, {
      dropped: "insertion",
      taken: "deletion",
    });
    // A suggestion that is only shown is marked too, and not in the saved text.
    if (
      contentHashOf(original) !== read ||
      readAlone(accepted).text !== readAlone(alone).text
    ) {
      return false;
    }
  }
  return operation.type === "replaceInBlock"
    ? isReplacedInBlock(accepted, operation, read)
    : isWholeBlockReplaced(accepted, operation);
};
