import {
  type Block,
  type Inline,
  plainTextOf,
} from "@stll/legal-ast/document-ast";

import type { TextUnit } from "./outcome";

type Paragraph = Extract<Block, { type: "paragraph" }>;

const ordinaryText = (item: Inline) =>
  item.type === "text" && !item.anonymized && !item.kind;

/** Plan moves before filtering so a second match cannot steal a page. */
export const captionPlan = (front: Block[], body: readonly Block[]) => {
  const positions = new Map<string, number>();
  for (const [index, block] of front.entries()) {
    if (block.id.startsWith("cl-headmatter-")) {
      positions.set(
        block.plainText,
        positions.has(block.plainText) ? -1 : index,
      );
    }
  }
  const captions = new Set<string>();
  for (const [text, index] of positions) {
    const target = front[index];
    if (target?.type === "paragraph" && target.note === undefined) {
      captions.add(text);
    }
  }
  const moves = new Set<string>();
  for (const block of body) {
    const text = block.plainText;
    if (
      block.type !== "paragraph" ||
      block.note !== undefined ||
      !captions.has(text)
    ) {
      continue;
    }
    const target = front[positions.get(text) ?? -1];
    if (
      target?.type !== "paragraph" ||
      plainTextOf(target.inlines) !== plainTextOf(block.inlines)
    ) {
      captions.delete(text);
      continue;
    }
    if (block.inlines.every(ordinaryText)) {
      continue;
    }
    if (
      moves.has(text) ||
      !target.inlines.every(ordinaryText) ||
      !block.inlines.every(
        (item) => item.type === "page-anchor" || ordinaryText(item),
      )
    ) {
      captions.delete(text);
    }
    moves.add(text);
  }
  const transfer = (block: Paragraph) => {
    const index = positions.get(block.plainText) ?? -1;
    const target = front[index];
    if (
      target?.type === "paragraph" &&
      block.inlines.some((item) => item.type === "page-anchor")
    ) {
      front[index] = { ...target, inlines: block.inlines };
    }
  };
  return { captions, transfer };
};

/**
 * `units` without the paragraphs the front matter already prints as caption.
 * Only an equal paragraph goes: repeated body language is never removed. An
 * opinion that prints nothing else keeps its blocks, or its place and its
 * boundary would be gone.
 */
export const withoutCaptions = (
  units: readonly TextUnit[],
  captions: ReadonlySet<string>,
  transfer?: (block: Paragraph) => void,
): { readonly units: readonly TextUnit[]; readonly removed: number } => {
  let removed = 0;
  let opening = true;
  const composed = units.flatMap((unit) => {
    const dropped: Paragraph[] = [];
    const kept = unit.blocks.filter((block) => {
      if (
        !opening ||
        block.type !== "paragraph" ||
        block.note !== undefined ||
        !captions.has(block.plainText)
      ) {
        opening = false;
        return true;
      }
      dropped.push(block);
      return false;
    });
    if (kept.length === 0 && unit.kind === "opinion") {
      opening = false;
      return unit.blocks.length === 0 ? [] : [unit];
    }
    if (transfer !== undefined) {
      for (const block of dropped) {
        transfer(block);
      }
    }
    removed += dropped.length;
    return kept.length === 0 ? [] : [{ ...unit, blocks: kept }];
  });
  return { units: composed, removed };
};
