import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as v from "valibot";

import {
  isPublicLegislationPageCountry,
  PUBLIC_LEGISLATION_PAGE_COUNTRIES,
} from "@stll/api-contract/legislation-publication";
import { classifyFailure } from "@stll/errors";

import { legislationDocuments, statuteSitemapShards } from "@/api/db/schema";
import {
  projectStatuteSitemapShard,
  projectStatuteSitemapStatute,
  statuteSitemapStatutesSuccessResponseSchema,
} from "@/api/handlers/legislation/catalog-response";
import { isHttpStatusResponse, status } from "@/api/http/status";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { publicLawCountryUnavailable } from "@/api/lib/legal-search/public-law-country";
import {
  SITEMAP_ALL_BUCKET,
  statuteBucketSql,
  statuteSitemapBodyServableSql,
  statuteWorksQuery,
} from "@/api/lib/legal-search/statute-sitemap-shard-sql";
import type {
  LegislationReadDb,
  LegislationReadTransaction,
} from "@/api/lib/legislation-public-read-db";
import { LIMITS } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observedStatus } from "@/api/lib/observability/server-error-answer";
import type { AdmitLiveRead } from "@/api/lib/rate-limit/public-corpus-live-read";

const SITEMAP_COUNTRY_PATTERN = "^[a-z]{2,3}$";
const SITEMAP_BUCKET_PATTERN = "^(?:all|[0-9]{2})$";

const SITEMAP_CAPACITY_EXCEEDED = failureSink({
  event: "legislation.sitemap_capacity_exceeded",
  expected: [],
});

/**
 * A sitemap that would outgrow the protocol's bounds is refused rather than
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

export const sitemapShardStatutesQuerySchema = v.object({
  country: v.pipe(
    v.string(),
    v.maxLength(8),
    v.regex(new RegExp(SITEMAP_COUNTRY_PATTERN, "u")),
  ),
  bucket: v.optional(
    v.pipe(
      v.string(),
      v.maxLength(16),
      v.regex(new RegExp(SITEMAP_BUCKET_PATTERN, "u")),
    ),
  ),
});

type SitemapShardStatutesQuery = v.InferOutput<
  typeof sitemapShardStatutesQuerySchema
>;

const getCountryPathSegment = (country: string): string =>
  country.toLowerCase();

export const statuteSitemapIndexQuery = (tx: LegislationReadTransaction) =>
  tx
    .select({
      country: statuteSitemapShards.country,
      bucket: statuteSitemapShards.bucket,
      lastmod: statuteSitemapShards.lastmod,
      total: statuteSitemapShards.total,
    })
    .from(statuteSitemapShards)
    .where(
      inArray(statuteSitemapShards.country, [
        ...PUBLIC_LEGISLATION_PAGE_COUNTRIES,
      ]),
    )
    .orderBy(
      asc(statuteSitemapShards.country),
      asc(statuteSitemapShards.bucket),
    )
    .limit(LIMITS.statuteSitemapIndexEntryLimit + 1);

export const listStatuteSitemapShardsHandler = async (
  legislationDb: LegislationReadDb,
) => {
  const shards = await legislationDb(
    async (tx) => await statuteSitemapIndexQuery(tx),
  );

  if (shards.length > LIMITS.statuteSitemapIndexEntryLimit) {
    return capacityExceeded(
      "Statute sitemap shard count exceeds sitemap index capacity.",
    );
  }

  if (
    shards.some((shard) => shard.total > LIMITS.statuteSitemapShardUrlLimit)
  ) {
    return capacityExceeded("Statute sitemap bucket exceeds shard capacity.");
  }

  return {
    items: shards.map((shard) =>
      projectStatuteSitemapShard({
        bucket: shard.bucket,
        country: getCountryPathSegment(shard.country),
        lastmod: shard.lastmod,
      }),
    ),
    limit: LIMITS.statuteSitemapIndexEntryLimit,
    nextCursor: null,
  };
};

/**
 * One shard's statutes: the canonical address of every published Work in a
 * jurisdiction, or in one hashed bucket of it.
 *
 * A Work is emitted once, at its readable URL, and that URL always names the
 * latest consolidation: the dated `/v/` addresses are alternate spellings of
 * the same text and would be duplicate content in an index. Two Works whose
 * latest consolidations mint the same segment share a page as well, so the
 * outer grouping collapses them into the one URL the resolver answers with.
 */
type StatuteSitemapShardQueryOptions = {
  query: SitemapShardStatutesQuery;
  tx: LegislationReadTransaction;
};

/** The public shard read, shared with its access-path contract. */
export const statuteSitemapShardQuery = ({
  query,
  tx,
}: StatuteSitemapShardQueryOptions) => {
  const bucket = query.bucket ?? SITEMAP_ALL_BUCKET;
  const conditions: SQL[] = [
    eq(legislationDocuments.country, query.country.toUpperCase()),
  ];
  if (bucket !== SITEMAP_ALL_BUCKET) {
    // Seekable: `legislation_documents_sitemap_bucket_idx` leads with the
    // country and this expression, so the shard reads only its own bucket.
    conditions.push(sql`${statuteBucketSql} = ${bucket}`);
  }

  const works = statuteWorksQuery(conditions).as("works");

  return tx
    .select({
      country: works.country,
      slug: works.slug,
      lastmod: sql<string>`max(${works.lastmod})`,
    })
    .from(works)
    .groupBy(works.country, works.slug)
    .orderBy(asc(works.country), asc(works.slug))
    .limit(LIMITS.statuteSitemapShardUrlLimit + 1);
};

/**
 * The listed shard a request names, with its stored body while that may answer
 * for it (`statuteSitemapBodyServableSql`): one primary-key read. Exported for
 * the plan contract.
 */
export const listedStatuteShardQuery = (
  tx: LegislationReadTransaction,
  { bucket, country }: { bucket: string; country: string },
) =>
  tx
    .select({
      body: sql<
        string | null
      >`CASE WHEN ${statuteSitemapBodyServableSql(statuteSitemapShards)} THEN ${statuteSitemapShards.body} END`,
    })
    .from(statuteSitemapShards)
    .where(
      and(
        eq(statuteSitemapShards.country, country),
        eq(statuteSitemapShards.bucket, bucket),
      ),
    )
    .limit(1);

const shardItemsSchema =
  statuteSitemapStatutesSuccessResponseSchema.entries.items;

/** The stored items, or `null` when the text is not a list of them. */
const decodeStoredItems = (body: string) => {
  const parsed = v.safeParse(
    v.pipe(v.string(), v.parseJson(), shardItemsSchema),
    body,
  );
  return parsed.success ? parsed.output : null;
};

const shardPage = (items: v.InferOutput<typeof shardItemsSchema>) => ({
  items,
  limit: LIMITS.statuteSitemapShardUrlLimit,
  nextCursor: null,
});

/**
 * Which read answered a listed shard: its stored body, a live read, or the
 * budgets' refusal of the live read it needed.
 */
type ShardAnswer = "live" | "refused" | "stored";

const logShardAnswer = (shard: string, answer: ShardAnswer) => {
  logger.info("legislation.sitemap_shard_answered", {
    "statuteSitemap.shard": shard,
    "statuteSitemap.answer": answer,
  });
};

type StatuteSitemapShardReadOptions = {
  /** Admits the read of the shard's statutes; a stored body needs none. */
  admitLiveRead: AdmitLiveRead;
};

export const listStatuteSitemapStatutesHandler = async (
  query: SitemapShardStatutesQuery,
  legislationDb: LegislationReadDb,
  { admitLiveRead }: StatuteSitemapShardReadOptions,
) => {
  const unavailable = publicLawCountryUnavailable(query.country, {
    domain: "legislation",
    surface: "pages",
  });
  if (unavailable !== null) {
    return unavailable;
  }
  const country = query.country.toUpperCase();
  if (!isPublicLegislationPageCountry(country)) {
    return status(404, { message: "Not Found" });
  }

  const key = { bucket: query.bucket ?? SITEMAP_ALL_BUCKET, country };
  const shard = `${key.country}/${key.bucket}`;
  const listed = (
    await legislationDb(async (tx) => await listedStatuteShardQuery(tx, key))
  ).at(0);
  if (listed === undefined) {
    return status(404, { message: "Not Found" });
  }
  if (listed.body !== null) {
    const items = decodeStoredItems(listed.body);
    if (items !== null) {
      logShardAnswer(shard, "stored");
      return shardPage(items);
    }
    logger.error("legislation.sitemap_shard_body_unreadable", {
      "statuteSitemap.shard": shard,
    });
  }

  const rows = await admitLiveRead(
    async () =>
      await legislationDb(
        async (tx) => await statuteSitemapShardQuery({ query, tx }),
      ),
  );
  if (isHttpStatusResponse(rows)) {
    logShardAnswer(shard, "refused");
    return rows;
  }
  logShardAnswer(shard, "live");

  if (rows.length > LIMITS.statuteSitemapShardUrlLimit) {
    return capacityExceeded(
      "Statute sitemap shard exceeds sitemap URL capacity.",
    );
  }

  return shardPage(rows.map(projectStatuteSitemapStatute));
};
