import { panic } from "better-result";

import { headingPathsByAnchor } from "@stll/legal-ast";
import type { Block, HeadingBlock } from "@stll/legal-ast/document-ast";
import {
  lawBlockText,
  storedBlockText,
  textWithGapEllipsis,
} from "@stll/legal-ast/text-gap";

import type { ReaderBreadcrumbSegment } from "./reader-breadcrumb.logic";

export type ReaderBreadcrumbModel = {
  paths: ReadonlyMap<string, readonly ReaderBreadcrumbSegment[]>;
  headings: readonly ReaderBreadcrumbSegment[];
};

/**
 * What is read decides how its headings are worded: a law keeps its raised
 * and lowered numbers apart, a decision and a book keep their stored text.
 */
const HEADING_TEXT = {
  decision: storedBlockText,
  law: lawBlockText,
  library: storedBlockText,
} as const;
export type ReaderDocumentKind = keyof typeof HEADING_TEXT;

/** The heading being read joins its shared enclosing path. */
export const readerBreadcrumbPaths = (
  blocks: readonly Block[],
  documentKind: ReaderDocumentKind,
): ReaderBreadcrumbModel => {
  const titleOf = (heading: HeadingBlock): string =>
    textWithGapEllipsis(HEADING_TEXT[documentKind](heading));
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
