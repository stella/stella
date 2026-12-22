import { Result, TaggedError } from "better-result";
import { sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as v from "valibot";

import {
  PUBLIC_CASE_LAW_COUNTRIES,
  publicCaseLawCountry,
} from "@stll/api-contract/case-law-launch-readiness";
import { parseCaseLawReadingLanguages } from "@stll/api-contract/case-law-reading-languages";
import type { DecisionHeadnotePreview } from "@stll/api-contract/case-law-text-field";
import { readDecisionHeadnote } from "@stll/case-law-ingestion-core/decision-text";

import { publishedCaseLawDecisions } from "@/api/db/schema";
import { readBrowseFacets } from "@/api/handlers/case-law/decisions/facets";
import {
  loadShelfCourtEntries,
  readShelfCourts,
  type ShelfCourt,
} from "@/api/handlers/case-law/decisions/shelf-courts";
import { status } from "@/api/http/status";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { servedCitationCount } from "@/api/lib/case-law/decision-citation-tracking";
import {
  decisionDateSortKeySql,
  rawDecisionDate,
} from "@/api/lib/case-law/decision-date-order";
import { languageVersionRankSql } from "@/api/lib/case-law/decision-language-sql";
import { whileDecisionTextShownSql } from "@/api/lib/case-law/decision-text-availability";
import {
  hasPreferredWorkVersionSql,
  normalizedDecisionLanguageSql,
} from "@/api/lib/case-law/decision-work";
import {
  type PublicDecisionLanguageAlternate,
  readPublicDecisionLanguageAlternatesInTx,
} from "@/api/lib/case-law/language-alternates";
import { readNonRedistributableCaseLawSourceIds } from "@/api/lib/case-law/non-redistributable-sources";
import {
  publisherHeadnoteMetadataSql,
  publisherKeywordsMetadataSql,
} from "@/api/lib/case-law/publisher-summary";
import { redistributableCaseLawSourceSqlFor } from "@/api/lib/case-law/redistribution";
import { executedRows } from "@/api/lib/db/executed-rows";
import { errorTag } from "@/api/lib/errors/utils";
import { createTtlResultCache } from "@/api/lib/legal-search/browse-facets-cache";
import { isCorpusIndexJurisdiction } from "@/api/lib/legal-search/index-naming";
import {
  readPublicLawCountry,
  tPublicLawCountry,
} from "@/api/lib/legal-search/public-law-country";
import { LIMITS } from "@/api/lib/limits";
import { logger } from "@/api/lib/observability/logger";
import { brandPersistedCaseLawDecisionId } from "@/api/lib/safe-id-boundaries";

/**
 * The entry shelf when nothing has been typed: the newest decisions of the
 * jurisdiction's apex courts (by declared rank, see `shelf-courts.ts`), a few
 * per court. Whole-corpus and slow-moving, so it is cached the way the facets
 * are.
 */

export const listLatestDecisionsQuerySchema = v.object({
  country: tPublicLawCountry,
  /**
   * The reader's languages, most preferred first, comma-separated: which
   * version of a multilingual decision the shelf shows.
   */
  readingLanguages: v.optional(v.pipe(v.string(), v.maxLength(128))),
});

type ListLatestDecisionsQuery = v.InferOutput<
  typeof listLatestDecisionsQuerySchema
>;

export type LatestDecision = {
  id: SafeId<"caseLawDecision">;
  caseNumber: string;
  slug: string | null;
  ecli: string | null;
  court: string;
  country: string;
  language: string;
  languageAlternates: readonly PublicDecisionLanguageAlternate[];
  decisionDate: string | null;
  decisionType: string | null;
  headnote: DecisionHeadnotePreview;
  citationCount: number | null;
};

export type LatestDecisionsByCourt = {
  court: string;
  /** The seeded rank label the court matched (`constitutional`, `supreme`). */
  tierLabel: ShelfCourt["tierLabel"];
  decisions: LatestDecision[];
};

type LatestDecisions = {
  country: string;
  courts: LatestDecisionsByCourt[];
};

class LatestDecisionsError extends TaggedError("LatestDecisionsError")<{
  message: string;
  cause?: unknown;
}> {}

/**
 * How long a process serves a shelf it read: also the longest a decision
 * whose text was withdrawn stays on it (`DECISION_TEXT_BOUNDED_DELAYS`).
 */
export const LATEST_CACHE_TTL_MS = 5 * 60 * 1000;
const LATEST_CACHE_MAX_ENTRIES = 16;

/** The query's decision row, as `d`, for predicates over its columns. */
const shelfDecision = alias(publishedCaseLawDecisions, "d");

const toNullableString = (value: unknown): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const requiredString = (row: Record<string, unknown>, key: string): string => {
  const value = row[key];
  if (typeof value !== "string") {
    throw new LatestDecisionsError({
      message: `Newest decisions row is missing ${key}`,
    });
  }
  return value;
};

type ReadLatestDecisionsByCourtOptions = {
  caseLawDb: CaseLawPublicReadDb;
  country: string;
  /** Shelf order; highest-ranked court first. */
  courts: readonly ShelfCourt[];
  /** The reader's languages, most preferred first (`caseLawReadingLanguages`). */
  readingLanguages: readonly string[];
};

/**
 * The newest decisions of the given courts, a few per court, in the courts'
 * order. One statement for every court: the lateral walks each court's slice
 * of the date index backwards and stops after a handful of rows. A
 * multilingual decision appears once, by the version the reader reads first
 * (their languages, then the language of the case, the oldest among equals),
 * the same rule the browse list applies.
 */
export const readLatestDecisionsByCourt = async ({
  caseLawDb,
  country,
  courts,
  readingLanguages,
}: ReadLatestDecisionsByCourtOptions): Promise<LatestDecisionsByCourt[]> => {
  if (courts.length === 0) {
    return [];
  }
  const siblingRank = languageVersionRankSql(
    {
      language: sql.raw("sibling.language"),
      metadata: sql.raw("sibling.metadata"),
    },
    readingLanguages,
  );
  const rowRank = languageVersionRankSql(
    { language: sql.raw("d.language"), metadata: sql.raw("d.metadata") },
    readingLanguages,
  );
  const earlierSibling = sql`
    SELECT sibling.id
    FROM case_law_published_decisions sibling
    JOIN case_law_sources sibling_source
      ON sibling_source.id = sibling.source_id
     AND ${sql.raw(redistributableCaseLawSourceSqlFor("sibling_source"))}
    WHERE sibling.language_group_key = d.language_group_key
      AND sibling.country = d.country
      AND sibling.court = d.court
      AND ${normalizedDecisionLanguageSql(sql.raw("sibling.language"))} <> ${normalizedDecisionLanguageSql(sql.raw("d.language"))}
      AND (${siblingRank}, sibling.created_at, sibling.id)
        < (${rowRank}, d.created_at, d.id)`;
  const { rows, alternatesByGroupKey } = await caseLawDb(async (tx) => {
    const result: unknown = await tx.execute(sql`
        SELECT
          d.id,
          d.case_number,
          d.slug,
          d.ecli,
          d.court,
          d.country,
          d.language,
          d.language_group_key,
          d.decision_date::text AS decision_date,
          d.decision_type,
          d.citation_count,
          -- Read from the decision's text: none while it is not shown.
          ${whileDecisionTextShownSql(shelfDecision, publisherHeadnoteMetadataSql(sql.raw("d.metadata")))} AS headnote,
          ${whileDecisionTextShownSql(shelfDecision, publisherKeywordsMetadataSql(sql.raw("d.metadata")))} AS keywords
        FROM jsonb_array_elements_text(${JSON.stringify(courts.map((shelf) => shelf.court))}::text::jsonb)
          WITH ORDINALITY AS shelf(court, ordinality)
        CROSS JOIN LATERAL (
          -- Named columns, never a wildcard: the public reader role sees only
          -- the allowlisted columns, and d.* would ask for the rest.
          SELECT
            d.id,
            d.case_number,
            d.slug,
            d.ecli,
            d.court,
            d.country,
            d.language,
            d.language_group_key,
            d.decision_date,
            d.decision_type,
            d.citation_count,
            d.metadata,
            d.redacted_at,
            d.text_withdrawn_at,
            d.created_at
          FROM case_law_published_decisions d
          JOIN case_law_sources s
            ON s.id = d.source_id
           AND ${sql.raw(redistributableCaseLawSourceSqlFor("s"))}
          WHERE d.country = ${country}
            AND d.court = shelf.court
            AND NOT ${hasPreferredWorkVersionSql(
              {
                id: sql.raw("d.id"),
                languageGroupKey: sql.raw("d.language_group_key"),
              },
              earlierSibling,
            )}
          ORDER BY ${decisionDateSortKeySql(sql.raw("d.decision_date"))} DESC, d.id DESC
          LIMIT ${LIMITS.caseLawLatestPerCourt}
        ) d
        ORDER BY shelf.ordinality, ${decisionDateSortKeySql(sql.raw("d.decision_date"))} DESC, d.id DESC
      `);
    const shelfRows = executedRows(result).filter(isRecord);
    const shelfAlternates = await readPublicDecisionLanguageAlternatesInTx(
      tx,
      shelfRows.map((row) => toNullableString(row["language_group_key"])),
    );
    return { rows: shelfRows, alternatesByGroupKey: shelfAlternates };
  });

  const byCourt = new Map<string, LatestDecision[]>(
    courts.map((shelf) => [shelf.court, []]),
  );
  for (const row of rows) {
    const court = requiredString(row, "court");
    const decisions = byCourt.get(court);
    if (decisions === undefined) {
      throw new LatestDecisionsError({
        message: "Newest decisions row names a court outside the shelf",
      });
    }
    decisions.push({
      id: brandPersistedCaseLawDecisionId(requiredString(row, "id")),
      caseNumber: requiredString(row, "case_number"),
      slug: toNullableString(row["slug"]),
      ecli: toNullableString(row["ecli"]),
      court,
      country: requiredString(row, "country"),
      language: requiredString(row, "language"),
      languageAlternates: alternatesByGroupKey.alternatesFor({
        id: requiredString(row, "id"),
        languageGroupKey: toNullableString(row["language_group_key"]),
      }),
      decisionDate: rawDecisionDate(row["decision_date"]),
      decisionType: toNullableString(row["decision_type"]),
      headnote: readDecisionHeadnote({
        headnote: row["headnote"],
        keywords: row["keywords"],
      }),
      citationCount: servedCitationCount({
        country: requiredString(row, "country"),
        count: Number(row["citation_count"]) || 0,
      }),
    });
  }

  return courts.flatMap(({ court, tierLabel }) => {
    const decisions = byCourt.get(court);
    return decisions === undefined || decisions.length === 0
      ? []
      : [{ court, tierLabel, decisions }];
  });
};

type LatestDecisionsLoad = {
  caseLawDb: CaseLawPublicReadDb;
  country: string;
  excludedSourceIds: readonly string[];
  readingLanguages: readonly string[];
};

const loadLatestDecisions = async ({
  caseLawDb,
  country,
  readingLanguages,
}: LatestDecisionsLoad): Promise<
  Result<LatestDecisions, LatestDecisionsError>
> =>
  await Result.tryPromise({
    try: async () => {
      const courts = await readShelfCourts({
        caseLawDb,
        country,
        entries: await loadShelfCourtEntries(country),
        readFacets: async (jurisdiction) =>
          await readBrowseFacets(jurisdiction, caseLawDb),
      });
      const groups = await readLatestDecisionsByCourt({
        caseLawDb,
        country,
        courts,
        readingLanguages,
      });
      // The statement above dropped every candidate without public rows, so
      // the cap counts only courts a reader will see.
      return { country, courts: groups.slice(0, LIMITS.caseLawLatestCourts) };
    },
    catch: (cause) =>
      new LatestDecisionsError({
        message: "Newest decisions could not be read",
        cause,
      }),
  });

/**
 * Forget every shelf this process kept, so a test that repeats a read reads
 * it again instead of reading the previous answer.
 */
export const resetLatestDecisionsForTesting = (): void => {
  latestDecisions.clear();
};

/** A process's shelves, on `now`: production keeps one; a probe builds its own. */
export const createLatestDecisionsShelves = (now?: () => number) =>
  createTtlResultCache({
    load: loadLatestDecisions,
    // Source policy is an input to the answer, so a revocation changes the key
    // instead of waiting out the window; sorted because the set has no order.
    // The reading languages too: each order answers with other versions.
    key: ({
      country,
      excludedSourceIds,
      readingLanguages,
    }: LatestDecisionsLoad) =>
      `${country}:${excludedSourceIds.toSorted().join(",")}:${readingLanguages.join(",")}`,
    ttlMs: LATEST_CACHE_TTL_MS,
    maxEntries: LATEST_CACHE_MAX_ENTRIES,
    ...(now === undefined ? {} : { now }),
  });

const latestDecisions = createLatestDecisionsShelves();

export const listLatestDecisionsHandler = async (
  { country, readingLanguages }: ListLatestDecisionsQuery,
  caseLawDb: CaseLawPublicReadDb,
) => {
  const countryRead = readPublicLawCountry(country, {
    domain: "caseLaw",
    admitted: PUBLIC_CASE_LAW_COUNTRIES,
    surface: "search",
  });
  if (countryRead.kind === "unavailable") {
    return countryRead.answer;
  }
  if (countryRead.kind === "unreadable") {
    return status(400, { message: countryRead.message });
  }
  const publicCountry = publicCaseLawCountry(countryRead.country);
  if (publicCountry === null || !isCorpusIndexJurisdiction(publicCountry)) {
    return status(404, { message: "Not Found" });
  }
  const jurisdiction = publicCountry;
  const empty: LatestDecisions = { country: jurisdiction, courts: [] };

  const excludedSourceIds =
    await readNonRedistributableCaseLawSourceIds(caseLawDb);
  if (Result.isError(excludedSourceIds)) {
    logger.warn("case_law.latest_decisions.unavailable", {
      "error.type": errorTag(excludedSourceIds.error),
    });
    return empty;
  }

  const result = await latestDecisions({
    caseLawDb,
    country: jurisdiction,
    excludedSourceIds: excludedSourceIds.value,
    readingLanguages: parseCaseLawReadingLanguages(readingLanguages),
  });
  if (Result.isError(result)) {
    // The shelf is the page's empty state, not its content: without it the
    // box still resolves and searches, so degrade rather than fail.
    logger.warn("case_law.latest_decisions.unavailable", {
      "error.type": errorTag(result.error),
    });
    return empty;
  }
  return result.value;
};
