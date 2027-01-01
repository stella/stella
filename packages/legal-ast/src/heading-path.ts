import { projectBlockText } from "./document-ast.js";
import type { Block as DocumentBlock, HeadingBlock } from "./document-ast.js";

export type HeadingPathEntry = {
  readonly anchorId: string;
  readonly title: string;
};

const verbatimTitle = (heading: HeadingBlock): string => heading.plainText;

/**
 * The enclosing headings, verbatim unless `titleOf` words them otherwise; a
 * heading's own anchor excludes itself.
 */
export const headingPathsByAnchor = (
  blocks: readonly DocumentBlock[],
  titleOf: (heading: HeadingBlock) => string = verbatimTitle,
): ReadonlyMap<string, readonly HeadingPathEntry[]> => {
  const paths = new Map<string, readonly HeadingPathEntry[]>();
  const headings: { level: number; entry: HeadingPathEntry }[] = [];
  let currentPath: readonly HeadingPathEntry[] = Object.freeze([]);
  for (const block of blocks) {
    if (block.type !== "heading") {
      paths.set(block.anchorId, currentPath);
      continue;
    }
    const previousDepth = headings.length;
    let parent = headings.at(-1);
    while (parent !== undefined && parent.level >= block.level) {
      headings.pop();
      parent = headings.at(-1);
    }
    if (headings.length !== previousDepth) {
      currentPath = Object.freeze(headings.map(({ entry }) => entry));
    }
    paths.set(block.anchorId, currentPath);
    headings.push({
      level: block.level,
      entry: Object.freeze({
        anchorId: block.anchorId,
        title: titleOf(block),
      }),
    });
    currentPath = Object.freeze(headings.map(({ entry }) => entry));
  }
  return paths;
};

/** The enclosing headings of a law, whose numbers never run together. */
export const lawHeadingPathsByAnchor = (
  blocks: readonly DocumentBlock[],
): ReadonlyMap<string, readonly HeadingPathEntry[]> =>
  headingPathsByAnchor(blocks, (heading) => projectBlockText(heading, "law"));
