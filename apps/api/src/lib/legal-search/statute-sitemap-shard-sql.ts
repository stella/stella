import { eq, isNotNull, sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { PgDialect, QueryBuilder } from "drizzle-orm/pg-core";

import { STATUTE_SITEMAP_BODY_MAX_AGE_MS } from "@stll/api-contract/public-sitemap-budget";

import { allOf } from "@/api/db/predicates";
import {
  legislationDocuments,
  legislationSources,
  statuteSitemapBucket,
} from "@/api/db/schema";
import { groupableSql } from "@/api/lib/groupable-sql";
import { publishedLegislationDocumentFor } from "@/api/lib/legal-search/legislation-redistribution";
import {
  legislationVersionRef,
  notWithdrawn,
} from "@/api/lib/legal-search/legislation-validity-window";
import { LIMITS } from "@/api/lib/limits";

export const SITEMAP_ALL_BUCKET = "all";

// Drizzle must render the same expression in SELECT and GROUP BY without
// assigning distinct parameter numbers to its constants.
export const statuteBucketSql = groupableSql(
  statuteSitemapBucket(legislationDocuments.eli),
);

// A Work's newest consolidation owns its canonical slug. The Work key is
// stable across title repairs, when older versions can retain an old slug.
const canonicalSlugSql = sql<string>`(array_agg(${legislationDocuments.slug} ORDER BY coalesce(${legislationDocuments.versionValidFrom}, DATE '0001-01-01') DESC, ${legislationDocuments.id} DESC))[1]`;
const statuteLastmodSql = sql<string>`to_char(max(${legislationDocuments.updatedAt}) AT TIME ZONE 'UTC', 'YYYY-MM-DD')`;

// Leave room for Works added between hourly refreshes. A live shard read
// still refuses to serve more than the URL limit.
export const STATUTE_SITEMAP_SHARD_SPLIT_THRESHOLD = Math.floor(
  LIMITS.statuteSitemapShardUrlLimit / 2,
);

/**
 * One published Work per row, shared by the refresh and bounded shard read.
 * Grouping by source, ELI and language keeps consolidations together; the
 * bucket is a function of that grouped ELI, so it cannot split a Work. Only
 * listed versions count, so a Work whose every version was withdrawn drops out.
 */
export const statuteWorksQuery = (conditions: readonly SQL[]) =>
  new QueryBuilder()
    .select({
      country: legislationDocuments.country,
      bucket: statuteBucketSql.as("bucket"),
      slug: canonicalSlugSql.as("slug"),
      lastmod: statuteLastmodSql.as("lastmod"),
    })
    .from(legislationDocuments)
    .innerJoin(
      legislationSources,
      eq(legislationSources.id, legislationDocuments.sourceId),
    )
    .where(
      allOf([
        ...conditions,
        isNotNull(legislationDocuments.slug),
        // A withdrawn version is a tombstone: it neither lists its Work nor
        // owns the Work's canonical slug.
        notWithdrawn(legislationVersionRef(legislationDocuments)),
        publishedLegislationDocumentFor("pages"),
      ]),
    )
    .groupBy(
      legislationDocuments.country,
      legislationDocuments.sourceId,
      legislationDocuments.eli,
      legislationDocuments.language,
    );

/**
 * The whole listed snapshot, one row per shard with its answer: the items the
 * live read of that shard returns, in its order, as one JSON array. A
 * jurisdiction within the split threshold is one shard, a larger one a shard
 * per bucket. A shard past the URL limit has no body, so its read stays the
 * live one, which refuses it.
 *
 * Built without a database, so its text can name the body's format below.
 */
export const statuteSitemapSnapshotSql: SQL = sql`
  WITH works AS ${statuteWorksQuery([])},
  countries AS (
    SELECT country, count(DISTINCT slug) AS total
    FROM works
    GROUP BY country
  ),
  urls AS (
    SELECT
      works.country,
      CASE
        WHEN countries.total <= ${sql.raw(String(STATUTE_SITEMAP_SHARD_SPLIT_THRESHOLD))}
        THEN ${sql.raw(`'${SITEMAP_ALL_BUCKET}'`)}
        ELSE works.bucket
      END AS bucket,
      works.slug,
      max(works.lastmod) AS lastmod
    FROM works
    INNER JOIN countries ON countries.country = works.country
    GROUP BY 1, 2, 3
  )
  SELECT
    country,
    bucket,
    count(*)::int AS total,
    max(lastmod) AS lastmod,
    CASE
      WHEN count(*) <= ${sql.raw(String(LIMITS.statuteSitemapShardUrlLimit))}
      THEN json_agg(
        json_build_object('country', country, 'slug', slug, 'lastmod', lastmod)
        ORDER BY slug
      )::text
    END AS body
  FROM urls
  GROUP BY country, bucket
`;

/**
 * The stored body's format: a hash of the statement that builds it, with its
 * parameters. A build that lists other countries, sources or versions, or
 * another shape, names another format, so no body an earlier build stored is
 * served under the new rules. Fits `statute_sitemap_shards.body_format`.
 */
export const statuteSitemapBodyFormat = (snapshot: SQL): string => {
  const { params, sql: text } = new PgDialect().sqlToQuery(snapshot);
  return `json-${Bun.hash(JSON.stringify([text, params]))
    .toString(16)
    .padStart(16, "0")}`;
};

export const STATUTE_SITEMAP_BODY_FORMAT = statuteSitemapBodyFormat(
  statuteSitemapSnapshotSql,
);

/**
 * Whether a shard's stored body may answer for it: built by this build's
 * statement, and no older than a refresh that runs, one missed run included.
 * Both times are the database's, so no server's clock decides.
 */
export const statuteSitemapBodyServableSql = (shard: {
  bodyFormat: SQLWrapper;
  renderedAt: SQLWrapper;
}): SQL =>
  sql`(${shard.bodyFormat} = ${STATUTE_SITEMAP_BODY_FORMAT}
    AND ${shard.renderedAt} > now() - ${STATUTE_SITEMAP_BODY_MAX_AGE_MS} * interval '1 millisecond')`;
