import { and, asc, eq, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
// parser-output-unchanged: list operations retain element order, numeric bounds and predicate ordering.
import { pushEach } from "@stll/collections";
import { chunk as chunkItems } from "@stll/concurrency/chunk";

import { allOf } from "@/api/db/predicates";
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
import {
  boundedReadLimit,
  readBounded,
  readCappedByGroup,
} from "@/api/lib/db/read-bounded";
import { LIMITS } from "@/api/lib/limits";
import { logger } from "@/api/lib/observability/logger";

/** A sitemap shard's month as its route and its row name it. */
type SitemapShardMonth = { country: string; year: string; month: string };

const SITEMAP_LANGUAGE_ALTERNATE_GROUP_BATCH_SIZE = 1000;
// Realistic ceiling for distinct language variants of one logical decision;
// each group's alternates are read under it, so a languageGroupKey matching
// many rows neither grows the read nor crowds out another group's versions.
// Single-sourced with the decision-detail alternate read (read-by-id.ts) via
// LIMITS.
const MAX_LANGUAGES_PER_ALTERNATE_GROUP =
  LIMITS.caseLawLanguageAlternatesPerGroupMax;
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

type SitemapDecisionAlternateRow = SitemapDecisionAlternate & {
  languageGroupKey: string;
  /** `language` as a URL segment (`normalizeLanguageSegmentSql`). */
  languageSegment: string;
};

/**
 * A version's language as a sitemap URL segment: trimmed, lower case, `_`
 * as `-`. The one normalization: the alternates read keeps one version per
 * segment with it, and the body lists a version only when the segment is a
 * language tag (`LANGUAGE_SEGMENT_REGEX`).
 */
const normalizeLanguageSegmentSql = (language: SQLWrapper) =>
  sql<string>`replace(lower(regexp_replace(${language}, '^[[:space:]]+|[[:space:]]+$', '', 'g')), '_', '-')`;

const publishedLanguageSegment = normalizeLanguageSegmentSql(
  publishedCaseLawDecisions.language,
);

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

/** The group keys the alternates read probes, one row each. */
const SITEMAP_ALTERNATE_GROUP = sql.identifier("sitemap_group");

/** One group's versions, before each language segment keeps its first. */
const SITEMAP_GROUP_VERSIONS = "sitemap_group_versions";

/**
 * One language group's versions in `country`, the shard's own: the same
 * country as the probes that decide whether a listed decision has alternates
 * (`sitemapHasLanguageAlternatesFor`) and which version is listed
 * (`sitemapDocumentRepresentativeFor`), and as the change trigger's sibling
 * logging, so what a file lists, what it is read for and what invalidates it
 * agree. Correlated with the group key of `sitemapDecisionAlternatesOfGroups`
 * and read on `case_law_decisions_language_group_published_idx`, whose key
 * leads with the country and the group. One version per language segment,
 * the first by stored language and id, so the per-group cap
 * (`readSitemapDecisionAlternates`) counts languages, not versions. A segment
 * that is no language tag is dropped afterwards, so such rows take cap slots
 * only in a group holding more segments than the cap.
 */
export const sitemapDecisionAlternatesOfGroup = (
  tx: CaseLawPublicReadTransaction,
  country: string,
) => {
  const versions = tx
    .select({
      id: publishedCaseLawDecisions.id,
      caseNumber: publishedCaseLawDecisions.caseNumber,
      slug: publishedCaseLawDecisions.slug,
      country: publishedCaseLawDecisions.country,
      court: publishedCaseLawDecisions.court,
      language: publishedCaseLawDecisions.language,
      languageSegment: publishedLanguageSegment.as("language_segment"),
      updatedAt: publishedCaseLawDecisions.updatedAt,
      // The version's place among its segment's, first by stored language
      // and id: the one version a segment keeps.
      segmentRank: sql<number>`row_number() OVER (
        PARTITION BY ${publishedLanguageSegment}
        ORDER BY ${publishedCaseLawDecisions.language}, ${publishedCaseLawDecisions.id}
      )`.as("segment_rank"),
    })
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(
      and(
        eq(publishedCaseLawDecisions.country, country),
        eq(
          publishedCaseLawDecisions.languageGroupKey,
          sql`${SITEMAP_ALTERNATE_GROUP}.key`,
        ),
        redistributableCaseLawSource,
      ),
    )
    .as(SITEMAP_GROUP_VERSIONS);
  return tx
    .select({
      id: versions.id,
      caseNumber: versions.caseNumber,
      slug: versions.slug,
      country: versions.country,
      court: versions.court,
      language: versions.language,
      languageSegment: versions.languageSegment,
      updatedAt: versions.updatedAt,
    })
    .from(versions)
    .where(eq(versions.segmentRank, 1));
};

/** A column of the group's versions (`sitemapDecisionAlternatesOfGroup`). */
const groupVersionColumn = (name: string) =>
  sql`${sql.identifier(SITEMAP_GROUP_VERSIONS)}.${sql.identifier(name)}`;

/**
 * The order a group's kept versions are read in: language segment, then the
 * stored language and id.
 */
export const SITEMAP_DECISION_ALTERNATES_ORDER = [
  asc(groupVersionColumn("language_segment")),
  asc(groupVersionColumn("language")),
  asc(groupVersionColumn("id")),
] as const;

type SitemapAlternatesOfGroup = ReturnType<
  ReturnType<
    ReturnType<typeof sitemapDecisionAlternatesOfGroup>["orderBy"]
  >["limit"]
>;

/**
 * Each of `languageGroupKeys` joined to its own capped versions
 * (`sitemapDecisionAlternatesOfGroup` under `perGroup` rows), so one group's
 * size never decides how many versions another group reads. The read holds
 * at most `perGroup` rows for each key.
 */
export const sitemapDecisionAlternatesOfGroups = (
  tx: CaseLawPublicReadTransaction,
  {
    languageGroupKeys,
    ofGroup,
    perGroup,
  }: {
    languageGroupKeys: readonly string[];
    ofGroup: SitemapAlternatesOfGroup;
    perGroup: number;
  },
) => {
  const alternates = ofGroup.as("alternates");
  return (
    tx
      .select({
        id: alternates.id,
        caseNumber: alternates.caseNumber,
        slug: alternates.slug,
        country: alternates.country,
        court: alternates.court,
        language: alternates.language,
        languageSegment: alternates.languageSegment,
        languageGroupKey: sql<string>`${SITEMAP_ALTERNATE_GROUP}.key`,
        updatedAt: alternates.updatedAt,
      })
      .from(
        sql`unnest(ARRAY[${sql.join(
          languageGroupKeys.map((key) => sql`${key}`),
          sql`, `,
        )}]::text[]) AS ${SITEMAP_ALTERNATE_GROUP}(key)`,
      )
      .innerJoinLateral(alternates, sql`true`)
      // Each group's versions in the order the group read them
      // (`SITEMAP_DECISION_ALTERNATES_ORDER`), so the version a cap leaves out
      // is that read's last, the one past the cap.
      .orderBy(
        sql`${SITEMAP_ALTERNATE_GROUP}.key`,
        asc(alternates.languageSegment),
        asc(alternates.language),
        asc(alternates.id),
      )
      .limit(languageGroupKeys.length * perGroup)
  );
};

/**
 * The language versions of `languageGroupKeys` in `country`, at most
 * `MAX_LANGUAGES_PER_ALTERNATE_GROUP` per group in
 * `SITEMAP_DECISION_ALTERNATES_ORDER`; `overflowed` names the groups that
 * held more.
 */
export const readSitemapDecisionAlternates = async (
  tx: CaseLawPublicReadTransaction,
  {
    country,
    languageGroupKeys,
  }: { country: string; languageGroupKeys: readonly string[] },
) =>
  await readCappedByGroup(
    sitemapDecisionAlternatesOfGroup(tx, country).orderBy(
      ...SITEMAP_DECISION_ALTERNATES_ORDER,
    ),
    {
      cap: MAX_LANGUAGES_PER_ALTERNATE_GROUP,
      readRows: async (ofGroup) =>
        await sitemapDecisionAlternatesOfGroups(tx, {
          languageGroupKeys,
          ofGroup,
          perGroup: boundedReadLimit(MAX_LANGUAGES_PER_ALTERNATE_GROUP),
        }),
      groupKeyOf: (row) => row.languageGroupKey,
    },
  );

/**
 * One shard's URLs: the listed decisions of one range of the month. The
 * range is one contiguous range of
 * `case_law_decisions_country_date_published_idx`, read in that index's order
 * (`SITEMAP_SHARD_DECISIONS_ORDER`) under `readBounded` at the ceiling a file
 * may serve (`renderSitemapShardBody`), so the read scans the range's own
 * decisions and stops one past that ceiling, whatever the month holds.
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
      allOf([
        ...conditions,
        ...sitemapRangeConditionsFor(publishedCaseLawDecisions, range),
        redistributableCaseLawSource,
        sitemapDocumentRepresentativeFor(publishedCaseLawDecisions),
      ]),
    );

/** The order of `case_law_decisions_country_date_published_idx`. */
export const SITEMAP_SHARD_DECISIONS_ORDER = [
  asc(decisionDateSortKeySql(publishedCaseLawDecisions.decisionDate)),
  asc(publishedCaseLawDecisions.id),
] as const;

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

/** A render's statement that ran, and what it read. */
type SitemapShardStatementRan<Value> = { type: "ran"; value: Value };

/**
 * Runs each statement of a render, or declines to start it with `Declined`,
 * which the render then answers with, reading no further. The live read
 * runs every statement (`runEverySitemapShardStatement`), so its render
 * answers no `Declined`; the renderer stops once its run's time is spent.
 */
export type SitemapShardStatementRunner<Declined extends { type: "stopped" }> =
  <Value>(
    statement: () => Promise<Value>,
  ) => Promise<SitemapShardStatementRan<Value> | Declined>;

export const runEverySitemapShardStatement: SitemapShardStatementRunner<
  never
> = async (statement) => ({ type: "ran", value: await statement() });

/**
 * The listed decisions of one shard with their language alternates: the one
 * read that builds a shard's answer. The shard read calls it when it has no
 * servable file, and the renderer (`lib/case-law/sitemap-shard-files.ts`)
 * calls it to write one, so a served file and a live read answer alike.
 * Each statement runs under `runStatement`; one it declines is answered with
 * what the runner declined it with, between statements, with nothing built.
 */
export const renderSitemapShardBody = async <
  Declined extends { type: "stopped" } = never,
>(
  tx: CaseLawPublicReadTransaction,
  shard: SitemapShardState,
  runStatement: SitemapShardStatementRunner<Declined>,
): Promise<SitemapShardRender | Declined> => {
  const conditions = getShardConditions(shard);
  if ("error" in conditions) {
    return { type: "invalidShard" };
  }
  // A range that grew past what one read may serve since its month was last
  // cut is refused before it is read; its recount cuts it again.
  if (shard.total > SITEMAP_RANGE_ROWS_CEILING) {
    return { type: "capacityExceeded" };
  }
  const read = await runStatement(
    async () =>
      await readBounded(
        sitemapShardDecisionsQuery(tx, conditions, shard.range).orderBy(
          ...SITEMAP_SHARD_DECISIONS_ORDER,
        ),
        SITEMAP_RANGE_ROWS_CEILING,
      ),
  );
  if (read.type !== "ran") {
    return read;
  }
  if (read.value.type === "overflow") {
    return { type: "capacityExceeded" };
  }
  const { rows } = read.value;

  const languageGroupKeys = [
    ...new Set(
      rows
        .filter((row) => row.hasLanguageAlternates)
        .map((row) => row.languageGroupKey)
        .filter((value): value is string => value !== null),
    ),
  ];
  const alternateRows: SitemapDecisionAlternateRow[] = [];
  // Each group reads at most its realistic count of language variants, so a
  // group holding more is a data anomaly confined to that group: warn and
  // serve its leading versions rather than refuse the shard.
  for (const groupKeyBatch of chunkItems(
    languageGroupKeys,
    SITEMAP_LANGUAGE_ALTERNATE_GROUP_BATCH_SIZE,
  )) {
    const alternatesRead = await runStatement(
      async () =>
        await readSitemapDecisionAlternates(tx, {
          // As the shard's decisions are read (`getShardConditions`).
          country: shard.country.toUpperCase(),
          languageGroupKeys: groupKeyBatch,
        }),
    );
    if (alternatesRead.type !== "ran") {
      return alternatesRead;
    }
    const batch = alternatesRead.value;
    if (batch.type === "complete") {
      pushEach(alternateRows, batch.rows);
      continue;
    }
    for (const groupKey of batch.overflowed) {
      logger.warn("case_law.sitemap.language_group_overflow", {
        groupKey: String(groupKey),
        limit: MAX_LANGUAGES_PER_ALTERNATE_GROUP,
      });
    }
    pushEach(alternateRows, batch.shown);
  }

  const alternatesByGroupKey = new Map<string, SitemapDecisionAlternate[]>();
  // The read holds one version per language segment already.
  for (const alternate of alternateRows) {
    if (!LANGUAGE_SEGMENT_REGEX.test(alternate.languageSegment)) {
      continue;
    }

    const storedAlternates = alternatesByGroupKey.get(
      alternate.languageGroupKey,
    );
    const groupedAlternates = arrayOrEmpty(storedAlternates);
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
