import { panic } from "better-result";

import type { LibraryTocNode } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";

import type { IngestedLibraryBook } from "./ingest-docx";

/** Between a part's id and a section's own slug in an edition of several files. */
export const PART_SLUG_SEPARATOR = "--";

// A parsed part may be reused more than once. Bind its local indices to new
// identities before applying the edition offset, without mutating the source.
export const bindBookSections = (
  { sections, toc }: IngestedLibraryBook,
  { slugPrefix = "", sectionIndexOffset = 0 } = {},
) => {
  const identities = sections.map(({ slug, sectionIndex }, index) => {
    if (sectionIndex !== index) {
      panic("Library sections must be in reading order");
    }
    return {
      id: createSafeId<"librarySection">(),
      slug: slugPrefix ? `${slugPrefix}${PART_SLUG_SEPARATOR}${slug}` : slug,
      sectionIndex: sectionIndexOffset + index,
    };
  });
  const identity = (index: number) =>
    identities[index] ?? panic("Unknown library section index");
  const bindNode = (node: LibraryTocNode): LibraryTocNode => {
    const { id, slug, sectionIndex } = identity(node.sectionIndex);
    return {
      ...node,
      sectionId: id,
      slug,
      sectionIndex,
      children: node.children.map(bindNode),
    };
  };
  return {
    rows: sections.map((section, index) => ({
      ...identity(index),
      section,
      parentSectionId:
        section.parentSectionIndex === null
          ? null
          : identity(section.parentSectionIndex).id,
    })),
    toc: toc.map(bindNode),
  };
};
