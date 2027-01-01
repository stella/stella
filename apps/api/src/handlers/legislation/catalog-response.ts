import * as v from "valibot";

import { COUNTRY_INPUT_MAX_CHARS } from "@stll/agent-input";
import {
  legalAnswerBasisSchema,
  wordingCheckSchema,
} from "@stll/api-contract/legal-resolve";
import {
  claimFields,
  EXCLUSIVE_END_DESCRIPTION,
  LEGISLATION_EXPRESSION_KINDS,
  LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT,
  LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_CODE,
  LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_MESSAGE,
  LEGISLATION_WINDOW_DISPOSITION_BASIS_VALUES,
  LEGISLATION_WINDOW_DISPOSITIONS,
  type LegislationInconsistentVersion,
} from "@stll/api-contract/legislation-expression";
import {
  LEGISLATION_DOCUMENT_STATUSES,
  LEGISLATION_LIST_VALIDITIES,
} from "@stll/api-contract/legislation-status";
import { statuteCitedBySchema } from "@stll/api-contract/statute-citation-tracking";

import {
  PAGINATION_CURSOR_MAX_CHARS,
  resourceIdSchema,
} from "@/api/lib/custom-schema";
import { tPublicCountryUnavailable } from "@/api/lib/legal-search/public-law-country";
import { LIMITS } from "@/api/lib/limits";
import {
  PUBLIC_ERROR_TEXT_BYTES,
  publicInconsistentVersionsSchema,
} from "@/api/lib/search/public-error-response";
import {
  boundedString,
  nullableBoundedString,
  nullableText,
  truncateTextBytes,
} from "@/api/lib/search/response-text-bounds";

const textBytes = LIMITS.legislationSearchTextBytes;
const DATE_BYTES = 32;
// DB varchar(128); the facets read already limits its vocabulary.
export const LEGISLATION_DOCUMENT_TYPE_BUCKET_LIMIT =
  LIMITS.legislationDocumentTypeBucketLimit;

const exclusiveEndFields = {
  claimCutoff: v.optional(
    v.pipe(boundedString(DATE_BYTES), v.description(EXCLUSIVE_END_DESCRIPTION)),
  ),
  versionValidTo: v.pipe(
    nullableBoundedString(DATE_BYTES),
    v.description(EXCLUSIVE_END_DESCRIPTION),
  ),
};

const identityFields = {
  id: resourceIdSchema("legislationDocument"),
  eli: boundedString(textBytes.eli),
  slug: nullableBoundedString(textBytes.slug),
  title: boundedString(textBytes.title),
  country: boundedString(textBytes.country),
  language: boundedString(textBytes.language),
};
const identitySchema = v.object(identityFields);

const shelfItemSchema = v.object({
  ...identityFields,
  documentType: nullableBoundedString(textBytes.documentType),
  status: v.picklist(LEGISLATION_DOCUMENT_STATUSES),
  versionValidFrom: nullableBoundedString(DATE_BYTES),
});

const listItemSchema = v.object({
  ...shelfItemSchema.entries,
  effectiveDate: nullableBoundedString(textBytes.effectiveDate),
  ...exclusiveEndFields,
  sourceUrl: nullableBoundedString(textBytes.sourceUrl),
  documentUrl: nullableBoundedString(textBytes.sourceUrl),
  citedBy: statuteCitedBySchema,
  firstVersionValidFrom: nullableBoundedString(DATE_BYTES),
  amendmentCount: v.number(),
  lastAmendedOn: nullableBoundedString(DATE_BYTES),
  validity: v.picklist(LEGISLATION_LIST_VALIDITIES),
});

export const listStatutesSuccessResponseSchema = v.object({
  items: v.pipe(
    v.array(listItemSchema),
    v.maxLength(LIMITS.legislationListPageSizeMax),
  ),
  nextCursor: nullableBoundedString(PAGINATION_CURSOR_MAX_CHARS),
  limit: v.number(),
});

export const legislationShelfSuccessResponseSchema = v.object({
  country: boundedString(textBytes.country),
  recentlyInForce: v.pipe(
    v.array(shelfItemSchema),
    v.maxLength(LIMITS.legislationShelfPerList),
  ),
  enteringIntoForce: v.pipe(
    v.array(shelfItemSchema),
    v.maxLength(LIMITS.legislationShelfPerList),
  ),
  /** Why both lists are empty, when it is not that no act opens its window. */
  unavailableReason: v.optional(v.literal("read_failed")),
});

export const legislationFacetsSuccessResponseSchema = v.object({
  documentType: v.pipe(
    v.array(
      v.object({
        value: boundedString(textBytes.documentType),
        count: v.number(),
      }),
    ),
    v.maxLength(LEGISLATION_DOCUMENT_TYPE_BUCKET_LIMIT),
  ),
});

const resolvedStatuteSchema = v.object({
  wordingCheck: wordingCheckSchema,
  ...identityFields,
  status: v.picklist(LEGISLATION_DOCUMENT_STATUSES),
  versionValidFrom: nullableBoundedString(DATE_BYTES),
  ...exclusiveEndFields,
  expressionKind: v.picklist(LEGISLATION_EXPRESSION_KINDS),
  windowDisposition: v.picklist(LEGISLATION_WINDOW_DISPOSITIONS),
  windowDispositionBasis: v.union([
    v.picklist(LEGISLATION_WINDOW_DISPOSITION_BASIS_VALUES),
    v.null(),
  ]),
});

export const resolveStatutesSuccessResponseSchema = v.object({
  items: v.pipe(
    v.array(
      v.object({
        country: boundedString(COUNTRY_INPUT_MAX_CHARS * 4),
        eli: boundedString(textBytes.eli),
        asOf: boundedString(DATE_BYTES),
        statute: v.union([resolvedStatuteSchema, v.null()]),
        basis: legalAnswerBasisSchema,
        unresolvedReason: v.union([
          v.literal(LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT),
          tPublicCountryUnavailable.entries.reason,
          v.null(),
        ]),
        availability: v.optional(tPublicCountryUnavailable),
      }),
    ),
    v.maxLength(LIMITS.legislationResolveWorksMax),
  ),
});

export const publisherWindowInconsistentResponseSchema = v.object({
  code: v.literal(LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_CODE),
  message: v.literal(LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT_MESSAGE),
  versions: publicInconsistentVersionsSchema,
});

export const statuteSitemapShardsSuccessResponseSchema = v.object({
  items: v.pipe(
    v.array(
      v.object({
        bucket: boundedString(3),
        country: boundedString(textBytes.country),
        lastmod: boundedString(DATE_BYTES),
      }),
    ),
    v.maxLength(LIMITS.statuteSitemapIndexEntryLimit),
  ),
  limit: v.literal(LIMITS.statuteSitemapIndexEntryLimit),
  nextCursor: v.null(),
});

export const statuteSitemapStatutesSuccessResponseSchema = v.object({
  items: v.pipe(
    v.array(
      v.object({
        country: boundedString(textBytes.country),
        slug: boundedString(textBytes.slug),
        lastmod: boundedString(DATE_BYTES),
      }),
    ),
    v.maxLength(LIMITS.statuteSitemapShardUrlLimit),
  ),
  limit: v.literal(LIMITS.statuteSitemapShardUrlLimit),
  nextCursor: v.null(),
});

// Preserve persisted UUID brands and enum discriminators while bounding display
// text at the response boundary. Whole statute bodies never enter this projection.
const projectStatuteCatalogIdentity = <
  Item extends v.InferOutput<typeof identitySchema>,
>(
  item: Item,
) => ({
  ...item,
  eli: truncateTextBytes(item.eli, textBytes.eli),
  slug: nullableText(item.slug, textBytes.slug),
  title: truncateTextBytes(item.title, textBytes.title),
  country: truncateTextBytes(item.country, textBytes.country),
  language: truncateTextBytes(item.language, textBytes.language),
});

const projectStatuteShelfItem = <
  Item extends v.InferOutput<typeof shelfItemSchema>,
>(
  item: Item,
) => ({
  ...projectStatuteCatalogIdentity(item),
  documentType: nullableText(item.documentType, textBytes.documentType),
  status: item.status,
  versionValidFrom: nullableText(item.versionValidFrom, DATE_BYTES),
});

type Stored<T> = Omit<T, "claimCutoff"> & { claimCutoff: string | null };

export const projectStatuteListItem = ({
  claimCutoff,
  ...item
}: Stored<v.InferOutput<typeof listItemSchema>>) => ({
  ...projectStatuteShelfItem(item),
  effectiveDate: nullableText(item.effectiveDate, textBytes.effectiveDate),
  ...claimFields({ claimCutoff, versionValidTo: item.versionValidTo }),
  versionValidTo: nullableText(item.versionValidTo, DATE_BYTES),
  sourceUrl: nullableText(item.sourceUrl, textBytes.sourceUrl),
  documentUrl: nullableText(item.documentUrl, textBytes.sourceUrl),
  firstVersionValidFrom: nullableText(item.firstVersionValidFrom, DATE_BYTES),
  lastAmendedOn: nullableText(item.lastAmendedOn, DATE_BYTES),
});

const projectResolvedStatute = ({
  claimCutoff,
  ...item
}: Stored<v.InferOutput<typeof resolvedStatuteSchema>>) => ({
  ...projectStatuteCatalogIdentity(item),
  versionValidFrom: nullableText(item.versionValidFrom, DATE_BYTES),
  ...claimFields({ claimCutoff, versionValidTo: item.versionValidTo }),
  versionValidTo: nullableText(item.versionValidTo, DATE_BYTES),
});

export const projectLegislationFacets = (
  facets: v.InferOutput<typeof legislationFacetsSuccessResponseSchema>,
) => ({
  documentType: facets.documentType.map((bucket) => ({
    value: truncateTextBytes(bucket.value, textBytes.documentType),
    count: bucket.count,
  })),
});

export const projectStatuteSitemapShard = (
  item: v.InferOutput<
    typeof statuteSitemapShardsSuccessResponseSchema
  >["items"][number],
) => ({
  bucket: truncateTextBytes(item.bucket, 3),
  country: truncateTextBytes(item.country, textBytes.country),
  lastmod: truncateTextBytes(item.lastmod, DATE_BYTES),
});

export const projectStatuteSitemapStatute = (
  item: v.InferOutput<
    typeof statuteSitemapStatutesSuccessResponseSchema
  >["items"][number],
) => ({
  country: truncateTextBytes(item.country, textBytes.country),
  slug: truncateTextBytes(item.slug, textBytes.slug),
  lastmod: truncateTextBytes(item.lastmod, DATE_BYTES),
});

export const projectResolveStatutesResponse = (response: {
  items: (Omit<
    v.InferOutput<typeof resolveStatutesSuccessResponseSchema>["items"][number],
    "statute"
  > & {
    statute: Stored<v.InferOutput<typeof resolvedStatuteSchema>> | null;
  })[];
}) => ({
  items: response.items.map((item) => ({
    ...item,
    country: truncateTextBytes(item.country, COUNTRY_INPUT_MAX_CHARS * 4),
    eli: truncateTextBytes(item.eli, textBytes.eli),
    asOf: truncateTextBytes(item.asOf, DATE_BYTES),
    statute:
      item.statute === null ? null : projectResolvedStatute(item.statute),
    ...(item.availability === undefined
      ? {}
      : {
          availability: {
            ...item.availability,
            message: truncateTextBytes(
              item.availability.message,
              PUBLIC_ERROR_TEXT_BYTES.message,
            ),
            hint: truncateTextBytes(
              item.availability.hint,
              PUBLIC_ERROR_TEXT_BYTES.hint,
            ),
          },
        }),
  })),
});

export const projectInconsistentVersion = ({
  claimCutoff,
  ...version
}: LegislationInconsistentVersion) => ({
  ...version,
  id: truncateTextBytes(version.id, textBytes.documentId),
  language: truncateTextBytes(version.language, textBytes.language),
  versionValidFrom: nullableText(
    version.versionValidFrom,
    PUBLIC_ERROR_TEXT_BYTES.versionDate,
  ),
  ...claimFields({ claimCutoff, versionValidTo: version.versionValidTo }),
  versionValidTo: nullableText(
    version.versionValidTo,
    PUBLIC_ERROR_TEXT_BYTES.versionDate,
  ),
});

export const projectLegislationShelf = (
  shelf: v.InferOutput<typeof legislationShelfSuccessResponseSchema>,
) => ({
  country: truncateTextBytes(shelf.country, textBytes.country),
  recentlyInForce: shelf.recentlyInForce.map(projectStatuteShelfItem),
  enteringIntoForce: shelf.enteringIntoForce.map(projectStatuteShelfItem),
});
