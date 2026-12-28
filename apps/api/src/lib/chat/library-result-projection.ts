import * as v from "valibot";

import {
  LIBRARY_PARSE_STATUSES,
  LIBRARY_WORK_KINDS,
} from "@stll/api-contract/library";

import {
  contentText,
  passthroughId,
  projectionBranch,
} from "./projection-schema";

/** Printed and PDF page ranges, each null where an end is unknown. */
const pagesProjection = v.strictObject({
  printed: v.nullable(v.string()),
  pdf: v.nullable(v.string()),
});

const neighbourProjection = v.nullable(
  v.strictObject({ id: passthroughId(), title: contentText() }),
);

const LIBRARY_BOOK_LIST_PROJECTION = v.strictObject({
  books: v.array(
    v.strictObject({
      title: contentText(),
      authors: v.array(contentText()),
      kind: v.picklist(LIBRARY_WORK_KINDS),
      jurisdiction: v.nullable(v.string()),
      editions: v.array(
        v.strictObject({
          editionId: passthroughId(),
          label: v.nullable(contentText()),
          year: v.nullable(v.number()),
          lawAsOf: v.nullable(v.string()),
          status: v.picklist(LIBRARY_PARSE_STATUSES),
        }),
      ),
    }),
  ),
  editionsTruncated: v.boolean(),
  nextCursor: v.nullable(passthroughId()),
});

const LIBRARY_HITS_PROJECTION = v.strictObject({
  hits: v.array(
    v.strictObject({
      sectionId: passthroughId(),
      title: contentText(),
      path: v.array(contentText()),
      pages: pagesProjection,
      readFrom: v.nullable(passthroughId()),
      snippet: contentText(),
      book: contentText(),
      edition: v.nullable(contentText()),
      editionId: passthroughId(),
    }),
  ),
  truncated: v.boolean(),
  editionsNotProcessedYet: v.number(),
  editionsWithoutText: v.number(),
});

/** search_library. Source of truth: `handleSearchLibrary` (`library-tools.ts`). */
export const SEARCH_LIBRARY_PROJECTION = v.union([
  projectionBranch(LIBRARY_BOOK_LIST_PROJECTION),
  projectionBranch(LIBRARY_HITS_PROJECTION),
]);

/** read_library_section. Source of truth: `handleReadLibrarySection`. */
export const READ_LIBRARY_SECTION_PROJECTION = v.strictObject({
  book: contentText(),
  edition: v.nullable(contentText()),
  editionId: passthroughId(),
  lawAsOf: v.nullable(v.string()),
  title: contentText(),
  pages: pagesProjection,
  text: contentText(),
  nextCursor: v.nullable(passthroughId()),
  previousSection: neighbourProjection,
  nextSection: neighbourProjection,
});
