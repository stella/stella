import * as v from "valibot";

import { API_CALENDAR_DATE_CHECK } from "@stll/api-contract/api-date";
import { numberFromString } from "@stll/api-contract/http-input";
import {
  LIBRARY_COLLECTION_COLORS,
  LIBRARY_COLLECTION_NAME_MAX_LENGTH,
  LIBRARY_EDITION_LABEL_MAX_LENGTH,
  LIBRARY_ELI_MAX_LENGTH,
  LIBRARY_ISBN_MAX_LENGTH,
  LIBRARY_JURISDICTION_MAX_LENGTH,
  LIBRARY_PUBLICATION_PLACE_MAX_LENGTH,
  LIBRARY_PUBLICATION_YEAR_MAX,
  LIBRARY_PUBLICATION_YEAR_MIN,
  LIBRARY_PUBLISHER_MAX_LENGTH,
  LIBRARY_UNFILED,
  LIBRARY_WORK_AUTHOR_MAX_LENGTH,
  LIBRARY_WORK_AUTHORS_MAX_COUNT,
  LIBRARY_WORK_KINDS,
  LIBRARY_WORK_SEARCH_MAX_LENGTH,
  LIBRARY_WORK_SHELVES,
  LIBRARY_WORK_SORTS,
  LIBRARY_WORK_TITLE_MAX_LENGTH,
} from "@stll/api-contract/library";
import { libraryContributorsSchema } from "@stll/api-contract/library-contributors";

import {
  displayNameSchema,
  paginationCursorSchema,
  paginationLimitSchema,
  resourceIdSchema,
  searchQueryParamSchema,
  uuidSchema,
} from "@/api/lib/custom-schema";
import {
  namesPeopleOnce,
  PEOPLE_GIVEN_TWICE_MESSAGE,
} from "@/api/lib/library/contributors";
import { LIMITS } from "@/api/lib/limits";

const trimmedString = (maxLength: number) =>
  v.pipe(v.string(), v.maxLength(maxLength), v.trim(), v.minLength(1));

const nullableTrimmedString = (maxLength: number) =>
  v.nullable(trimmedString(maxLength));

export const libraryWorkParamsSchema = v.strictObject({
  workId: resourceIdSchema("libraryWork", {
    description: "Library work id",
  }),
});

export const libraryEditionParamsSchema = v.strictObject({
  editionId: resourceIdSchema("libraryEdition", {
    description: "Library edition id",
  }),
});

export const librarySectionParamsSchema = v.strictObject({
  editionId: resourceIdSchema("libraryEdition", {
    description: "Library edition id",
  }),
  sectionId: resourceIdSchema("librarySection", {
    description: "Library section shard id",
  }),
});

export const libraryEditionAnnotationParamsSchema = v.strictObject({
  editionId: resourceIdSchema("libraryEdition", {
    description: "Library edition id",
  }),
  annotationId: resourceIdSchema("legalReaderAnnotation", {
    description: "Reader annotation id",
  }),
});

export const listLibraryAnnotationsQuerySchema = v.strictObject({
  cursor: v.optional(paginationCursorSchema()),
  limit: v.optional(
    numberFromString(
      paginationLimitSchema(LIMITS.readerAnnotationsPageSizeMax),
    ),
  ),
});

export const provisionBacklinksQuerySchema = v.strictObject({
  jurisdiction: trimmedString(16),
  eli: trimmedString(128),
  anchor: trimmedString(64),
  limit: v.optional(numberFromString(paginationLimitSchema(50))),
});

export const decisionBacklinksParamsSchema = v.strictObject({
  decisionId: uuidSchema,
});

export const decisionBacklinksQuerySchema = v.strictObject({
  limit: v.optional(numberFromString(paginationLimitSchema(50))),
});

export const setLibraryEditorialCoveragesBodySchema = v.strictObject({
  items: v.pipe(
    v.array(
      v.strictObject({
        sectionSlug: trimmedString(256),
        targetJurisdiction: trimmedString(16),
        targetEli: trimmedString(LIBRARY_ELI_MAX_LENGTH),
        targetProvisionAnchor: trimmedString(256),
        rangeLabel: v.optional(v.nullable(trimmedString(128))),
      }),
    ),
    v.maxLength(500),
  ),
});

export const searchLibraryEditionQuerySchema = v.strictObject({
  query: trimmedString(200),
});

export const createLibraryWorkBodySchema = v.pipe(
  v.strictObject({
    title: trimmedString(LIBRARY_WORK_TITLE_MAX_LENGTH),
    authors: v.exactOptional(
      v.pipe(
        v.array(trimmedString(LIBRARY_WORK_AUTHOR_MAX_LENGTH)),
        v.maxLength(LIBRARY_WORK_AUTHORS_MAX_COUNT),
      ),
    ),
    contributors: v.exactOptional(libraryContributorsSchema),
    workKind: v.exactOptional(v.picklist(LIBRARY_WORK_KINDS)),
    language: v.exactOptional(nullableTrimmedString(16)),
    jurisdiction: v.exactOptional(nullableTrimmedString(16)),
    primaryActEli: v.exactOptional(
      nullableTrimmedString(LIBRARY_ELI_MAX_LENGTH),
    ),
  }),
  v.check((book) => namesPeopleOnce(book), PEOPLE_GIVEN_TWICE_MESSAGE),
);

export const updateLibraryWorkBodySchema = v.pipe(
  v.strictObject({
    title: v.exactOptional(trimmedString(LIBRARY_WORK_TITLE_MAX_LENGTH)),
    authors: v.exactOptional(
      v.pipe(
        v.array(trimmedString(LIBRARY_WORK_AUTHOR_MAX_LENGTH)),
        v.maxLength(LIBRARY_WORK_AUTHORS_MAX_COUNT),
      ),
    ),
    contributors: v.exactOptional(libraryContributorsSchema),
    workKind: v.exactOptional(v.picklist(LIBRARY_WORK_KINDS)),
    language: v.exactOptional(nullableTrimmedString(16)),
    jurisdiction: v.exactOptional(nullableTrimmedString(16)),
    primaryActEli: v.exactOptional(
      nullableTrimmedString(LIBRARY_ELI_MAX_LENGTH),
    ),
  }),
  v.check((book) => namesPeopleOnce(book), PEOPLE_GIVEN_TWICE_MESSAGE),
);

/** A book as its reader corrects it: the work and the edition together. */
export const updateLibraryEditionBodySchema = v.strictObject({
  title: v.exactOptional(trimmedString(LIBRARY_WORK_TITLE_MAX_LENGTH)),
  contributors: v.exactOptional(libraryContributorsSchema),
  editionLabel: v.exactOptional(
    nullableTrimmedString(LIBRARY_EDITION_LABEL_MAX_LENGTH),
  ),
  publicationYear: v.exactOptional(
    v.nullable(
      v.pipe(
        v.number(),
        v.integer(),
        v.minValue(LIBRARY_PUBLICATION_YEAR_MIN),
        v.maxValue(LIBRARY_PUBLICATION_YEAR_MAX),
      ),
    ),
  ),
  publisher: v.exactOptional(
    nullableTrimmedString(LIBRARY_PUBLISHER_MAX_LENGTH),
  ),
  publicationPlace: v.exactOptional(
    nullableTrimmedString(LIBRARY_PUBLICATION_PLACE_MAX_LENGTH),
  ),
  isbn: v.exactOptional(nullableTrimmedString(LIBRARY_ISBN_MAX_LENGTH)),
});

const LIBRARY_WORKS_MAX_PAGE_SIZE = 100;

export const listLibraryWorksQuerySchema = v.strictObject({
  query: v.exactOptional(
    v.pipe(
      searchQueryParamSchema,
      v.maxLength(LIBRARY_WORK_SEARCH_MAX_LENGTH),
      v.trim(),
      v.description(
        "Words that must each stand in the title, the authors, the act or an edition's label",
      ),
    ),
  ),
  sort: v.exactOptional(
    v.pipe(
      v.picklist(LIBRARY_WORK_SORTS),
      v.description(
        "updated (default): last changed first; title: from A; year: latest edition first, books without a year last",
      ),
    ),
  ),
  shelf: v.exactOptional(
    v.pipe(
      v.picklist(LIBRARY_WORK_SHELVES),
      v.description(
        "commentaries, references (every other kind), or processing (books not read to the end)",
      ),
    ),
  ),
  jurisdiction: v.exactOptional(trimmedString(LIBRARY_JURISDICTION_MAX_LENGTH)),
  collection: v.exactOptional(
    v.union([
      v.literal(LIBRARY_UNFILED),
      resourceIdSchema("libraryCollection", {
        description: "A collection with everything under it",
      }),
    ]),
  ),
  limit: v.exactOptional(
    numberFromString(paginationLimitSchema(LIBRARY_WORKS_MAX_PAGE_SIZE)),
  ),
  cursor: v.exactOptional(paginationCursorSchema()),
});

export const libraryCollectionParamsSchema = v.strictObject({
  collectionId: resourceIdSchema("libraryCollection", {
    description: "Library collection id",
  }),
});

export const createLibraryCollectionBodySchema = v.strictObject({
  name: displayNameSchema({ maxLength: LIBRARY_COLLECTION_NAME_MAX_LENGTH }),
  parentId: v.exactOptional(
    v.nullable(
      resourceIdSchema("libraryCollection", {
        description: "Optional parent collection id",
      }),
    ),
  ),
  color: v.exactOptional(v.nullable(v.picklist(LIBRARY_COLLECTION_COLORS))),
});

export const updateLibraryCollectionBodySchema = v.strictObject({
  name: v.exactOptional(
    displayNameSchema({ maxLength: LIBRARY_COLLECTION_NAME_MAX_LENGTH }),
  ),
  parentId: v.exactOptional(
    v.nullable(
      resourceIdSchema("libraryCollection", {
        description: "Optional parent collection id",
      }),
    ),
  ),
  color: v.exactOptional(v.nullable(v.picklist(LIBRARY_COLLECTION_COLORS))),
});

export const setWorkCollectionsBodySchema = v.strictObject({
  collectionIds: v.pipe(
    v.array(
      resourceIdSchema("libraryCollection", {
        description: "Library collection id",
      }),
    ),
    v.maxLength(100),
  ),
});

export const uploadEditionMetadataFields = {
  editionLabel: trimmedString(LIBRARY_EDITION_LABEL_MAX_LENGTH),
  publicationYear: v.exactOptional(
    v.pipe(
      v.string(),
      v.trim(),
      v.regex(/^\d{4}$/u, "Publication year must be a 4-digit year"),
    ),
  ),
  isbn: v.exactOptional(trimmedString(LIBRARY_ISBN_MAX_LENGTH)),
  primaryActEliOverride: v.exactOptional(trimmedString(LIBRARY_ELI_MAX_LENGTH)),
  editorialCutoffDate: v.exactOptional(
    v.pipe(
      v.string(),
      v.trim(),
      v.isoDate("Editorial cutoff date must be YYYY-MM-DD"),
      API_CALENDAR_DATE_CHECK,
    ),
  ),
};
