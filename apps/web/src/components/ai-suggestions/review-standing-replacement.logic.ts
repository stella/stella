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

/** A paragraph in a document of its own, as a save has it. */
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

const withoutTrackedChanges = (alone: ProseMirrorNode) => {
  const paragraph = alone.child(0);
  const kept = paragraph.children
    .filter(({ marks }) => !marks.some(({ type }) => type.name === "insertion"))
    .map((node) =>
      node.mark(node.marks.filter(({ type }) => type.name !== "deletion")),
    );
  return alone.copy(Fragment.from(paragraph.copy(Fragment.from(kept))));
};

/** What the paragraph can have been before `find` became `replace`. */
function* originalsOf(
  alone: ProseMirrorNode,
  { find, replace }: Extract<ReplaceOperation, { type: "replaceInBlock" }>,
): Generator<ProseMirrorNode, undefined> {
  yield withoutTrackedChanges(alone);
  if (replace.length === 0) {
    return;
  }
  const { offsets, text } = readAlone(alone);
  let at = text.indexOf(replace);
  while (at !== -1) {
    const from = offsets[at];
    const last = offsets[at + replace.length - 1];
    if (from !== undefined && last !== undefined) {
      const words = alone.type.schema.text(find, alone.nodeAt(from)?.marks);
      yield new Transform(alone).replaceWith(from, last + 1, words).doc;
    }
    at = text.indexOf(replace, at + 1);
  }
}

export const isReplacementStanding = (
  document: ProseMirrorNode,
  paragraph: ProseMirrorNode,
  operation: ReplaceOperation,
): boolean => {
  const read = operation.precondition?.blockContentHash;
  if (read === undefined) {
    return false;
  }
  const alone = document.copy(Fragment.from(paragraph));
  const { text } = readAlone(alone);
  if (operation.type === "replaceBlock") {
    return (
      operation.styleId === undefined &&
      text === operation.text &&
      contentHashOf(alone) !== read
    );
  }
  const { find, replace } = operation;
  return originalsOf(alone, operation).some((original) => {
    const around = readAlone(original).text.split(find);
    return (
      around.length === 2 &&
      around.join(replace) === text &&
      contentHashOf(original) === read
    );
  });
};
