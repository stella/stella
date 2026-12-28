import { panic } from "better-result";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import * as v from "valibot";

import {
  PUBLIC_CASE_LAW_PAGE_COUNTRIES,
  publicCaseLawPageCountry,
} from "@stll/api-contract/case-law-launch-readiness";
import { classifyFailure } from "@stll/errors";

import {
  caseLawSitemapShardFiles,
  caseLawSitemapShards,
} from "@/api/db/schema";
import { isHttpStatusResponse, status } from "@/api/http/status";
import { caseLawPublicReadUnderSchemaLane } from "@/api/lib/case-law-public-read-db";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  decodeSitemapShardBody,
  SITEMAP_SHARD_BUILDS,
  sitemapShardFileServableSql,
} from "@/api/lib/case-law/sitemap-shard-file";
import type { SitemapShardBuilds } from "@/api/lib/case-law/sitemap-shard-file";
import {
  getShardConditions,
  renderSitemapShardBody,
  runEverySitemapShardStatement,
} from "@/api/lib/case-law/sitemap-shard-render";
import type { SitemapShardState } from "@/api/lib/case-law/sitemap-shard-render";
import {
  SITEMAP_ALL_BUCKET,
  SITEMAP_BUCKET_PATTERN,
} from "@/api/lib/case-law/sitemap-shard-sql";
import type { SitemapRange } from "@/api/lib/case-law/sitemap-shard-sql";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { publicLawCountryUnavailable } from "@/api/lib/legal-search/public-law-country";
import { LIMITS } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observedStatus } from "@/api/lib/observability/server-error-answer";
import type { AdmitLiveRead } from "@/api/lib/rate-limit/public-corpus-live-read";

const SITEMAP_COUNTRY_PATTERN = "^[a-z]{2,3}$";
const SITEMAP_YEAR_PATTERN = "^(?:\\d{4}|undated)$";
const SITEMAP_MONTH_PATTERN = "^(?:0[1-9]|1[0-2]|00)$";

const SITEMAP_CAPACITY_EXCEEDED = failureSink({
  event: "case_law.sitemap_capacity_exceeded",
  expected: [],
});

/**
 * A sitemap that would outgrow what one read may serve is refused rather than
 * served truncated: the answer could not be built within its own contract.
 */
const capacityExceeded = (message: string) =>
  observedStatus(
    {
      sink: SITEMAP_CAPACITY_EXCEEDED,
      cause: classifyFailure(
        new HandlerError({ status: 500, message }),
        "response_invalid",
      ),
    },
    500,
    { message },
  );

export const sitemapShardDecisionsQuerySchema = v.object({
  country: v.pipe(
    v.string(),
    v.maxLength(8),
    v.regex(new RegExp(SITEMAP_COUNTRY_PATTERN, "u")),
  ),
  year: v.pipe(
    v.string(),
    v.maxLength(7),
    v.regex(new RegExp(SITEMAP_YEAR_PATTERN, "u")),
  ),
  month: v.pipe(
    v.string(),
    v.length(2),
    v.regex(new RegExp(SITEMAP_MONTH_PATTERN, "u")),
  ),
  bucket: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(16),
      v.regex(new RegExp(SITEMAP_BUCKET_PATTERN, "u")),
    ),
  ),
});

type SitemapShardDecisionsQuery = v.InferOutput<
  typeof sitemapShardDecisionsQuerySchema
>;

const getCountryPathSegment = (country: string): string =>
  country.toLowerCase();

const getLastmod = (value: Date | null): string | null =>
  value ? value.toISOString().slice(0, 10) : null;

const rangeKey = (
  date: string | null,
  id: string | null,
): SitemapRange["start"] =>
  date === null || id === null ? null : { date, id };

type SitemapShardKey = Pick<
  SitemapShardState,
  "bucket" | "country" | "month" | "year"
>;

/**
 * The listed shard a request names, with its range and size, and the stored
 * body of its file when that was rendered for the row as it is now, by one of
 * `builds` that answers as this one does, and no change to its month waits for
 * a recount (`sitemapShardFileServableSql`): one primary-key probe of each
 * snapshot and one of the change log's month key. Exported for the plan
 * contract.
 */
export const listedShardFileQuery = (
  tx: CaseLawPublicReadTransaction,
  { bucket, country, month, year }: SitemapShardKey,
  builds: SitemapShardBuilds,
) =>
  tx
    .select({
      total: caseLawSitemapShards.total,
      rangeStartDate: caseLawSitemapShards.rangeStartDate,
      rangeStartId: caseLawSitemapShards.rangeStartId,
      rangeEndDate: caseLawSitemapShards.rangeEndDate,
      rangeEndId: caseLawSitemapShards.rangeEndId,
      body: caseLawSitemapShardFiles.body,
    })
    .from(caseLawSitemapShards)
    .leftJoin(
      caseLawSitemapShardFiles,
      sitemapShardFileServableSql(
        caseLawSitemapShardFiles,
        caseLawSitemapShards,
        builds,
      ),
    )
    .where(
      and(
        eq(caseLawSitemapShards.country, country),
        eq(caseLawSitemapShards.year, year),
        eq(caseLawSitemapShards.month, month),
        eq(caseLawSitemapShards.bucket, bucket),
      ),
    )
    .limit(1);

/**
 * The public sitemap index, read from the snapshot the scheduled refresh
 * writes (`lib/case-law/sitemap-shard-refresh.ts`). Counting the corpus here
 * would make every index request scan every published decision; the snapshot
 * holds one row per listed shard, and lists nothing until the first refresh.
 */
export const listSitemapShardsHandler = async (
  caseLawDb: CaseLawPublicReadDb,
) => {
  const shards = await caseLawDb(
    async (tx) =>
      await tx
        .select({
          country: caseLawSitemapShards.country,
          year: caseLawSitemapShards.year,
          month: caseLawSitemapShards.month,
          bucket: caseLawSitemapShards.bucket,
          lastModifiedAt: caseLawSitemapShards.lastModifiedAt,
        })
        .from(caseLawSitemapShards)
        .where(
          inArray(caseLawSitemapShards.country, [
            ...PUBLIC_CASE_LAW_PAGE_COUNTRIES,
          ]),
        )
        .orderBy(
          asc(caseLawSitemapShards.country),
          desc(caseLawSitemapShards.year),
          desc(caseLawSitemapShards.month),
          asc(caseLawSitemapShards.bucket),
        )
        // One past what the index can hold, so an overflow is refused rather
        // than served truncated.
        .limit(LIMITS.caseLawSitemapIndexEntryLimit),
  );

  if (shards.length > LIMITS.caseLawSitemapIndexEntryLimit - 1) {
    return capacityExceeded(
      "Case-law sitemap shard count exceeds sitemap index capacity.",
    );
  }

  return {
    items: shards.map((shard) => ({
      bucket: shard.bucket,
      country: getCountryPathSegment(shard.country),
      lastmod: getLastmod(shard.lastModifiedAt),
      month: shard.month,
      year: shard.year,
    })),
    limit: LIMITS.caseLawSitemapIndexEntryLimit,
    nextCursor: null,
  };
};

type SitemapShardReadOptions = {
  /** Admits the read of the shard's decisions; a stored file needs none. */
  admitLiveRead: AdmitLiveRead;
} & Parameters<typeof caseLawPublicReadUnderSchemaLane>[2];

export const listSitemapShardDecisionsHandler = async (
  query: SitemapShardDecisionsQuery,
  caseLawDb: CaseLawPublicReadDb,
  { admitLiveRead, ...lane }: SitemapShardReadOptions,
) => {
  const unavailable = publicLawCountryUnavailable(query.country, {
    domain: "caseLaw",
    surface: "pages",
  });
  if (unavailable !== null) {
    return unavailable;
  }
  const country = publicCaseLawPageCountry(query.country);
  if (country === null) {
    return status(404, { message: "Not Found" });
  }
  const scopedQuery = { ...query, country };
  if ("error" in getShardConditions(scopedQuery)) {
    return status(400, { message: "Invalid sitemap shard" });
  }
  const key = {
    bucket: scopedQuery.bucket ?? SITEMAP_ALL_BUCKET,
    country: country.toUpperCase(),
    month: scopedQuery.month,
    year: scopedQuery.year,
  };

  // The file rendered for the listed shard answers in one short read, so it
  // holds no schema lane, as no other short public read does.
  const listed = (
    await caseLawDb(
      async (tx) => await listedShardFileQuery(tx, key, SITEMAP_SHARD_BUILDS),
    )
  ).at(0);
  if (listed === undefined) {
    return status(404, { message: "Not Found" });
  }
  if (listed.body !== null) {
    const stored = decodeSitemapShardBody(listed.body);
    if (stored !== null) {
      return stored;
    }
    logger.error("case_law.sitemap_shard_file_unreadable", {
      "caseLawSitemap.shard": `${key.country}/${key.year}/${key.month}/${key.bucket}`,
    });
  }

  // Without one the shard's decisions are read now, once the sitemap budgets
  // admit it: they are sized for this read, and a request waiting for its slot
  // holds no connection. The read can still take seconds on a cold cache,
  // while crawlers keep one in flight almost always:
  // it holds the corpus schema lane so a schema upgrade drains it rather than
  // queueing its DDL behind it. While an upgrade holds the lane this rejects,
  // and the route (`tryCaseLawPublicRead`) answers a retryable 503 and
  // Retry-After.
  const rendered = await admitLiveRead(
    async () =>
      await caseLawPublicReadUnderSchemaLane(
        caseLawDb,
        async (tx) =>
          await renderSitemapShardBody(
            tx,
            {
              ...key,
              total: listed.total,
              range: {
                start: rangeKey(listed.rangeStartDate, listed.rangeStartId),
                end: rangeKey(listed.rangeEndDate, listed.rangeEndId),
              },
            },
            runEverySitemapShardStatement,
          ),
        lane,
      ),
  );
  if (isHttpStatusResponse(rendered)) {
    return rendered;
  }
  switch (rendered.type) {
    case "invalidShard":
      return status(400, { message: "Invalid sitemap shard" });
    case "capacityExceeded":
      return capacityExceeded(
        "Case-law sitemap shard exceeds sitemap URL capacity.",
      );
    case "body":
      return rendered.body;
    default:
      rendered satisfies never;
      return panic("Unknown sitemap shard render");
  }
};
