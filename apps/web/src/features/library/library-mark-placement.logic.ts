import { readerAnchorPiecesOf } from "@stll/legal-ast/case-law-reader";
import type { Block } from "@stll/legal-ast/document-ast";

import { placeReaderAnnotations } from "@/components/legal-reader/annotations/reader-annotation-placement.logic";

import type { useLibrarySectionAnnotations } from "./use-library-section-annotations";

type LibraryMark = ReturnType<
  typeof useLibrarySectionAnnotations
>["items"][number];

/**
 * A section's marks: those with a place in its text and those to list with
 * their words. The server compares a mark made on an earlier reading of the
 * book with the text of now, so a mark it found no place for is never drawn,
 * even where its stored position happens to name words. Until the text has
 * loaded there is nothing to draw or list.
 */
export const placeLibraryMarks = (
  marks: readonly LibraryMark[],
  blocks: readonly Block[] | null,
): ReturnType<typeof placeReaderAnnotations> => {
  const { orphaned, placed } = placeReaderAnnotations(
    marks.filter(({ placement }) => placement.status === "placed"),
    blocks === null ? null : blocks.flatMap(readerAnchorPiecesOf),
    "trust-stored",
  );
  if (blocks === null) {
    return { orphaned, placed };
  }
  const unplaced = marks.flatMap((annotation) =>
    annotation.placement.status === "unplaced"
      ? [{ annotation, reason: annotation.placement.reason }]
      : [],
  );
  return { orphaned: [...unplaced, ...orphaned], placed };
};
