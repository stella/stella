import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { chunk as chunkItems } from "@stll/concurrency/chunk";

import { caseLawSources, publishedCaseLawDecisions } from "@/api/db/schema";
import { arrayOrEmpty } from "@/api/lib/array";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { decisionDateSortKeySql } from "@/api/lib/case-law/decision-date-order";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";
import { SITEMAP_RANGE_ROWS_CEILING } from "@/api/lib/case-law/sitemap-shard-budget";
import type { SitemapShardBody } from "@/api/lib/case-law/sitemap-shard-file";
import {
  SITEMAP_UNDATED_MONTH,
  SITEMAP_UNDATED_YEAR,
  sitemapDocumentRepresentativeFor,
  sitemapHasLanguageAlternatesFor,
  sitemapRangeConditionsFor,
} from "@/api/lib/case-law/sitemap-shard-sql";
import type { SitemapRange } from "@/api/lib/case-law/sitemap-shard-sql";
import { LIMITS } from "@/api/lib/limits";
import { logger } from "@/api/lib/observability/logger";

/** A sitemap shard's month as its route and its row name it. */
type SitemapShardMonth = { country: string; year: string; month: string };

const SITEMAP_LANGUAGE_ALTERNATE_GROUP_BATCH_SIZE = 1000;
// Realistic ceiling for distinct language variants of one logical decision; used
// to bound the per-batch alternates read so a single languageGroupKey matching
// many rows cannot make the query grow unbounded. Single-sourced with the
// decision-detail alternate read (read-by-id.ts) via LIMITS.
const MAX_LANGUAGES_PER_ALTERNATE_GROUP =
  LIMITS.caseLawLanguageAlternatesPerGroupMax;
const SITEMAP_LANGUAGE_ALTERNATE_ROW_LIMIT =
  SITEMAP_LANGUAGE_ALTERNATE_GROUP_BATCH_SIZE *
    MAX_LANGUAGES_PER_ALTERNATE_GROUP +
  1;
const LANGUAGE_SEGMENT_REGEX = /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/u;

type SitemapDecisionAlternate = {
  caseNumber: string;
  country: string;
  court: string;
  id: SafeId<"caseLawDecision">;
  language: string;
  slug: string | null;
  updatedAt: Date;
};

type SitemapDecisionRow = SitemapDecisionAlternate & {
  languageGroupKey: string | null;
};

const normalizeLanguageSegment = (language: string): string | null => {
  const normalized = language.trim().toLowerCase().replace(/_/gu, "-");
  if (!normalized || !LANGUAGE_SEGMENT_REGEX.test(normalized)) {
    return null;
  }

  return normalized;
};

// The half-open [start, end) day range covered by one dated month, or `null`
// when `year` and `month` do not name one.
const getShardDateRange = (
  year: string,
  month: string,
): { end: string; start: string } | null => {
  const yearValue = parseIntegerToken(year, {
    sign: "unsigned",
    min: 0,
    max: 9999,
  });
  const monthValue = parseIntegerToken(month, {
    sign: "unsigned",
    min: 1,
    max: 12,
  });
  if (yearValue.isErr() || monthValue.isErr()) {
    return null;
  }
  const endMonth =
    monthValue.value === 12
      ? "01"
      : String(monthValue.value + 1).padStart(2, "0");
  const endYear = monthValue.value === 12 ? String(yearValue.value + 1) : year;

  return { end: `${endYear}-${endMonth}-01`, start: `${year}-${month}-01` };
};

/**
 * A month's decisions, stated on the key of
 * `case_law_decisions_country_date_published_idx` so the month is one range of
 * it: the dated month a half-open day range, the undated one `-infinity`.
 */
export const getShardConditions = ({
  country,
  month,
  year,
}: SitemapShardMonth): SQL[] | { error: "invalidShard" } => {
  const key = decisionDateSortKeySql(publishedCaseLawDecisions.decisionDate);
  const conditions: SQL[] = [
    eq(publishedCaseLawDecisions.country, country.toUpperCase()),
  ];

  if (year === SITEMAP_UNDATED_YEAR || month === SITEMAP_UNDATED_MONTH) {
    if (year !== SITEMAP_UNDATED_YEAR || month !== SITEMAP_UNDATED_MONTH) {
      return { error: "invalidShard" };
    }
    conditions.push(sql`${key} = '-infinity'::date`);
  } else {
    const range = getShardDateRange(year, month);
    if (range === null) {
      return { error: "invalidShard" };
    }
    conditions.push(
      sql`${key} >= ${range.start}::date`,
      sql`${key} < ${range.end}::date`,
    );
  }

  return conditions;
};

/**
 * The language versions of `languageGroupKeys` in `country`, the shard's own:
 * the same country as the probes that decide whether a listed decision has
 * alternates (`sitemapHasLanguageAlternatesFor`) and which version is listed
 * (`sitemapDocumentRepresentativeFor`), and as the change trigger's sibling
 * logging, so what a file lists, what it is read for and what invalidates it
 * agree. Read on `case_law_decisions_language_group_published_idx`, whose key
 * leads with the country and the group. Exported for its plan test.
 */
export const readSitemapDecisionAlternates = (
  tx: CaseLawPublicReadTransaction,
  {
    country,
    languageGroupKeys,
  }: { country: string; languageGroupKeys: string[] },
) =>
  tx
    .select({
      id: publishedCaseLawDecisions.id,
      caseNumber: publishedCaseLawDecisions.caseNumber,
      slug: publishedCaseLawDecisions.slug,
      country: publishedCaseLawDecisions.country,
      court: publishedCaseLawDecisions.court,
      language: publishedCaseLawDecisions.language,
      languageGroupKey: publishedCaseLawDecisions.languageGroupKey,
      updatedAt: publishedCaseLawDecisions.updatedAt,
    })
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(
      and(
        eq(publishedCaseLawDecisions.country, country),
        inArray(publishedCaseLawDecisions.languageGroupKey, languageGroupKeys),
        redistributableCaseLawSource,
      ),
    )
    .orderBy(
      asc(publishedCaseLawDecisions.language),
      asc(publishedCaseLawDecisions.id),
    )
    .limit(SITEMAP_LANGUAGE_ALTERNATE_ROW_LIMIT);

/**
 * One shard's URLs: the listed decisions of one range of the month, in the
 * order of `case_law_decisions_country_date_published_idx`. The range is one
 * contiguous range of that index, so the read scans the range's own decisions
 * and stops one past the ceiling a file may serve, whatever the month holds.
 */
export const sitemapShardDecisionsQuery = (
  tx: CaseLawPublicReadTransaction,
  conditions: readonly SQL[],
  range: SitemapRange,
) =>
  tx
    .select({
      id: publishedCaseLawDecisions.id,
      caseNumber: publishedCaseLawDecisions.caseNumber,
      slug: publishedCaseLawDecisions.slug,
      country: publishedCaseLawDecisions.country,
      court: publishedCaseLawDecisions.court,
      language: publishedCaseLawDecisions.language,
      languageGroupKey: publishedCaseLawDecisions.languageGroupKey,
      hasLanguageAlternates: sitemapHasLanguageAlternatesFor(
        publishedCaseLawDecisions,
      ),
      updatedAt: publishedCaseLawDecisions.updatedAt,
    })
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(
      and(
        ...conditions,
        ...sitemapRangeConditionsFor(publishedCaseLawDecisions, range),
        redistributableCaseLawSource,
        sitemapDocumentRepresentativeFor(publishedCaseLawDecisions),
      ),
    )
    .orderBy(
      asc(decisionDateSortKeySql(publishedCaseLawDecisions.decisionDate)),
      asc(publishedCaseLawDecisions.id),
    )
    .limit(SITEMAP_RANGE_ROWS_CEILING + 1);

/**
 * A listed shard as its row states it: the state a file is rendered for.
 * `country` is the stored, upper-case code.
 */
export type SitemapShardState = {
  country: string;
  year: string;
  month: string;
  bucket: string;
  total: number;
  range: SitemapRange;
};

type SitemapShardRender =
  | { type: "invalidShard" }
  | { type: "capacityExceeded" }
  | { type: "body"; body: SitemapShardBody };

/**
 * The listed decisions of one shard with their language alternates: the one
 * read that builds a shard's answer. The shard read calls it when it has no
 * servable file, and the renderer (`lib/case-law/sitemap-shard-files.ts`)
 * calls it to write one, so a served file and a live read answer alike.
 */
export const renderSitemapShardBody = async (
  tx: CaseLawPublicReadTransaction,
  shard: SitemapShardState,
): Promise<SitemapShardRender> => {
  const conditions = getShardConditions(shard);
  if ("error" in conditions) {
    return { type: "invalidShard" };
  }
  // A range that grew past what one read may serve since its month was last
  // cut is refused before it is read; its recount cuts it again.
  if (shard.total > SITEMAP_RANGE_ROWS_CEILING) {
    return { type: "capacityExceeded" };
  }
  const rows = await sitemapShardDecisionsQuery(tx, conditions, shard.range);
  if (rows.length > SITEMAP_RANGE_ROWS_CEILING) {
    return { type: "capacityExceeded" };
  }

  const languageGroupKeys = [
    ...new Set(
      rows
        .filter((row) => row.hasLanguageAlternates)
        .map((row) => row.languageGroupKey)
        .filter((value): value is string => value !== null),
    ),
  ];
  const alternateRows: SitemapDecisionRow[] = [];
  // Bound rows per batch at the realistic max language variants for the up to
  // SITEMAP_LANGUAGE_ALTERNATE_GROUP_BATCH_SIZE group keys in the batch (+1 to
  // detect overflow). Without this, one languageGroupKey matching many rows
  // would make the read unbounded. Hitting the cap is a data-integrity anomaly
  // (a group exceeding the expected variant count), not a normal case: warn and
  // proceed with what loaded rather than 500 the whole sitemap.
  for (const groupKeyBatch of chunkItems(
    languageGroupKeys,
    SITEMAP_LANGUAGE_ALTERNATE_GROUP_BATCH_SIZE,
  )) {
    const batchRows = await readSitemapDecisionAlternates(tx, {
      // As the shard's decisions are read (`getShardConditions`).
      country: shard.country.toUpperCase(),
      languageGroupKeys: groupKeyBatch,
    });
    if (batchRows.length === SITEMAP_LANGUAGE_ALTERNATE_ROW_LIMIT) {
      logger.warn("case_law.sitemap.language_alternate_overflow", {
        country: shard.country,
        year: shard.year,
        month: shard.month,
        bucket: shard.bucket,
        groupKeys: groupKeyBatch.length,
        limit: SITEMAP_LANGUAGE_ALTERNATE_ROW_LIMIT,
      });
    }
    alternateRows.push(...batchRows);
  }

  const alternatesByGroupKey = new Map<string, SitemapDecisionAlternate[]>();
  const overflowedGroups = new Set<string>();
  for (const alternate of alternateRows) {
    if (alternate.languageGroupKey === null) {
      continue;
    }

    const normalizedLanguage = normalizeLanguageSegment(alternate.language);
    if (normalizedLanguage === null) {
      continue;
    }

    const storedAlternates = alternatesByGroupKey.get(
      alternate.languageGroupKey,
    );
    const groupedAlternates = arrayOrEmpty(storedAlternates);
    if (
      groupedAlternates.some(
        (groupedAlternate) =>
          normalizeLanguageSegment(groupedAlternate.language) ===
          normalizedLanguage,
      )
    ) {
      continue;
    }

    if (groupedAlternates.length >= MAX_LANGUAGES_PER_ALTERNATE_GROUP) {
      if (!overflowedGroups.has(alternate.languageGroupKey)) {
        overflowedGroups.add(alternate.languageGroupKey);
        logger.warn("case_law.sitemap.language_group_overflow", {
          groupKey: alternate.languageGroupKey,
          limit: MAX_LANGUAGES_PER_ALTERNATE_GROUP,
        });
      }
      continue;
    }

    groupedAlternates.push({
      id: alternate.id,
      caseNumber: alternate.caseNumber,
      slug: alternate.slug,
      country: alternate.country,
      court: alternate.court,
      language: alternate.language,
      updatedAt: alternate.updatedAt,
    });
    alternatesByGroupKey.set(alternate.languageGroupKey, groupedAlternates);
  }

  const body = {
    items: rows.map((row) => {
      const storedAlternates =
        row.languageGroupKey === null
          ? undefined
          : alternatesByGroupKey.get(row.languageGroupKey);
      const alternates = arrayOrEmpty(storedAlternates);

      return {
        id: row.id,
        caseNumber: row.caseNumber,
        slug: row.slug,
        country: row.country,
        court: row.court,
        language: row.language,
        languageAlternates:
          alternates.length > 1
            ? alternates.map((alternate) => ({
                ...alternate,
                updatedAt: alternate.updatedAt.toISOString(),
              }))
            : [],
        updatedAt: row.updatedAt.toISOString(),
      };
    }),
    limit: LIMITS.caseLawSitemapShardUrlLimit,
    nextCursor: null,
  } satisfies SitemapShardBody;
  return { type: "body", body };
};
