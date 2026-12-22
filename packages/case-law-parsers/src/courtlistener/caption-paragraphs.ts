import type { TextUnit } from "./outcome";

/**
 * `units` without the paragraphs the front matter already prints as caption.
 * Only an equal paragraph goes: repeated body language is never removed. An
 * opinion that prints nothing else keeps its blocks, or its place and its
 * boundary would be gone.
 */
export const withoutCaptions = (
  units: readonly TextUnit[],
  captions: ReadonlySet<string>,
): { readonly units: readonly TextUnit[]; readonly removed: number } => {
  let removed = 0;
  const composed = units.flatMap((unit) => {
    const kept = unit.blocks.filter(
      (block) =>
        block.type !== "paragraph" ||
        block.note !== undefined ||
        !captions.has(block.plainText),
    );
    if (kept.length === 0 && unit.kind === "opinion") {
      return unit.blocks.length === 0 ? [] : [unit];
    }
    removed += unit.blocks.length - kept.length;
    return kept.length === 0 ? [] : [{ ...unit, blocks: kept }];
  });
  return { units: composed, removed };
};
