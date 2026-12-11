import { Result } from "better-result";
import { sql } from "drizzle-orm";
import type { SQL, SQLWrapper } from "drizzle-orm";
import * as v from "valibot";

import { API_STORABLE_INSTANT_CHECK } from "@stll/api-contract/api-date";

import { caseLawSitemapChanges } from "@/api/db/schema";
import { SITEMAP_WHOLE_COUNTRY } from "@/api/lib/case-law/sitemap-shard-sql";
import { resourceIdSchema } from "@/api/lib/custom-schema";
import { decodeGzipJson, encodeCompactGzipJson } from "@/api/lib/gzip-json";
import { toRouteJsonSchema } from "@/api/lib/json-schema/valibot-to-json-schema";
import { LIMITS } from "@/api/lib/limits";

/**
 * What a public case-law sitemap shard read answers, whether it read the
 * decisions now or a renderer read them earlier and stored the answer
 * (`case_law_sitemap_shard_files`). `renderSitemapShardBody` is the one
 * function that builds it; the stored form is that value encoded here and
 * decoded through this schema, so a served file has the type and the shape a
 * live read returns.
 */
// Bounded by the columns each value is read from (`case_law_decisions`), and
// the lists by what one file and one language group may list.
const boundedText = (length: number) => v.pipe(v.string(), v.maxLength(length));
const sitemapDecision = {
  id: resourceIdSchema("caseLawDecision"),
  caseNumber: boundedText(256),
  slug: v.nullable(boundedText(256)),
  country: boundedText(3),
  court: boundedText(512),
  language: boundedText(8),
  updatedAt: v.pipe(
    v.string(),
    v.maxLength(32),
    v.isoTimestamp(),
    API_STORABLE_INSTANT_CHECK,
  ),
};

const sitemapShardBodySchema = v.strictObject({
  items: v.pipe(
    v.array(
      v.strictObject({
        ...sitemapDecision,
        languageAlternates: v.pipe(
          v.array(v.strictObject(sitemapDecision)),
          v.maxLength(LIMITS.caseLawLanguageAlternatesPerGroupMax),
        ),
      }),
    ),
    v.maxLength(LIMITS.caseLawSitemapShardUrlLimit),
  ),
  limit: v.literal(LIMITS.caseLawSitemapShardUrlLimit),
  nextCursor: v.null(),
});

export type SitemapShardBody = v.InferOutput<typeof sitemapShardBodySchema>;

/**
 * The modules whose code decides a body's content, relative to `apps/api`:
 * the shard read with `renderSitemapShardBody`, the SQL it builds on, the
 * read helpers that decide which rows it keeps (`read-bounded.ts`), and
 * the predicates that decide which decisions are published and from a
 * source that allows redistribution (`case_law_published_decisions` is
 * defined by the first). Whole files, so nothing a body depends on in them
 * escapes the guard. The list limits a body takes from elsewhere are in the
 * stored format instead (`SITEMAP_SHARD_FILE_FORMAT`).
 */
export const SITEMAP_SHARD_RENDER_SOURCES = [
  "src/lib/case-law/sitemap-shard-render.ts",
  "src/lib/case-law/decision-date-order.ts",
  "src/lib/case-law/published-decisions-sql.ts",
  "src/lib/case-law/redistribution.ts",
  "src/lib/case-law/redistribution-sql.ts",
  "src/lib/case-law/sitemap-shard-sql.ts",
  "src/lib/db/read-bounded.ts",
] as const;

/**
 * SHA-256 of `SITEMAP_SHARD_RENDER_SOURCES` as they are. A guard test
 * (`sitemap-shard-file.test.ts`) fails until a change to them records its new
 * hash here, and the hash is part of the stored format, so recording it
 * renders every file again instead of serving what the previous code built.
 */
export const SITEMAP_SHARD_RENDER_SOURCE_SHA256 =
  "cb3d3c44f184c03b6e21e77d7b256ac4f90517815768b530d0586a3283514a53";

/**
 * The stored encoding for render code whose sources hash to
 * `renderSourceSha256`: one hash of that and of the body's schema, its list
 * limits among it, so it fits `case_law_sitemap_shard_files.body_format`
 * (varchar(32)). A build that renders other content or another shape stores
 * and serves another format, so a file a previous build rendered is rendered
 * again rather than served as that build answered. A body lists decisions of
 * its own shard's country only, so which other countries are public does not
 * decide it.
 */
export const sitemapShardFileFormat = (renderSourceSha256: string): string =>
  `gzip-json-${Bun.hash(
    `${renderSourceSha256}\0${JSON.stringify(toRouteJsonSchema(sitemapShardBodySchema))}`,
  )
    .toString(16)
    .padStart(16, "0")}`;

/** This build's stored encoding (`sitemapShardFileFormat`). */
export const SITEMAP_SHARD_FILE_FORMAT = sitemapShardFileFormat(
  SITEMAP_SHARD_RENDER_SOURCE_SHA256,
);

export const encodeSitemapShardBody = (body: SitemapShardBody): Buffer => {
  const encoded = encodeCompactGzipJson(body);
  return Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength);
};

/**
 * The stored body, or `null` when the bytes are not one: the route then reads
 * the shard's decisions as it does without a file, and the renderer renders
 * the file again once it ages.
 */
export const decodeSitemapShardBody = (
  stored: Uint8Array,
): SitemapShardBody | null => {
  const decoded = Result.try(() => decodeGzipJson(stored));
  if (decoded.isErr()) {
    return null;
  }
  const parsed = v.safeParse(sitemapShardBodySchema, decoded.value);
  return parsed.success ? parsed.output : null;
};

/** The columns a shard row and its file share: key, range and state. */
type SitemapShardColumns = Record<
  | "country"
  | "year"
  | "month"
  | "bucket"
  | "rangeStartDate"
  | "rangeStartId"
  | "rangeEndDate"
  | "rangeEndId"
  | "total"
  | "lastModifiedAt",
  SQLWrapper
>;
type SitemapShardFileColumns = SitemapShardColumns & {
  bodyFormat: SQLWrapper;
};

const KEY_COLUMNS = ["country", "year", "month", "bucket"] as const;
const RANGE_COLUMNS = [
  "rangeStartDate",
  "rangeStartId",
  "rangeEndDate",
  "rangeEndId",
] as const;
const STATE_COLUMNS = ["total", "lastModifiedAt"] as const;

/**
 * Whether the change log still holds a row for `shard`'s month, its whole
 * country or every country: a write that can change what the month lists
 * (a decision or its language version leaving or entering publication, a
 * source's redistribution, a country's generation) that no recount has
 * followed yet.
 *
 * One probe of `case_law_sitemap_changes_month_xact_key`, each key column
 * matched against the shard's value or `*`. The log holds only those three
 * shapes of row, so the other combinations this also matches never occur.
 * Three separate correlated probes would let the planner hash the
 * whole-country one, reading every `*` entry of the index instead.
 */
export const sitemapShardChangePendingSql = (
  shard: Pick<SitemapShardColumns, "country" | "month" | "year">,
): SQL =>
  sql`EXISTS (
    SELECT 1 FROM ${caseLawSitemapChanges} AS sitemap_pending
    WHERE sitemap_pending.country IN (${shard.country}, ${SITEMAP_WHOLE_COUNTRY})
      AND sitemap_pending.year IN (${shard.year}, ${SITEMAP_WHOLE_COUNTRY})
      AND sitemap_pending.month IN (${shard.month}, ${SITEMAP_WHOLE_COUNTRY})
  )`;

/**
 * Whether `file` may answer for the listed `shard` now: rendered for its row
 * exactly as it is (the same shard, range, count and last modification, in
 * this build's format), with no change logged for its month that a recount
 * has yet to follow. The shard read serves a file only while this holds and
 * reads the decisions otherwise; the renderer renders again any file for
 * which it does not, once the month's changes are drained. One predicate for
 * both, so what is served and what counts as current cannot drift apart.
 */
export const sitemapShardFileFreshSql = (
  file: SitemapShardFileColumns,
  shard: SitemapShardColumns,
): SQL =>
  sql`(${sql.join(
    [
      ...KEY_COLUMNS.map((column) => sql`${file[column]} = ${shard[column]}`),
      ...RANGE_COLUMNS.map(
        (column) => sql`${file[column]} IS NOT DISTINCT FROM ${shard[column]}`,
      ),
      ...STATE_COLUMNS.map((column) => sql`${file[column]} = ${shard[column]}`),
      sql`${file.bodyFormat} = ${SITEMAP_SHARD_FILE_FORMAT}`,
      sql`NOT ${sitemapShardChangePendingSql(shard)}`,
    ],
    sql` AND `,
  )})`;
