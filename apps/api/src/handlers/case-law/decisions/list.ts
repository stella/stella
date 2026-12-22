import { panic } from "better-result";
import { eq, not, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { alias, unionAll } from "drizzle-orm/pg-core";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import * as v from "valibot";

import { apiDateSchema } from "@stll/api-contract/api-date";
import {
  caseLawCourtFilterSchema,
  caseLawDecisionTypeFilterSchema,
} from "@stll/api-contract/case-law-decision-filters";
import {
  PUBLIC_CASE_LAW_COUNTRIES,
  publicCaseLawCountry,
} from "@stll/api-contract/case-law-launch-readiness";
import {
  CASE_LAW_READING_LANGUAGES_PARAM_MAX_CHARS,
  CASE_LAW_READING_LANGUAGES_PARAM_PATTERN,
  parseCaseLawReadingLanguages,
} from "@stll/api-contract/case-law-reading-languages";
import { numberFromString } from "@stll/api-contract/http-input";
import {
  DECISION_LIST_SORTS,
  type DecisionListSort,
  DEFAULT_DECISION_LIST_SORT,
} from "@stll/api-contract/search";
import { readDecisionHeadnote } from "@stll/case-law-ingestion-core/decision-text";
import { compareCodeUnit } from "@stll/collation";
import { pushEach } from "@stll/collections";

import { allOf } from "@/api/db/predicates";
import { caseLawSources, publishedCaseLawDecisions } from "@/api/db/schema";
import { status } from "@/api/http/status";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  courtPresentation,
  readCourtRegistry,
} from "@/api/lib/case-law/court-presentation";
import type { CourtWeightMap } from "@/api/lib/case-law/court-weights";
import { servedCitationCount } from "@/api/lib/case-law/decision-citation-tracking";
import {
  DECISION_DATE_DIRECTIONS,
  type DecisionDateBand,
  decisionDateBandAfterSql,
  decisionDateBandOrderBySql,
  decisionDateBandsFrom,
  decisionDateBandSql,
  decisionDateCursorMaxChars,
  type DecisionDatePosition,
  decisionDatePositionOf,
  decisionDateSortKeySql,
  decodeDecisionDateCursor,
  encodeDecisionDateCursor,
} from "@/api/lib/case-law/decision-date-order";
import { languageVersionRankSql } from "@/api/lib/case-law/decision-language-sql";
import {
  decisionPageOffsetSchema,
  decisionPageRequestRefusal,
} from "@/api/lib/case-law/decision-page-offset";
import { publicDecisionRowColumns } from "@/api/lib/case-law/decision-row-columns";
import {
  decisionTypeFilterSql,
  decisionTypeFoldedSql,
  decisionTypeKeySql,
  decisionTypeKeysSql,
} from "@/api/lib/case-law/decision-type-filter-sql";
import { classifiedDecisionTypeKind } from "@/api/lib/case-law/decision-type-kind";
import {
  DECISION_WORK_MANIFESTATIONS_MAX,
  groupWorkVersionsSql,
  isWorkVersionSql,
} from "@/api/lib/case-law/decision-work";
import {
  CASE_LAW_FILTER_SCOPE_BASIS,
  readCaseLawFilterScope,
} from "@/api/lib/case-law/filter-country-scope";
import {
  pageVersionColumns,
  type PublicDecisionLanguageAlternateRow,
  publicDecisionPageAlternates,
  readPublicDecisionLanguageAlternatesInTx,
} from "@/api/lib/case-law/language-alternates";
import { loadPublicCourtWeights } from "@/api/lib/case-law/public-case-law-config";
import {
  redistributableCaseLawSource,
  redistributableCaseLawSourceFor,
} from "@/api/lib/case-law/redistribution";
import { DECISION_SOURCE_REDISTRIBUTION } from "@/api/lib/case-law/redistribution-sql";
import {
  paginationCursorSchema,
  paginationLimitSchema,
  resourceIdSchema,
} from "@/api/lib/custom-schema";
import {
  readPublicLawCountry,
  tPublicLawCountry,
} from "@/api/lib/legal-search/public-law-country";
import { LIMITS } from "@/api/lib/limits";
import { createCursorPage } from "@/api/lib/pagination";
import { normalizeTenantPageLimit } from "@/api/lib/rate-limit/action-size-limits";

export const listDecisionsQuerySchema = v.object({
  limit: v.optional(
    numberFromString(paginationLimitSchema(LIMITS.caseLawSearchPageSizeMax)),
  ),
  /** A position `encodeDecisionDateCursor` wrote, scoped to the sort. */
  cursor: v.optional(
    paginationCursorSchema({
      maxChars: decisionDateCursorMaxChars(DECISION_LIST_SORTS),
    }),
  ),
  offset: v.exactOptional(numberFromString(decisionPageOffsetSchema())),
  court: v.optional(caseLawCourtFilterSchema),
  country: tPublicLawCountry,
  dateFrom: v.optional(apiDateSchema),
  dateTo: v.optional(apiDateSchema),
  decisionType: v.optional(caseLawDecisionTypeFilterSchema),
  sourceId: v.optional(resourceIdSchema("caseLawSource")),
  language: v.optional(v.pipe(v.string(), v.maxLength(8))),
  /**
   * The reader's languages, most preferred first, comma-separated: which
   * version of a multilingual decision stands for it in the listing.
   */
  readingLanguages: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(CASE_LAW_READING_LANGUAGES_PARAM_MAX_CHARS),
      v.regex(CASE_LAW_READING_LANGUAGES_PARAM_PATTERN),
    ),
  ),
  sort: v.optional(v.picklist(DECISION_LIST_SORTS)),
});

type ListDecisionsQuery = v.InferOutput<typeof listDecisionsQuerySchema>;

/** The language versions of a decision, so the sibling rule can be applied to them. */
const sibling = alias(publishedCaseLawDecisions, "sibling");
const siblingSource = alias(caseLawSources, "sibling_source");
const version = alias(publishedCaseLawDecisions, "version");

/** The table or its alias: the alias carries its own table name in the types. */
type DecisionFilterColumns = Record<
  | "country"
  | "court"
  | "decisionDate"
  | "decisionType"
  | "language"
  | "sourceId",
  AnyPgColumn
>;

/**
 * The request filters against one decision row. Applied to the listed row and
 * to its language siblings alike: a sibling the request would not list must
 * not hide the version it would.
 */
export const decisionFilterConditions = (
  query: ListDecisionsQuery,
  decision: DecisionFilterColumns,
): SQL[] => {
  const conditions: SQL[] = [];
  if (query.court) {
    conditions.push(eq(decision.court, query.court));
  }
  conditions.push(eq(decision.country, query.country));
  // Date bounds compare the walk's own sort key, so both browse indexes take
  // them as a range of the walk; on the bare column they filter a walk that
  // starts at the newest decision. The key gives undated rows `-infinity`: a
  // lower bound excludes them, an upper bound alone must exclude them itself,
  // here rather than by band, because a sibling is held to it too.
  const sortKey = decisionDateSortKeySql(decision.decisionDate);
  if (query.dateFrom) {
    conditions.push(sql`${sortKey} >= ${query.dateFrom}::date`);
  }
  if (query.dateTo) {
    conditions.push(sql`${sortKey} <= ${query.dateTo}::date`);
    if (!query.dateFrom) {
      conditions.push(sql`${sortKey} > '-infinity'::date`);
    }
  }
  if (query.decisionType) {
    conditions.push(
      decisionTypeFilterSql(
        decision.decisionType,
        query.decisionType,
        query.country,
      ),
    );
  }
  if (query.sourceId) {
    conditions.push(eq(decision.sourceId, query.sourceId));
  }
  if (query.language) {
    conditions.push(eq(decision.language, query.language));
  }
  return conditions;
};

/**
 * Whether a request's filters admit the undated band at all. A date bound
 * excludes every undated decision, so its walk stops after the dated band
 * rather than reading an empty range.
 */
export const admitsDecisionDateBand = (
  query: ListDecisionsQuery,
  band: DecisionDateBand,
): boolean => {
  switch (band) {
    case "dated":
      return true;
    case "undated":
      return query.dateFrom === undefined && query.dateTo === undefined;
    default:
      band satisfies never;
      return panic(`Unhandled decision date band: ${String(band)}`);
  }
};

type DecisionBandWalkOptions = {
  query: ListDecisionsQuery;
  sort: DecisionListSort;
  band: DecisionDateBand;
  /** Where the previous page ended, when it ended inside this band. */
  position: DecisionDatePosition | undefined;
  tx: CaseLawPublicReadTransaction;
};

const walkOrder = (walkOptions: DecisionBandWalkOptions, column: SQLWrapper) =>
  DECISION_DATE_DIRECTIONS[walkOptions.sort](column);

/**
 * The row's own type in the capped walk: left unfiltered there, and tested on
 * the walk's prefix instead. A sibling is still held to the requested type.
 */
const ANY_DECISION_TYPE = "any";

type DecisionTypeRangeOptions = DecisionBandWalkOptions & {
  /**
   * One folded type the request admits: the walk reads that type's range of
   * the decision type index instead of testing every row's kind. `any` walks
   * the band without testing the row's type at all.
   */
  typeKey?: SQL | typeof ANY_DECISION_TYPE | undefined;
};

/** One band of the browse walk: the rows it lists and the order it lists them in. */
const bandRange = ({
  query,
  sort,
  band,
  position,
  typeKey,
}: DecisionTypeRangeOptions) => {
  const columns = {
    decisionDate: publishedCaseLawDecisions.decisionDate,
    id: publishedCaseLawDecisions.id,
  };
  const conditions: SQL[] = [
    // The mirror narrows the walk to the listing indexes, which hold no row
    // of a withheld source; the source's own policy still decides, since the
    // mirror follows a policy change in governed batches.
    eq(
      publishedCaseLawDecisions.sourceRedistribution,
      DECISION_SOURCE_REDISTRIBUTION.allowed,
    ),
    redistributableCaseLawSource,
    ...(typeKey === undefined
      ? decisionFilterConditions(query, publishedCaseLawDecisions)
      : [
          ...decisionFilterConditions(
            { ...query, decisionType: undefined },
            publishedCaseLawDecisions,
          ),
          ...(typeKey === ANY_DECISION_TYPE
            ? []
            : [
                decisionTypeKeySql(
                  publishedCaseLawDecisions.decisionType,
                  typeKey,
                ),
              ]),
        ]),
    decisionDateBandSql(band, columns.decisionDate),
  ];
  if (position !== undefined) {
    conditions.push(
      decisionDateBandAfterSql({ order: sort, position, columns }),
    );
  }

  return { conditions, columns };
};

const decisionBandWalk = (options: DecisionTypeRangeOptions) => {
  const { query, sort, tx } = options;
  const { conditions, columns } = bandRange(options);
  // The representative check stays a correlated, per-row test on the index
  // walk. Flattened into an anti-join, or kept as a lateral join filtered on
  // null, the planner estimates that almost no row survives it, expects to
  // read the whole country to fill a page, and sorts the corpus instead of
  // walking the date index. As a subplan it is estimated as half the rows,
  // which is the walk's real shape: most decisions have no earlier version.
  // `OFFSET 0` is a deliberate optimization fence, not a no-op to clean up:
  // PostgreSQL never pulls an EXISTS with an offset up into a join, so it is
  // what keeps the check a subplan. `list-plan.db.test.ts` fails without it.
  // A sibling in the other band is still eligible: the walk lists it there.
  // A judgment is listed once, by the version the reader reads first (their
  // languages, then the language of the case), the oldest among equals.
  const readingLanguages = parseCaseLawReadingLanguages(query.readingLanguages);
  const siblingRank = languageVersionRankSql(sibling, readingLanguages);
  const rowRank = languageVersionRankSql(
    publishedCaseLawDecisions,
    readingLanguages,
  );
  // Select better siblings with the cheap group and filter predicates inside
  // an `OFFSET 0` fence, then apply `isWorkVersionSql` outside it. Without
  // the fence, the correlated version probes make the scan filter look costly
  // enough that the planner combines the group index with the type index
  // (`BitmapAnd`) on every candidate row.
  const betterSibling = tx
    .select({
      id: sibling.id,
      languageGroupKey: sibling.languageGroupKey,
      language: sibling.language,
    })
    .from(sibling)
    .innerJoin(siblingSource, eq(siblingSource.id, sibling.sourceId))
    .where(
      allOf([
        eq(
          sibling.languageGroupKey,
          publishedCaseLawDecisions.languageGroupKey,
        ),
        sql`(${siblingRank}, ${sibling.createdAt}, ${sibling.id}) < (${rowRank}, ${publishedCaseLawDecisions.createdAt}, ${publishedCaseLawDecisions.id})`,
        // Held to the walk's own rows: a version the walk cannot list while
        // the mirror catches up does not hide one it can.
        eq(
          sibling.sourceRedistribution,
          DECISION_SOURCE_REDISTRIBUTION.allowed,
        ),
        redistributableCaseLawSourceFor(siblingSource.descriptor),
        ...decisionFilterConditions(query, sibling),
      ]),
    )
    .limit(DECISION_WORK_MANIFESTATIONS_MAX)
    .offset(0)
    .as("better_sibling");
  const earlierSibling = tx
    .select({ id: betterSibling.id })
    .from(betterSibling)
    .where(isWorkVersionSql(betterSibling, publishedCaseLawDecisions))
    .limit(1);
  const hasEarlierSibling = sql`exists (${earlierSibling} offset 0)`;

  return {
    where: allOf([
      ...conditions,
      // Only a preferred version eligible for this request hides a row.
      // A null group key matches no sibling, so ungrouped rows remain.
      not(hasEarlierSibling),
    ]),
    orderBy: decisionDateBandOrderBySql(sort, columns),
  };
};

/**
 * The ids of a typed walk's next `take` rows: one ordered range per folded
 * type the request admits, each cut at `take`, merged in the walk's order.
 * A kind's keys are bounded by the vocabulary (`DECISION_TYPE_KIND_KEY_BUDGET`),
 * so the ranges read are too, however rare the kind is in the country. Null
 * without a type filter, and for the catch-all kind, which admits every value
 * no kind claims and so has no ranges to name: those walk the band itself.
 */
const decisionTypeRangeIds = ({
  take,
  ...walkOptions
}: DecisionBandWalkOptions & { take: number }) => {
  const requested = walkOptions.query.decisionType;
  const keys = requested
    ? decisionTypeKeysSql(requested, walkOptions.query.country)
    : null;
  if (keys === null) {
    return null;
  }
  // A kind with no key admits no row; one range that matches none says so.
  const ranges = (keys.length === 0 ? [sql`NULL::text`] : keys).map(
    (typeKey) => {
      const { where, orderBy } = decisionBandWalk({ ...walkOptions, typeKey });
      // The type index's columns in full, ahead of the band's order. Within
      // one range country and type are constant, so the rows come in the
      // band's order either way. Named, they let the index supply the order
      // for the public reader too: under the sources' row security the
      // planner cannot treat a non-leakproof `lower()` equality as a
      // constant of the order, and would sort the range's every row instead
      // (`list-decision-type-plan.db.test.ts`).
      const rangeOrder = [
        walkOrder(walkOptions, publishedCaseLawDecisions.country),
        walkOrder(
          walkOptions,
          decisionTypeFoldedSql(publishedCaseLawDecisions.decisionType),
        ),
        ...orderBy,
      ];
      return walkOptions.tx
        .select({
          id: publishedCaseLawDecisions.id,
          decisionDate: publishedCaseLawDecisions.decisionDate,
        })
        .from(publishedCaseLawDecisions)
        .innerJoin(
          caseLawSources,
          eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
        )
        .where(where)
        .orderBy(() => [...rangeOrder])
        .limit(take);
    },
  );
  const [first, second, ...rest] = ranges;
  if (first === undefined) {
    return panic("A typed walk has no range");
  }
  let mergedQuery = second === undefined ? first : unionAll(first, second);
  for (const range of rest) {
    mergedQuery = unionAll(first, range);
  }
  const merged = mergedQuery.as("typed_walk");
  return walkOptions.tx
    .select({ id: merged.id })
    .from(merged)
    .orderBy(() => [
      ...decisionDateBandOrderBySql(walkOptions.sort, {
        decisionDate: merged.decisionDate,
        id: merged.id,
      }),
    ])
    .limit(take);
};

/**
 * How far a typed walk's first statement reads the band, in multiples of the
 * rows the page needs (the page, and the rows an offset skips before it).
 * A type that holds at least a quarter of the band's next rows fills its page
 * from the band's own walk, which reads those rows in order anyway, as many as
 * an unfiltered page reads; a rarer type, or one the country
 * lacks, stops there and reads its ranges instead.
 */
export const DECISION_TYPE_CAPPED_WALK_PAGES = 4;

/**
 * The ids of a typed walk's next `take` rows, as far as the band's own walk
 * finds them within its first `take` × `DECISION_TYPE_CAPPED_WALK_PAGES` rows:
 * those rows with every filter but the row's own type, in the walk's order,
 * then the ones of the requested type. The typed rows are a subsequence of
 * that walk, so when it holds `take` of them they are exactly the typed
 * walk's first `take`; fewer, and the ranges answer instead. Null where the
 * typed walk has no ranges (`decisionTypeRangeIds`).
 */
const cappedDecisionTypeWalkIds = ({
  take,
  ...walkOptions
}: DecisionBandWalkOptions & { take: number }) => {
  const requested = walkOptions.query.decisionType;
  if (
    !requested ||
    decisionTypeKeysSql(requested, walkOptions.query.country) === null
  ) {
    return null;
  }
  const { where, orderBy } = decisionBandWalk({
    ...walkOptions,
    typeKey: ANY_DECISION_TYPE,
  });
  // The walk's sort key is an output column, so the outer order is the
  // walk's own and its limit stops the walk as soon as the page is full.
  const capped = walkOptions.tx
    .select({
      id: publishedCaseLawDecisions.id,
      dateKey: decisionDateSortKeySql(
        publishedCaseLawDecisions.decisionDate,
      ).as("date_key"),
      decisionType: publishedCaseLawDecisions.decisionType,
    })
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(where)
    .orderBy(() => [...orderBy])
    .limit(take * DECISION_TYPE_CAPPED_WALK_PAGES)
    .as("capped_walk");
  return walkOptions.tx
    .select({ id: capped.id })
    .from(capped)
    .where(
      decisionTypeFilterSql(
        capped.decisionType,
        requested,
        walkOptions.query.country,
      ),
    )
    .orderBy(
      walkOrder(walkOptions, capped.dateKey),
      walkOrder(walkOptions, capped.id),
    )
    .limit(take);
};

/**
 * Which statement reads a typed band: the capped walk first, the ranges when
 * it comes up short. Neither applies without ranges to name.
 */
export type DecisionTypeWalk = "capped" | "ranges";

type ListDecisionsPageQueryOptions = DecisionBandWalkOptions & {
  /** Rows to read: a page plus one, which says whether another follows. */
  take: number;
  /** Rows of this band ahead of a page addressed by number. */
  offset?: number | undefined;
  /** For a typed band, the statement that reads it. */
  typeWalk?: DecisionTypeWalk | undefined;
};

/** The ids a typed band's statement reads, or null for an untyped band. */
const decisionTypeWalkIds = (
  typeWalk: DecisionTypeWalk,
  options: DecisionBandWalkOptions & { take: number },
) =>
  typeWalk === "capped"
    ? cappedDecisionTypeWalkIds(options)
    : decisionTypeRangeIds(options);

/**
 * One band's page of the browse walk, exposed so its access path can be
 * checked on the real builder.
 */
const typedPageQuery = ({
  take,
  offset = 0,
  typeWalk = "ranges",
  ...walkOptions
}: ListDecisionsPageQueryOptions) => {
  const typed = decisionTypeWalkIds(typeWalk, {
    ...walkOptions,
    take: take + offset,
  });
  const { where, orderBy } =
    typed === null
      ? decisionBandWalk(walkOptions)
      : {
          // The ids as one array the statement computes first: the page is
          // then read by primary key, never joined against the table.
          where: sql`${publishedCaseLawDecisions.id} = ANY(ARRAY(${typed}))`,
          orderBy: decisionDateBandOrderBySql(walkOptions.sort, {
            decisionDate: publishedCaseLawDecisions.decisionDate,
            id: publishedCaseLawDecisions.id,
          }),
        };
  return walkOptions.tx
    .select(publicDecisionRowColumns())
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(where)
    .orderBy(() => [...orderBy])
    .limit(take)
    .offset(offset);
};

/**
 * How many of a band's rows a page addressed by number skips, counted up to
 * the offset; the rest of the offset falls in the next band. Bounded by the
 * offset, which the result depth bounds.
 */
const countDecisionBandRowsAhead = ({
  offset,
  typeWalk = "ranges",
  ...walkOptions
}: DecisionBandWalkOptions & {
  offset: number;
  typeWalk?: DecisionTypeWalk | undefined;
}) => {
  const typed = decisionTypeWalkIds(typeWalk, { ...walkOptions, take: offset });
  if (typed !== null) {
    const typedAhead = typed.as("ahead");
    return walkOptions.tx
      .select({ count: sql<number>`count(*)::int` })
      .from(typedAhead);
  }
  const { where, orderBy } = decisionBandWalk(walkOptions);
  const ahead = walkOptions.tx
    .select({ id: publishedCaseLawDecisions.id })
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(where)
    .orderBy(() => [...orderBy])
    .limit(offset)
    .as("ahead");
  return walkOptions.tx
    .select({ count: sql<number>`count(*)::int` })
    .from(ahead);
};

type ListDecisionsPageOptions = {
  query: ListDecisionsQuery;
  sort: DecisionListSort;
  limit: number;
  position: DecisionDatePosition | undefined;
  offset: number;
  tx: CaseLawPublicReadTransaction;
};

/** Whether a band's typed walk names ranges, and so starts with the capped walk. */
const walksDecisionTypeRanges = (query: ListDecisionsQuery): boolean =>
  query.decisionType !== undefined &&
  query.decisionType !== "" &&
  decisionTypeKeysSql(query.decisionType, query.country) !== null;

/**
 * One band's page. A typed band reads the capped walk first; a page it does
 * not fill (the type is rare in the walk's next rows, or the band ends) is
 * read again from the ranges, which are exact either way. Exposed so the two
 * statements' agreement can be checked where the page is read.
 */
export const readDecisionBandPage = async (
  options: ListDecisionsPageQueryOptions,
) => {
  if (!walksDecisionTypeRanges(options.query)) {
    return await typedPageQuery(options);
  }
  const capped = await typedPageQuery({
    ...options,
    typeWalk: "capped",
  });
  if (capped.length === options.take) {
    return capped;
  }
  return await typedPageQuery({ ...options, typeWalk: "ranges" });
};

/** How many of a band's rows an offset skips; for a typed band as its page. */
export const readDecisionBandRowsAhead = async (
  options: DecisionBandWalkOptions & { offset: number },
): Promise<number> => {
  const count = async (typeWalk: DecisionTypeWalk) => {
    const [ahead] = await countDecisionBandRowsAhead({ ...options, typeWalk });
    return ahead?.count ?? panic("A count query returned no row");
  };
  if (!walksDecisionTypeRanges(options.query)) {
    return await count("ranges");
  }
  const capped = await count("capped");
  return capped === options.offset ? capped : await count("ranges");
};

/**
 * A page of the browse walk: the dated band, then the undated band, each an
 * index range read in the order's direction. A page that reaches the end of
 * the dated band continues into the undated one, so a cursor issued in either
 * band resumes exactly where its page ended.
 */
const readTypedRows = async ({
  query,
  sort,
  limit,
  position,
  offset,
  tx,
}: ListDecisionsPageOptions) => {
  const rows: Awaited<ReturnType<typeof readDecisionBandPage>> = [];
  let skip = offset;
  for (const band of decisionDateBandsFrom(position)) {
    if (rows.length > limit) {
      break;
    }
    if (!admitsDecisionDateBand(query, band)) {
      continue;
    }
    const walkOptions = {
      query,
      sort,
      band,
      position: position?.band === band ? position : undefined,
      tx,
    };
    // db-await-in-loop: at most two bands, read in order; the second only when the first ends inside the page
    const bandRows = await readDecisionBandPage({
      ...walkOptions,
      take: limit + 1 - rows.length,
      offset: skip,
    });
    pushEach(rows, bandRows);
    if (skip === 0) {
      continue;
    }
    // A page that listed a row of this band spent its offset inside it; one
    // that listed none skipped the whole band and carries the rest over.
    if (bandRows.length > 0) {
      skip = 0;
      continue;
    }
    // db-await-in-loop: one count per band at most, only for a page addressed past the dated band
    skip -= await readDecisionBandRowsAhead({ ...walkOptions, offset: skip });
  }
  return rows;
};

const readTypedPage = async (options: ListDecisionsPageOptions) => {
  const rows = await readTypedRows(options);
  const page = createCursorPage({
    rows,
    limit: options.limit,
    cursorForItem: (row) =>
      encodeDecisionDateCursor(options.sort, decisionDatePositionOf(row)),
  });
  const alternatesByGroupKey = await readPublicDecisionLanguageAlternatesInTx(
    options.tx,
    page.items.map((row) => row.languageGroupKey),
  );
  return { page, alternatesByGroupKey };
};

type BatchOptions = DecisionBandWalkOptions & { take: number };
const decisionWalkRange = (options: BatchOptions) => {
  const { conditions, columns } = bandRange(options);
  return {
    where: allOf(conditions),
    orderBy: [
      walkOrder(options, publishedCaseLawDecisions.country),
      ...decisionDateBandOrderBySql(options.sort, columns),
    ],
  };
};
const decisionWalkKeys = {
  id: publishedCaseLawDecisions.id,
  decisionDate: publishedCaseLawDecisions.decisionDate,
  languageGroupKey: publishedCaseLawDecisions.languageGroupKey,
};

const listDecisionCards = (options: BatchOptions) => {
  const { where, orderBy } = decisionWalkRange(options);
  return options.tx
    .select(publicDecisionRowColumns())
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(where)
    .orderBy(() => [...orderBy])
    .limit(options.take)
    .offset(0);
};

const listDecisionKeys = (options: BatchOptions) => {
  const { where, orderBy } = decisionWalkRange(options);
  return options.tx
    .select(decisionWalkKeys)
    .from(publishedCaseLawDecisions)
    .innerJoin(
      caseLawSources,
      eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
    )
    .where(where)
    .orderBy(() => [...orderBy])
    .limit(options.take)
    .offset(0);
};

type WalkRow = Awaited<ReturnType<typeof listDecisionKeys>>[number];

type ReadBatch<Row> = (options: BatchOptions) => PromiseLike<Row[]>;

type BrowseGroup = { members: Set<string>; preferred?: string };
type BrowseGroups = Map<string, BrowseGroup>;

/** Membership uses the whole public group. Only the choice of representative
 * uses the walk filters, across both bands and independent of the cursor. */
const readBrowseGroups = async (
  { tx, query, offset }: ListDecisionsPageOptions,
  batch: readonly WalkRow[],
  groups: BrowseGroups,
) => {
  // Keep membership across batches, but fetch cards again only when a
  // preferred version first appears in a later batch than its siblings.
  const pending = new Set<string>();
  for (const { id, languageGroupKey: key } of batch) {
    if (
      key !== null &&
      (!groups.has(key) || (offset === 0 && groups.get(key)?.preferred === id))
    ) {
      pending.add(key);
    }
  }
  if (pending.size === 0) {
    return [];
  }
  const keys = [...pending];
  const withCards = offset === 0;
  const versions = groupWorkVersionsSql(
    sql`work_key.key`,
    [
      version.country,
      version.sourceId,
      version.sourceRedistribution,
      version.language,
      version.court,
      version.decisionDate,
      version.decisionType,
      version.metadata,
      version.createdAt,
      ...(withCards
        ? [version.caseNumber, version.caseNumberType, version.slug]
        : []),
    ].map((column) => column.name),
  );
  const eligible = allOf([
    eq(version.sourceRedistribution, DECISION_SOURCE_REDISTRIBUTION.allowed),
    ...decisionFilterConditions(query, version),
  ]);
  const rank = languageVersionRankSql(
    version,
    parseCaseLawReadingLanguages(query.readingLanguages),
  );
  const membership = {
    id: sql<string>`version.id`,
    languageGroupKey: sql<string>`work_key.key`,
    eligible: sql<boolean | null>`(${eligible})`,
  };
  const from = sql`unnest(${sql.param(keys)}::text[]) work_key(key) CROSS JOIN LATERAL (${versions}) version`;
  const where = sql`version.is_version`;
  const order = sql`work_key.key, ${rank}, version.created_at, version.id`;
  const limit = keys.length * DECISION_WORK_MANIFESTATIONS_MAX;
  const remember = ({
    id,
    languageGroupKey,
    eligible: matches,
  }: {
    id: string;
    languageGroupKey: string;
    eligible: boolean | null;
  }) => {
    const group =
      groups.get(languageGroupKey) ?? panic("Unexpected decision group");
    group.members.add(id);
    if (matches === true) {
      group.preferred ??= id;
    }
  };
  // A later card read can see a newer snapshot. Keep the membership and
  // preference that decided which siblings the walk already passed over.
  const fresh = new Set(keys.filter((key) => !groups.has(key)));
  for (const key of fresh) {
    groups.set(key, { members: new Set() });
  }
  if (!withCards) {
    for (const member of await tx
      .select(membership)
      .from(from)
      .where(where)
      .orderBy(order)
      .limit(limit)) {
      remember(member);
    }
    return [];
  }
  const rows = await tx
    .select({ ...pageVersionColumns(), eligible: membership.eligible })
    .from(from)
    .where(where)
    .orderBy(order)
    .limit(limit);
  return rows.map(({ eligible: matches, ...row }) => {
    if (fresh.has(row.languageGroupKey)) {
      remember({ ...row, eligible: matches });
    }
    return row;
  });
};

const groupOf = (groups: BrowseGroups, row: WalkRow) => {
  if (row.languageGroupKey === null) {
    return undefined;
  }
  const group =
    groups.get(row.languageGroupKey) ?? panic("Missing decision group");
  return group.members.has(row.id) ? group : undefined;
};

/** Bound a single batch, never the distance to the next eligible judgment.
 * Within the request advance past the last scanned row. The public cursor
 * instead resumes after the last returned judgment. */
const walkJudgments = async <Row extends WalkRow>(
  options: ListDecisionsPageOptions,
  read: ReadBatch<Row>,
) => {
  const { offset, limit, position, query, tx, sort } = options;
  const groups: BrowseGroups = new Map();
  const alternates: PublicDecisionLanguageAlternateRow[] = [];
  const output: Row[] = [];
  const need = offset + limit + 1;
  let scanned = 0;
  let accepted = 0;
  for (const band of decisionDateBandsFrom(position)) {
    if (!admitsDecisionDateBand(query, band)) {
      continue;
    }
    let after = position?.band === band ? position : undefined;
    let take = Math.max(1, need - accepted);
    while (accepted < need) {
      // db-await-in-loop: each batch continues at the last scanned row of the previous one.
      const rows = await read({ tx, query, band, sort, position: after, take });
      // db-await-in-loop: one bounded group read per batch determines how many rows remain.
      const versions = await readBrowseGroups(options, rows, groups);
      const shown: BrowseGroups = new Map();
      scanned += rows.length;
      for (const row of rows) {
        const group = groupOf(groups, row);
        if (group !== undefined && group.preferred !== row.id) {
          continue;
        }
        accepted += 1;
        if (accepted > offset) {
          output.push(row);
          if (
            accepted < need &&
            group !== undefined &&
            row.languageGroupKey !== null
          ) {
            shown.set(row.languageGroupKey, group);
          }
        }
        if (accepted === need) {
          break;
        }
      }
      for (const versionRow of versions) {
        const group = shown.get(versionRow.languageGroupKey);
        if (group?.members.has(versionRow.id) === true) {
          alternates.push(versionRow);
        }
      }
      const last = rows.at(-1);
      if (rows.length < take || last === undefined) {
        break;
      }
      take = Math.max(
        1,
        Math.min(
          4 * take,
          DECISION_WORK_MANIFESTATIONS_MAX * need,
          Math.ceil(((need - accepted) * scanned) / Math.max(1, accepted)),
        ),
      );
      after = decisionDatePositionOf(last);
    }
  }
  const page = createCursorPage({
    rows: output,
    limit,
    cursorForItem: (row) =>
      encodeDecisionDateCursor(sort, decisionDatePositionOf(row)),
  });
  return { page, groups, alternates };
};

/** Offset walks skip only keys. Read the cards of the selected judgments
 * and the route fields of their translations together after the skip. */
const readOffsetPage = async (options: ListDecisionsPageOptions) => {
  const { page, groups } = await walkJudgments(options, listDecisionKeys);
  const ids = page.items.map((row) => row.id);
  const all = page.items.flatMap((row) => [
    ...(groupOf(groups, row)?.members ?? [row.id]),
  ]);
  const cols = publicDecisionRowColumns();
  const shown = sql`${cols.id}=ANY(${sql.param(ids)}::uuid[])`;
  const cards =
    all.length === 0
      ? []
      : await options.tx
          .select({
            ...cols,
            sourceUrl: sql<
              string | null
            >`case when ${shown} then ${cols.sourceUrl} end`,
            ecli: sql<string | null>`case when ${shown} then ${cols.ecli} end`,
            decisionType: sql<
              string | null
            >`case when ${shown} then ${cols.decisionType} end`,
            headnote: sql<
              string | null
            >`case when ${shown} then ${cols.headnote} end`,
            keywords: sql<
              string[] | null
            >`case when ${shown} then ${cols.keywords} end`,
          })
          .from(publishedCaseLawDecisions)
          .innerJoin(
            caseLawSources,
            eq(caseLawSources.id, publishedCaseLawDecisions.sourceId),
          )
          .where(
            allOf([
              redistributableCaseLawSource,
              sql`${cols.id}=ANY(${sql.param(all)}::uuid[])`,
            ]),
          );
  const byId = new Map(cards.map((row) => [row.id, row]));
  return {
    page: {
      ...page,
      items: ids.map(
        (id) => byId.get(id) ?? panic("Missing selected decision"),
      ),
    },
    alternates: cards.filter((row) => groupOf(groups, row) !== undefined),
  };
};

export const readBrowsePage = async (options: ListDecisionsPageOptions) => {
  const { page, alternates } =
    options.offset === 0
      ? await walkJudgments(options, listDecisionCards)
      : await readOffsetPage(options);
  return {
    page,
    alternatesByGroupKey: publicDecisionPageAlternates(
      alternates.toSorted((a, b) => compareCodeUnit(a.language, b.language)),
    ),
  };
};

// Type ranges retain the correlated version check because it lets each ordered index walk stop at its limit.
const listPath = (query: ListDecisionsQuery) =>
  query.decisionType
    ? { statement: typedPageQuery, read: readTypedPage }
    : { statement: listDecisionCards, read: readBrowsePage };

/** The first statement of a band for the registered access-path checks. */
export const listDecisionsPageQuery = (
  options: ListDecisionsPageQueryOptions,
) => listPath(options.query).statement(options);

export const listDecisionsHandler = async (
  query: ListDecisionsQuery,
  caseLawDb: CaseLawPublicReadDb,
  /**
   * The court registry the chip beside each court name is drawn from. The
   * default is the public corpus's cached registry, read beside the page's
   * transaction rather than inside it; a harness supplies its own.
   */
  readCourtWeights: () => Promise<CourtWeightMap> = loadPublicCourtWeights,
) => {
  const countryRead = readPublicLawCountry(query.country, {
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
  const country = publicCaseLawCountry(countryRead.country);
  if (country === null) {
    return status(404, { message: "Not Found" });
  }
  const scopedQuery = { ...query, country };
  const limit = normalizeTenantPageLimit(
    query.limit ?? LIMITS.caseLawSearchPageSizeDefault,
  );
  const pageRefusal = decisionPageRequestRefusal({
    cursor: query.cursor,
    limit,
    offset: query.offset,
  });
  if (pageRefusal !== null) {
    return status(400, { message: pageRefusal });
  }
  const sort = query.sort ?? DEFAULT_DECISION_LIST_SORT;
  // A cursor is bound to the order that issued it: a position in one walk is
  // not a position in the other.
  const position = query.cursor
    ? decodeDecisionDateCursor(query.cursor, sort)
    : undefined;
  if (position === null) {
    return status(400, { message: "Invalid cursor" });
  }

  const filterScope = await readCaseLawFilterScope({
    country,
    filters: {
      court: query.court,
      lang: query.language,
      type: query.decisionType,
      sourceId: query.sourceId,
    },
    caseLawDb,
  });
  // Counts not known fresh keep every court and source: only a language can
  // be refused there.
  switch (filterScope.basis) {
    case CASE_LAW_FILTER_SCOPE_BASIS.fresh:
    case CASE_LAW_FILTER_SCOPE_BASIS.stale:
    case CASE_LAW_FILTER_SCOPE_BASIS.building:
      if (filterScope.removed.length > 0) {
        return status(400, {
          message: `Filters do not belong to ${country}: ${filterScope.removed.map((filter) => filter.field).join(", ")}`,
        });
      }
      break;
    default:
      filterScope satisfies never;
      return panic("Unknown case-law filter scope basis");
  }

  // One transaction, so both bands of a page and its language alternates read
  // the same snapshot; read the court registry (cached for a minute) in parallel.
  const [{ page, alternatesByGroupKey }, courtWeights] = await Promise.all([
    caseLawDb(
      async (tx) =>
        await listPath(scopedQuery).read({
          query: scopedQuery,
          sort,
          limit,
          position,
          offset: query.offset ?? 0,
          tx,
        }),
    ),
    // Bounded and degraded to no badge: a court chip is not worth failing a
    // page of decisions over.
    readCourtRegistry(readCourtWeights),
  ]);

  return {
    ...page,
    items: page.items.map((decision) => {
      const presentation = courtPresentation(courtWeights, {
        country: decision.country,
        court: decision.court,
        courtId: decision.courtId,
        ecli: decision.ecli,
      });
      return {
        id: decision.id,
        caseNumber: decision.caseNumber,
        caseNumberType: decision.caseNumberType,
        slug: decision.slug,
        ecli: decision.ecli,
        court: decision.court,
        courtAbbreviation: presentation.courtAbbreviation,
        courtTier: presentation.courtTier,
        country: decision.country,
        language: decision.language,
        languageAlternates: alternatesByGroupKey.alternatesFor({
          id: decision.id,
          languageGroupKey: decision.languageGroupKey,
        }),
        decisionDate: decision.decisionDate,
        decisionType: decision.decisionType,
        decisionTypeKind: classifiedDecisionTypeKind(
          decision.decisionType,
          decision.country,
        ),
        sourceUrl: decision.sourceUrl,
        headnote: readDecisionHeadnote({
          headnote: decision.headnote,
          keywords: decision.keywords,
        }),
        citationCount: servedCitationCount({
          country: decision.country,
          count: decision.citationCount,
        }),
        createdAt: decision.createdAt,
      };
    }),
  };
};
