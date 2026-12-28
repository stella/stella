import { panic } from "better-result";

import { headingPathsByAnchor } from "@stll/legal-ast";
import type { Block, HeadingBlock } from "@stll/legal-ast/document-ast";
import { blockText, textWithGapEllipsis } from "@stll/legal-ast/text-gap";

import type { ReaderBreadcrumbSegment } from "./reader-breadcrumb.logic";

export type ReaderBreadcrumbModel = {
  paths: ReadonlyMap<string, readonly ReaderBreadcrumbSegment[]>;
  headings: readonly ReaderBreadcrumbSegment[];
};

const titleOf = (heading: HeadingBlock): string =>
  textWithGapEllipsis(blockText(heading));

/** The heading being read joins its shared enclosing path. */
export const readerBreadcrumbPaths = (
  blocks: readonly Block[],
): ReaderBreadcrumbModel => {
  const paths = new Map(headingPathsByAnchor(blocks, titleOf));
  const headings = blocks.flatMap((block) => {
    if (block.type !== "heading") {
      return [];
    }
    const entry = {
      anchorId: block.anchorId,
      title: titleOf(block),
    };
    const ancestors = paths.get(block.anchorId);
    if (ancestors === undefined) {
      return panic("Shared heading path omitted a document anchor");
    }
    paths.set(block.anchorId, [...ancestors, entry]);
    return [entry];
  });
  return { paths, headings };
};
