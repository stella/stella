import { Result, TaggedError } from "better-result";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { PUBLIC_LEGISLATION_COUNTRIES } from "@stll/api-contract/legislation-publication";
import { isPublicCountry } from "@stll/api-contract/public-country-capability";

import { legislationDocuments, legislationSources } from "@/api/db/schema";
import type { legislationShelfSuccessResponseSchema } from "@/api/handlers/legislation/catalog-response";
import { projectLegislationShelf } from "@/api/handlers/legislation/catalog-response";
import { readNonRedistributableLegislationSourceIds } from "@/api/handlers/legislation/non-redistributable-sources";
import { status } from "@/api/http/status";
import { errorTag } from "@/api/lib/errors/utils";
import { createTtlResultCache } from "@/api/lib/legal-search/browse-facets-cache";
import { isCorpusIndexJurisdiction } from "@/api/lib/legal-search/index-naming";
import {
  isCurrentVersionOfWork,
  legislationDocumentStatusToday,
} from "@/api/lib/legal-search/legislation-current-version";
import { publishedLegislationDocumentFor } from "@/api/lib/legal-search/legislation-redistribution";
import {
  eligibleAtOpening,
  eligibleExpression,
  inForceToday,
  legalDayAt,
  legislationVersionRef,
  legislationVersionRefAt,
  versionSortKey,
} from "@/api/lib/legal-search/legislation-validity-window";
import {
  readPublicLawCountry,
  tPublicLawCountry,
} from "@/api/lib/legal-search/public-law-country";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";
import { LIMITS } from "@/api/lib/limits";
import { logger } from "@/api/lib/observability/logger";

/**
 * The law home's legislation shelf: what came into force in the last thirty
 * days and what comes into force in the next thirty, over the one signal the
 * corpus carries for every source, the consolidation window's opening date.
 * Whole-corpus and slow-moving, so it is cached like the decision shelf.
 */

export const legislationShelfQuerySchema = v.object({
  country: tPublicLawCountry,
});

type LegislationShelfQuery = v.InferOutput<typeof legislationShelfQuerySchema>;

export type LegislationShelf = v.InferOutput<
  typeof legislationShelfSuccessResponseSchema
>;

class LegislationShelfError extends TaggedError("LegislationShelfError")<{
  message: string;
  cause?: unknown;
}> {}

const SHELF_CACHE_TTL_MS = 5 * 60 * 1000;
const SHELF_CACHE_MAX_ENTRIES = 16;

const windowDays = sql.raw(String(LIMITS.legislationShelfWindowDays));

/**
 * Every comparison and ordering on the window's opening goes through the
 * listing's sort key, which is what
 * `legislation_documents_country_valid_from_id_idx` indexes: a raw column
 * comparison would not match the index expression and the shelf would scan
 * the jurisdiction instead of stopping after its few rows.
 */
const validFromKey = versionSortKey(legislationDocuments.versionValidFrom);

const shelfColumns = {
  id: legislationDocuments.id,
  eli: legislationDocuments.eli,
  slug: legislationDocuments.slug,
  title: legislationDocuments.title,
  country: legislationDocuments.country,
  language: legislationDocuments.language,
  documentType: legislationDocuments.documentType,
  status: legislationDocumentStatusToday,
  versionValidFrom: legislationDocuments.versionValidFrom,
};

const documentRef = legislationVersionRef(legislationDocuments);
const earlierRef = legislationVersionRefAt("earlier");

/**
 * The earliest eligible window of a work that has not opened yet: no other
 * future eligible window of the same `(source, eli, language)` opens before
 * this one. A version that will never apply (never in force, an inconsistent
 * window, a promulgated text) neither enters the shelf nor hides one that
 * will.
 */
const isNextVersionOfWork = sql`NOT EXISTS (
  SELECT 1
  FROM legislation_documents AS earlier
  WHERE earlier.source_id = ${legislationDocuments.sourceId}
    AND earlier.eli = ${legislationDocuments.eli}
    AND earlier.language = ${legislationDocuments.language}
    AND earlier.id <> ${legislationDocuments.id}
    AND ${eligibleExpression(earlierRef)}
    AND ${versionSortKey(earlierRef.validFrom)} > ${legalDayAt(legislationDocuments.country)}
    AND (${versionSortKey(earlierRef.validFrom)}, earlier.id)
      < (${validFromKey}, ${legislationDocuments.id})
)`;

type ReadLegislationShelfOptions = {
  legislationDb: LegislationReadDb;
  country: string;
};

export const readLegislationShelf = async ({
  legislationDb,
  country,
}: ReadLegislationShelfOptions): Promise<LegislationShelf> =>
  await legislationDb(async (tx) => {
    const today = legalDayAt(sql`${country}::text`);
    const recentlyInForce = await tx
      .select(shelfColumns)
      .from(legislationDocuments)
      .innerJoin(
        legislationSources,
        eq(legislationSources.id, legislationDocuments.sourceId),
      )
      .where(
        and(
          publishedLegislationDocumentFor("search"),
          eq(legislationDocuments.country, country),
          eligibleAtOpening(documentRef),
          inForceToday(documentRef),
          isCurrentVersionOfWork,
          sql`${validFromKey} >= ${today} - ${windowDays}`,
        ),
      )
      .orderBy(desc(validFromKey), desc(legislationDocuments.id))
      .limit(LIMITS.legislationShelfPerList);

    const enteringIntoForce = await tx
      .select(shelfColumns)
      .from(legislationDocuments)
      .innerJoin(
        legislationSources,
        eq(legislationSources.id, legislationDocuments.sourceId),
      )
      .where(
        and(
          publishedLegislationDocumentFor("search"),
          eq(legislationDocuments.country, country),
          eligibleAtOpening(documentRef),
          sql`${validFromKey} > ${today}`,
          sql`${validFromKey} <= ${today} + ${windowDays}`,
          isNextVersionOfWork,
        ),
      )
      .orderBy(asc(validFromKey), asc(legislationDocuments.id))
      .limit(LIMITS.legislationShelfPerList);

    return { country, recentlyInForce, enteringIntoForce };
  });

type LegislationShelfLoad = {
  legislationDb: LegislationReadDb;
  country: string;
  excludedSourceIds: readonly string[];
};

const loadLegislationShelf = async ({
  legislationDb,
  country,
}: LegislationShelfLoad): Promise<
  Result<LegislationShelf, LegislationShelfError>
> =>
  await Result.tryPromise({
    try: async () => await readLegislationShelf({ legislationDb, country }),
    catch: (cause) =>
      new LegislationShelfError({
        message: "Legislation shelf could not be read",
        cause,
      }),
  });

const legislationShelf = createTtlResultCache({
  load: loadLegislationShelf,
  // Source policy is an input to the answer, so a revocation changes the key
  // instead of waiting out the window; sorted because the set has no order.
  key: ({ country, excludedSourceIds }: LegislationShelfLoad) =>
    `${country}:${excludedSourceIds.toSorted().join(",")}`,
  ttlMs: SHELF_CACHE_TTL_MS,
  maxEntries: SHELF_CACHE_MAX_ENTRIES,
});

export const readLegislationShelfHandler = async (
  { country }: LegislationShelfQuery,
  legislationDb: LegislationReadDb,
) => {
  const countryRead = readPublicLawCountry(country, {
    domain: "legislation",
    admitted: PUBLIC_LEGISLATION_COUNTRIES,
    surface: "search",
  });
  if (countryRead.kind === "unavailable") {
    return countryRead.answer;
  }
  if (countryRead.kind === "unreadable") {
    return status(400, { message: countryRead.message });
  }
  if (!isCorpusIndexJurisdiction(countryRead.country)) {
    return status(400, { message: "Invalid country" });
  }
  const jurisdiction = countryRead.country;
  const empty: LegislationShelf = {
    country: jurisdiction,
    recentlyInForce: [],
    enteringIntoForce: [],
  };
  // No statute is published for it, so there is no legal day to list on.
  if (!isPublicCountry(jurisdiction)) {
    return empty;
  }
  // The shelf is the home's empty state, not its content: the box still
  // resolves and searches without it, so a failed read degrades and says so
  // rather than failing.
  const unread: LegislationShelf = {
    ...empty,
    unavailableReason: "read_failed",
  };

  const excludedSourceIds =
    await readNonRedistributableLegislationSourceIds(legislationDb);
  if (Result.isError(excludedSourceIds)) {
    logger.warn("legislation.shelf.unavailable", {
      "error.type": errorTag(excludedSourceIds.error),
    });
    return unread;
  }

  const result = await legislationShelf({
    legislationDb,
    country: jurisdiction,
    excludedSourceIds: excludedSourceIds.value,
  });
  if (Result.isError(result)) {
    logger.warn("legislation.shelf.unavailable", {
      "error.type": errorTag(result.error),
    });
    return unread;
  }
  return projectLegislationShelf(result.value);
};
