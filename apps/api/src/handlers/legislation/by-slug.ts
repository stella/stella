import { and, asc, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import { PUBLIC_LEGISLATION_PAGE_COUNTRIES } from "@stll/api-contract/legislation-publication";
import {
  isStatuteSlug,
  STATUTE_SLUG_MAX_LENGTH,
  STATUTE_SLUG_PATTERN,
} from "@stll/api-contract/statute-route";
import { documentWindowQuerySchema } from "@stll/legal-ast/document-window";

import { legislationDocuments, legislationSources } from "@/api/db/schema";
import {
  resolveStoredWording,
  statuteRefusal,
} from "@/api/handlers/legislation/by-eli";
import { readPublicLegislationHandler } from "@/api/handlers/legislation/get";
import {
  selectDefaultVersionId,
  workKeyConditions,
} from "@/api/handlers/legislation/work-key";
import { status } from "@/api/http/status";
import { wordingBasis } from "@/api/lib/legal-search/legal-answer-basis";
import { publishedLegislationDocumentFor } from "@/api/lib/legal-search/legislation-redistribution";
import { legalDayAt } from "@/api/lib/legal-search/legislation-validity-window";
import {
  readPublicLawCountry,
  tPublicLawCountry,
} from "@/api/lib/legal-search/public-law-country";
import type { LegislationReadDb } from "@/api/lib/legislation-public-read-db";

export const readStatuteBySlugParamsSchema = v.object({
  slug: v.pipe(
    v.string(),
    v.maxLength(STATUTE_SLUG_MAX_LENGTH),
    v.regex(new RegExp(STATUTE_SLUG_PATTERN, "u")),
  ),
});

export const readStatuteBySlugQuerySchema = v.object({
  country: tPublicLawCountry,
  asOf: v.optional(apiDateSchema),
  window: documentWindowQuerySchema,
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
    return status(
      404,
      statuteRefusal({
        type: "unknown-work",
        basis: { ...wordingBasis({ scope: slug }), read: "request" },
      }),
    );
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
    // The segment is not unique by itself: a Work's consolidations all carry
    // it. Ordering makes the pick deterministic, so two identically named
    // Works in one jurisdiction always resolve to the same one rather than
    // to whatever the planner returned first.
    const [work] = await tx
      .select({
        today: sql<string>`${legalDayAt(legislationDocuments.country)}::text`,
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
      .orderBy(asc(legislationDocuments.eli), asc(legislationDocuments.id))
      .limit(1);

    if (work === undefined) {
      return {
        type: "unknown-work",
        basis: wordingBasis({ scope: slug, asOf }),
      } as const;
    }

    if (asOf === undefined) {
      const defaultId = await selectDefaultVersionId(tx, work, "pages");
      if (defaultId !== null) {
        return { type: "expression", id: defaultId, asOf: work.today } as const;
      }
    }

    return await resolveStoredWording(tx, {
      workConditions: workKeyConditions(work, "pages"),
      scope: work.eli,
      date: asOf,
    });
  });
  if (resolved.type !== "expression" && resolved.type !== "promulgated-only") {
    return status(404, statuteRefusal(resolved));
  }

  return await readPublicLegislationHandler(
    resolved.id,
    legislationDb,
    "pages",
    { window: query.window, asOf: resolved.asOf },
  );
};
