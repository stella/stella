import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";
import {
  LIBRARY_EDITION_LABEL_MAX_LENGTH,
  LIBRARY_ELI_MAX_LENGTH,
  LIBRARY_ISBN_MAX_LENGTH,
  LIBRARY_WORK_AUTHOR_MAX_LENGTH,
  LIBRARY_WORK_AUTHORS_MAX_COUNT,
  LIBRARY_WORK_KINDS,
  LIBRARY_WORK_TITLE_MAX_LENGTH,
} from "@stll/api-contract/library";

import {
  paginationCursorSchema,
  paginationLimitSchema,
  resourceIdSchema,
  uuidSchema,
} from "@/api/lib/custom-schema";
import { LIMITS } from "@/api/lib/limits";

const trimmedString = (maxLength: number) =>
  v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(maxLength));

const nullableTrimmedString = (maxLength: number) =>
  v.nullable(trimmedString(maxLength));

export const libraryWorkParamsSchema = v.object({
  workId: resourceIdSchema("libraryWork", {
    description: "Library work id",
  }),
});

export const libraryEditionParamsSchema = v.object({
  editionId: resourceIdSchema("libraryEdition", {
    description: "Library edition id",
  }),
});

export const librarySectionParamsSchema = v.object({
  editionId: resourceIdSchema("libraryEdition", {
    description: "Library edition id",
  }),
  sectionId: resourceIdSchema("librarySection", {
    description: "Library section shard id",
  }),
});

export const libraryEditionAnnotationParamsSchema = v.object({
  editionId: resourceIdSchema("libraryEdition", {
    description: "Library edition id",
  }),
  annotationId: resourceIdSchema("legalReaderAnnotation", {
    description: "Reader annotation id",
  }),
});

export const listLibraryAnnotationsQuerySchema = v.object({
  cursor: v.optional(paginationCursorSchema()),
  limit: v.optional(
    numberFromString(
      paginationLimitSchema(LIMITS.readerAnnotationsPageSizeMax),
    ),
  ),
});

export const provisionBacklinksQuerySchema = v.object({
  jurisdiction: trimmedString(16),
  eli: trimmedString(LIBRARY_ELI_MAX_LENGTH),
  anchor: trimmedString(256),
  limit: v.optional(numberFromString(paginationLimitSchema(50))),
});

export const decisionBacklinksParamsSchema = v.object({
  decisionId: uuidSchema,
});

export const decisionBacklinksQuerySchema = v.object({
  limit: v.optional(numberFromString(paginationLimitSchema(50))),
});

export const setLibraryEditorialCoveragesBodySchema = v.object({
  items: v.pipe(
    v.array(
      v.object({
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

export const searchLibraryEditionQuerySchema = v.object({
  q: trimmedString(200),
});

export const createLibraryWorkBodySchema = v.object({
  title: trimmedString(LIBRARY_WORK_TITLE_MAX_LENGTH),
  authors: v.exactOptional(
    v.pipe(
      v.array(trimmedString(LIBRARY_WORK_AUTHOR_MAX_LENGTH)),
      v.maxLength(LIBRARY_WORK_AUTHORS_MAX_COUNT),
    ),
  ),
  workKind: v.exactOptional(v.picklist(LIBRARY_WORK_KINDS)),
  language: v.exactOptional(nullableTrimmedString(16)),
  jurisdiction: v.exactOptional(nullableTrimmedString(16)),
  primaryActEli: v.exactOptional(nullableTrimmedString(LIBRARY_ELI_MAX_LENGTH)),
});

export const updateLibraryWorkBodySchema = v.object({
  title: v.exactOptional(trimmedString(LIBRARY_WORK_TITLE_MAX_LENGTH)),
  authors: v.exactOptional(
    v.pipe(
      v.array(trimmedString(LIBRARY_WORK_AUTHOR_MAX_LENGTH)),
      v.maxLength(LIBRARY_WORK_AUTHORS_MAX_COUNT),
    ),
  ),
  workKind: v.exactOptional(v.picklist(LIBRARY_WORK_KINDS)),
  language: v.exactOptional(nullableTrimmedString(16)),
  jurisdiction: v.exactOptional(nullableTrimmedString(16)),
  primaryActEli: v.exactOptional(nullableTrimmedString(LIBRARY_ELI_MAX_LENGTH)),
});

export const listLibraryWorksQuerySchema = v.object({
  q: v.exactOptional(v.pipe(v.string(), v.trim(), v.maxLength(200))),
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
      v.regex(
        /^\d{4}-\d{2}-\d{2}$/u,
        "Editorial cutoff date must be YYYY-MM-DD",
      ),
    ),
  ),
};
