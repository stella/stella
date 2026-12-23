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
 * The modules that decide which decisions a body lists, relative to
 * `apps/api`: the predicates that decide which decisions are published and
 * from a source that allows redistribution (`case_law_published_decisions` is
 * defined by the first), the SQL the shard read builds on, and the read
 * helpers that decide which rows it keeps (`read-bounded.ts`). A statement
 * names the published view rather than stating its predicate, so a change to
 * these need not show in one: any changed byte counts as another listing.
 */
export const SITEMAP_SHARD_LISTING_SOURCES = [
  "src/lib/case-law/decision-date-order.ts",
  "src/lib/case-law/published-decisions-sql.ts",
  "src/lib/case-law/redistribution.ts",
  "src/lib/case-law/redistribution-sql.ts",
  "src/lib/case-law/sitemap-shard-sql.ts",
  "src/lib/db/read-bounded.ts",
] as const;

/**
 * The modules whose code decides a body's content, relative to `apps/api`:
 * the shard read with `renderSitemapShardBody`, and what decides its listing.
 * Whole files, so nothing a body depends on in them escapes the guard. The
 * list limits a body takes from elsewhere are in the stored format instead
 * (`SITEMAP_SHARD_FILE_FORMAT`).
 */
export const SITEMAP_SHARD_RENDER_SOURCES = [
  "src/lib/case-law/sitemap-shard-render.ts",
  ...SITEMAP_SHARD_LISTING_SOURCES,
] as const;

/**
 * SHA-256 of `SITEMAP_SHARD_RENDER_SOURCES` as they are. A guard test
 * (`sitemap-shard-builds.db.test.ts`) fails until a change to them records its
 * new hash here, and the hash is part of the stored format, so recording it
 * renders every file again. Until then a shard is read live, unless its file
 * is one of a predecessor's (`SITEMAP_SHARD_BUILDS`).
 */
export const SITEMAP_SHARD_RENDER_SOURCE_SHA256 =
  "ba0851aab930b53b1f4902082d44a857d1e068b07d4f91778d9df9684f3c324e";

/**
 * What a build was seen to list and answer, each a SHA-256 the guard test
 * computes. Two builds answer a shard alike only if all four are equal.
 */
export type SitemapShardEvidence = {
  /** `SITEMAP_SHARD_LISTING_SOURCES`, byte for byte. */
  listingSources: string;
  /**
   * The published view's definition, then the text and parameters of every
   * statement the render issues for the fixture's shards, in order.
   */
  statements: string;
  /** What the render answers for the fixture's shards. */
  answers: string;
  /**
   * The fixture and the recorder the other hashes were taken with
   * (`src/tests/helpers/sitemap-shard-evidence.ts`): evidence taken with
   * another fixture or recorder is not comparable.
   */
  method: string;
};

/** A build's render sources and the evidence recorded while it was current. */
export type SitemapShardBuild = {
  renderSourceSha256: string;
  evidence: SitemapShardEvidence;
};

export type SitemapShardBuilds = {
  /** This build's render sources, which its stored format follows. */
  renderSourceSha256: string;
  /** The evidence of this build, with the sources it was taken from. */
  recorded: SitemapShardBuild;
  /** Earlier builds whose files may answer until this build renders them. */
  predecessors: readonly SitemapShardBuild[];
};

/**
 * This build and the earlier ones that answer as it does. The guard test
 * prints what to record here. A predecessor is the previous `recorded` entry,
 * moved unchanged: its evidence was taken while that build was current, and is
 * never edited or taken again. One whose evidence differs from this build's is
 * not served (`servableSitemapShardFileFormats`).
 */
export const SITEMAP_SHARD_BUILDS: SitemapShardBuilds = {
  renderSourceSha256: SITEMAP_SHARD_RENDER_SOURCE_SHA256,
  recorded: {
    renderSourceSha256:
      "ba0851aab930b53b1f4902082d44a857d1e068b07d4f91778d9df9684f3c324e",
    evidence: {
      listingSources:
        "319e1c6bacc38d682eefc1af026963b4696b58b108fc6c328442c6b6c278082f",
      statements:
        "9830189811cd6ccf8b838203004c77b0be96d82e7166b9f335036c7914378727",
      answers:
        "855e00a15d5a24afbfb353485504ef92c9b5daa4d1ceeb53d2d123e9fc71143d",
      method:
        "3a1c01497b1c2215f6dd2dcd31018c9eeb1277ce1ba0421f1fe99d1f8d5254a2",
    },
  },
  predecessors: [],
};

const SITEMAP_SHARD_BODY_SCHEMA_JSON = JSON.stringify(
  toRouteJsonSchema(sitemapShardBodySchema),
);

/**
 * The stored encoding for render code whose sources hash to
 * `renderSourceSha256`: one hash of that and of the body's schema, its list
 * limits among it, so it fits `case_law_sitemap_shard_files.body_format`
 * (varchar(32)). A build with other render sources or another shape stores
 * another format. The schema is always this build's, so a predecessor that
 * stored another shape or other limits names no stored file. A body lists
 * decisions of its own shard's country only, so which other countries are
 * public does not decide it.
 */
export const sitemapShardFileFormat = (renderSourceSha256: string): string =>
  `gzip-json-${Bun.hash(
    `${renderSourceSha256}\0${SITEMAP_SHARD_BODY_SCHEMA_JSON}`,
  )
    .toString(16)
    .padStart(16, "0")}`;

/** This build's stored encoding (`sitemapShardFileFormat`). */
export const SITEMAP_SHARD_FILE_FORMAT = sitemapShardFileFormat(
  SITEMAP_SHARD_RENDER_SOURCE_SHA256,
);

/**
 * The formats a stored file may be served in: this build's, then those of the
 * predecessors whose evidence equals this build's in every part. Evidence
 * taken from other sources than this build's says nothing about it, so a new
 * source hash recorded alone leaves only this build's format.
 */
export const servableSitemapShardFileFormats = ({
  renderSourceSha256,
  recorded,
  predecessors,
}: SitemapShardBuilds): readonly string[] => {
  const equalPredecessors =
    recorded.renderSourceSha256 === renderSourceSha256
      ? predecessors.filter(({ evidence }) =>
          Bun.deepEquals(evidence, recorded.evidence, true),
        )
      : [];
  return [
    sitemapShardFileFormat(renderSourceSha256),
    ...equalPredecessors.map((build) =>
      sitemapShardFileFormat(build.renderSourceSha256),
    ),
  ];
};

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
 * Whether `file` was rendered for `shard`'s row exactly as it is (the same
 * shard, range, count and last modification), in one of `formats`. The one
 * statement of the conditions on the file itself. It does not say the file
 * may be served: a change logged for the month may wait for its recount, which
 * `sitemapShardFileServableSql` asks too.
 */
export const sitemapShardFileMatchesSql = (
  file: SitemapShardFileColumns,
  shard: SitemapShardColumns,
  formats: readonly string[],
): SQL =>
  sql`(${sql.join(
    [
      ...KEY_COLUMNS.map((column) => sql`${file[column]} = ${shard[column]}`),
      ...RANGE_COLUMNS.map(
        (column) => sql`${file[column]} IS NOT DISTINCT FROM ${shard[column]}`,
      ),
      ...STATE_COLUMNS.map((column) => sql`${file[column]} = ${shard[column]}`),
      sql`${file.bodyFormat} IN (${sql.join(
        formats.map((format) => sql`${format}`),
        sql`, `,
      )})`,
    ],
    sql` AND `,
  )})`;

/**
 * Whether `file` may answer for the listed `shard` now: rendered for its row
 * as it is, by this build or by an earlier one that answers alike
 * (`servableSitemapShardFileFormats`), with no change logged for its month
 * that a recount has yet to follow. The shard read serves a file only while
 * this holds and reads the decisions otherwise.
 */
export const sitemapShardFileServableSql = (
  file: SitemapShardFileColumns,
  shard: SitemapShardColumns,
  builds: SitemapShardBuilds,
): SQL =>
  sql`(${sitemapShardFileMatchesSql(
    file,
    shard,
    servableSitemapShardFileFormats(builds),
  )} AND NOT ${sitemapShardChangePendingSql(shard)})`;
