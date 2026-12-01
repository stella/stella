import { and, asc, desc, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import { LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT } from "@stll/api-contract/legislation-expression";
import { PUBLIC_LEGISLATION_PAGE_COUNTRIES } from "@stll/api-contract/legislation-publication";
import {
  isStatuteSlug,
  STATUTE_ADDRESS_AMBIGUOUS,
  STATUTE_SLUG_MAX_LENGTH,
} from "@stll/api-contract/statute-route";

import { legislationDocuments, legislationSources } from "@/api/db/schema";
import { publisherWindowInconsistentBody } from "@/api/handlers/legislation/by-eli";
import { readPublicLegislationHandler } from "@/api/handlers/legislation/get";
import {
  selectDefaultVersionId,
  workKeyConditions,
} from "@/api/handlers/legislation/work-key";
import { status } from "@/api/http/status";
import { publishedLegislationDocumentFor } from "@/api/lib/legal-search/legislation-redistribution";
import {
  inForceOn,
  legislationVersionRef,
  versionSortKey,
} from "@/api/lib/legal-search/legislation-validity-window";
import {
  selectInconsistentWindowVersions,
  selectPromulgatedOnlyVersion,
} from "@/api/lib/legal-search/legislation-window-gap";
import {
  readPublicLawCountry,
  tPublicLawCountry,
} from "@/api/lib/legal-search/public-law-country";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";

export const readStatuteBySlugParamsSchema = v.object({
  slug: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(STATUTE_SLUG_MAX_LENGTH),
  ),
});

export const readStatuteBySlugQuerySchema = v.object({
  country: tPublicLawCountry,
  asOf: v.optional(apiDateSchema),
});

type ReadStatuteBySlugQuery = v.InferOutput<
  typeof readStatuteBySlugQuerySchema
>;

type ReadStatuteBySlugOptions = {
  legislationDb: LegislationReadDb;
  params: v.InferOutput<typeof readStatuteBySlugParamsSchema>;
  query: ReadStatuteBySlugQuery;
};

/**
 * The public reader's address for a statute: a jurisdiction and the readable
 * segment its Work is known by, optionally read at a date.
 *
 * Resolution is two steps, because the slug addresses the Work while the
 * date picks the Expression. The first step finds any row carrying the
 * segment and takes its Work key; the second applies the same window rule
 * `by-eli` does over the whole Work, so both entry points cannot disagree
 * about which consolidation a date names.
 *
 * Without a date the version in force today answers, falling back to the
 * latest consolidation when none is in force: a repealed act still has a
 * public page, and its last text is what that page shows.
 */
export const readStatuteBySlugHandler = async ({
  legislationDb,
  params: { slug },
  query,
}: ReadStatuteBySlugOptions) => {
  // A segment outside the minted shape matches no row by construction, so it
  // is answered before it costs a query.
  if (!isStatuteSlug(slug)) {
    return status(404, { message: "Legislation document not found" });
  }

  const countryRead = readPublicLawCountry(query.country, {
    domain: "legislation",
    admitted: PUBLIC_LEGISLATION_PAGE_COUNTRIES,
    surface: "pages",
  });
  if (countryRead.kind === "unavailable") {
    return countryRead.answer;
  }
  if (countryRead.kind === "unreadable") {
    return status(400, { message: countryRead.message });
  }
  const country = countryRead.country;
  const asOf = query.asOf;

  const resolved = await legislationDb(async (tx) => {
    // Expressions share one address, but distinct Works cannot answer for
    // each other when a legacy address has more than one owner.
    const works = await tx
      .select({
        sourceId: legislationDocuments.sourceId,
        eli: legislationDocuments.eli,
        language: legislationDocuments.language,
      })
      .from(legislationDocuments)
      .innerJoin(
        legislationSources,
        eq(legislationSources.id, legislationDocuments.sourceId),
      )
      .where(
        and(
          eq(legislationDocuments.country, country),
          eq(legislationDocuments.slug, slug),
          publishedLegislationDocumentFor("pages"),
        ),
      )
      .groupBy(
        legislationDocuments.sourceId,
        legislationDocuments.eli,
        legislationDocuments.language,
      )
      .orderBy(
        asc(legislationDocuments.eli),
        asc(legislationDocuments.sourceId),
        asc(legislationDocuments.language),
      )
      .limit(2);
    if (works.length > 1) {
      return { type: STATUTE_ADDRESS_AMBIGUOUS } as const;
    }
    const [work] = works;
    if (work === undefined) {
      return { type: "unknown-work" } as const;
    }

    if (asOf === undefined) {
      const defaultId = await selectDefaultVersionId(tx, work, "pages");
      return defaultId === null
        ? ({ type: "uncovered-date" } as const)
        : ({ type: "expression", id: defaultId } as const);
    }

    const asOfDate = sql`${asOf}::date`;
    const [expression] = await tx
      .select({ id: legislationDocuments.id })
      .from(legislationDocuments)
      .where(
        and(
          ...workKeyConditions(work, "pages"),
          inForceOn(legislationVersionRef(legislationDocuments), asOfDate),
        ),
      )
      .orderBy(
        desc(versionSortKey(legislationDocuments.versionValidFrom)),
        desc(legislationDocuments.id),
      )
      .limit(1);

    if (expression !== undefined) {
      return { type: "expression", id: expression.id } as const;
    }

    const inconsistent = await selectInconsistentWindowVersions(tx, {
      conditions: workKeyConditions(work, "pages"),
      asOf: asOfDate,
    });
    if (inconsistent.length > 0) {
      return {
        type: LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT,
        versions: inconsistent,
      } as const;
    }
    // A Work held only as promulgated reads as that text on a date, as it
    // does without one; its kind travels with the reply.
    const promulgated = await selectPromulgatedOnlyVersion(tx, {
      conditions: workKeyConditions(work, "pages"),
      asOf: asOfDate,
    });
    return promulgated === null
      ? ({ type: "uncovered-date" } as const)
      : ({ type: "expression", id: promulgated } as const);
  });

  if (resolved.type === STATUTE_ADDRESS_AMBIGUOUS) {
    return status(409, {
      type: STATUTE_ADDRESS_AMBIGUOUS,
      message: "Multiple legislation works share this address",
    });
  }
  if (resolved.type === "unknown-work") {
    return status(404, { message: "Legislation document not found" });
  }

  // Separating "no such act" from "no window covers that date" is the whole
  // answer for a reader who asked for a date the corpus does not cover.
  if (resolved.type === "uncovered-date") {
    return status(404, {
      message: "No version of this legislation was in force on the given date",
    });
  }

  if (resolved.type === LEGISLATION_PUBLISHER_WINDOW_INCONSISTENT) {
    return status(404, publisherWindowInconsistentBody(resolved.versions));
  }

  return await readPublicLegislationHandler(
    resolved.id,
    legislationDb,
    "pages",
  );
};
