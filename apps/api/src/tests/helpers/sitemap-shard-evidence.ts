import { panic, Result } from "better-result";
import { is, sql, TransactionRollbackError } from "drizzle-orm";
import type { Logger, SQL } from "drizzle-orm";
import { getViewConfig, PgDialect } from "drizzle-orm/pg-core";

import { createSha256, sha256Hex } from "@stll/sha256/bun";

import {
  caseLawDecisions,
  caseLawSources,
  publishedCaseLawDecisions,
} from "@/api/db/schema";
import { toSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { SITEMAP_RANGE_ROWS_CEILING } from "@/api/lib/case-law/sitemap-shard-budget";
import {
  SITEMAP_SHARD_LISTING_SOURCES,
  SITEMAP_SHARD_RENDER_SOURCES,
} from "@/api/lib/case-law/sitemap-shard-file";
import type { SitemapShardBuild } from "@/api/lib/case-law/sitemap-shard-file";
import { runEverySitemapShardStatement } from "@/api/lib/case-law/sitemap-shard-render";
import type {
  renderSitemapShardBody,
  SitemapShardState,
} from "@/api/lib/case-law/sitemap-shard-render";
import { SITEMAP_ALL_BUCKET } from "@/api/lib/case-law/sitemap-shard-sql";
import type { CorpusSourceDescriptor } from "@/api/lib/legal-search/corpus-source";
import { LIMITS } from "@/api/lib/limits";
import type { DriverTransaction } from "@/api/tests/helpers/test-transaction";
import { testTransaction } from "@/api/tests/helpers/test-transaction";

/**
 * What a build of the sitemap shard render lists and answers
 * (`SitemapShardEvidence`): a fixture of decisions, the shards rendered from
 * it, and the recorder of the statements and answers.
 *
 * This file's own bytes are part of the evidence (`method`), so any change to
 * it makes every recorded predecessor stop matching. Everything the evidence
 * depends on is therefore stated here: ids, dates and rows are literals, and
 * no value is one whose order depends on a database's collation.
 */

const API_ROOT = new URL("../../../", import.meta.url);
const METHOD_SOURCE = "src/tests/helpers/sitemap-shard-evidence.ts";

/** The country the shards list, and one that shares its language groups. */
const COUNTRY = "XSE";
const NEIGHBOUR = "XSN";

const fixtureId = (block: number, position: number): string =>
  `00000000-0000-7000-8${String(block).padStart(3, "0")}-${String(position).padStart(12, "0")}`;

/**
 * Each descriptor is one the table's own trigger accepts, which an embedded
 * test database does not have: whole, with a boolean for each permission.
 */
const SOURCES = {
  // No descriptor: a legacy public-record source, redistributable.
  legacy: {
    id: toSafeId<"caseLawSource">(fixtureId(900, 1)),
    descriptor: null,
  },
  allowed: {
    id: toSafeId<"caseLawSource">(fixtureId(900, 2)),
    descriptor: {
      license: "permitted-redistribution",
      attribution: "Sbírka rozhodnutí",
      allowsRedistribution: true,
      allowsDerivedAi: false,
    },
  },
  refused: {
    id: toSafeId<"caseLawSource">(fixtureId(900, 3)),
    descriptor: {
      license: "restricted",
      attribution: null,
      allowsRedistribution: false,
      allowsDerivedAi: false,
    },
  },
  // Open in every other respect: only the permission to redistribute decides.
  refusedThoughOpen: {
    id: toSafeId<"caseLawSource">(fixtureId(900, 4)),
    descriptor: {
      license: "cc-by",
      attribution: "Sbírka rozhodnutí",
      allowsRedistribution: false,
      allowsDerivedAi: true,
    },
  },
} as const satisfies Record<
  string,
  {
    id: SafeId<"caseLawSource">;
    descriptor: CorpusSourceDescriptor | null;
  }
>;

type FixtureVersion = {
  language: string;
  /** The decision date, or null for an undated decision. */
  date: string | null;
  group?: string;
  source?: keyof typeof SOURCES;
  country?: string;
  slug?: string;
  /** Why the published view leaves the decision out. */
  withheld?: "redacted" | "listingOnly";
};

/**
 * One language more than a group may list, in the order a group reads them:
 * the last is the one the cap leaves out.
 */
const GROUP_PAST_ITS_CAP =
  "bg cs da de el en es et fi fr ga hr hu is it lt lv mk mt nl no pl pt ro sk sl sq sr sv tr uk".split(
    " ",
  );
if (
  GROUP_PAST_ITS_CAP.length !==
  LIMITS.caseLawLanguageAlternatesPerGroupMax + 1
) {
  panic("The fixture's group must exceed the cap on its languages by one");
}

/**
 * A tag with the longest subtag a stored language has room for: it fills the
 * column, so no stored language reaches a longer one.
 */
const LONGEST_SUBTAG_LANGUAGE = "en-boont";
if (LONGEST_SUBTAG_LANGUAGE.length !== caseLawDecisions.language.length) {
  panic("The fixture's longest language must fill the column it is stored in");
}

/**
 * March 2024 and the days around it. Ids follow the order listed here, and a
 * group's listed version is its lowest eligible id. Each document names the
 * branch of the read it reaches.
 */
const DOCUMENTS = [
  // The month's first day, its last, and the days next to them. No language
  // group; the first has no slug, the last one.
  { language: "cs", date: "2024-03-01" },
  { language: "cs", date: "2024-03-31", slug: "7-tdo-112-2024" },
  { language: "cs", date: "2024-02-29" },
  { language: "cs", date: "2024-04-01" },
  // Three versions, one dated in another month and one from a source whose
  // descriptor allows redistribution: listed once, with three alternates.
  { language: "cs", date: "2024-03-05", group: "three", slug: "cdo-1204-cs" },
  { language: "en", date: "2024-03-06", group: "three", source: "allowed" },
  { language: "de", date: "2024-02-12", group: "three" },
  // Languages that name a segment only once trimmed, lower-cased and
  // hyphenated, and two versions of one segment: the lower id is listed.
  { language: "cs", date: "2024-03-07", group: "segments" },
  { language: "en", date: "2024-03-07", group: "segments", slug: "en-first" },
  { language: "en", date: "2024-03-07", group: "segments", slug: "en-second" },
  { language: "en_US", date: "2024-03-07", group: "segments" },
  { language: "PL", date: "2024-03-07", group: "segments" },
  { language: " sk ", date: "2024-03-07", group: "segments" },
  // A language that is no segment (a one-letter subtag) is left out: two
  // alternates remain of three, and of two only one, so none is listed.
  { language: "cs", date: "2024-03-08", group: "refused" },
  { language: "en", date: "2024-03-08", group: "refused" },
  { language: "qaa-x", date: "2024-03-08", group: "refused" },
  { language: "cs", date: "2024-03-09", group: "single" },
  { language: "qaa-x", date: "2024-03-09", group: "single" },
  // Two versions in one language: listed once, with no alternates to read.
  { language: "cs", date: "2024-03-10", group: "monolingual" },
  { language: "cs", date: "2024-03-10", group: "monolingual" },
  // Siblings with a lower id that are not public here: the fifth version is
  // listed, and with no alternates.
  { language: "en", date: "2024-03-11", group: "alone", withheld: "redacted" },
  {
    language: "de",
    date: "2024-03-11",
    group: "alone",
    withheld: "listingOnly",
  },
  { language: "pl", date: "2024-03-11", group: "alone", source: "refused" },
  { language: "sk", date: "2024-03-11", group: "alone", country: NEIGHBOUR },
  { language: "cs", date: "2024-03-11", group: "alone" },
  // The same siblings beside two public versions: neither listed as
  // alternates nor in the way of those that are.
  { language: "cs", date: "2024-03-12", group: "beside" },
  { language: "en", date: "2024-03-12", group: "beside" },
  { language: "hu", date: "2024-03-12", group: "beside", withheld: "redacted" },
  {
    language: "de",
    date: "2024-03-12",
    group: "beside",
    withheld: "listingOnly",
  },
  { language: "pl", date: "2024-03-12", group: "beside", source: "refused" },
  { language: "sk", date: "2024-03-12", group: "beside", country: NEIGHBOUR },
  // Decisions the month never lists, each for one reason.
  { language: "cs", date: "2024-03-13", withheld: "redacted" },
  { language: "cs", date: "2024-03-13", withheld: "listingOnly" },
  { language: "cs", date: "2024-03-13", source: "refused" },
  { language: "cs", date: "2024-03-13", source: "refusedThoughOpen" },
  { language: "cs", date: "2024-03-13", country: NEIGHBOUR },
  // One group holding more languages than it may list.
  ...GROUP_PAST_ITS_CAP.map((language) => ({
    language,
    date: "2024-03-14",
    group: "capped",
  })),
  // As many again, the first in reading order no segment: it takes a place
  // under the cap and is left out after it, so one fewer is listed.
  ...[...GROUP_PAST_ITS_CAP.slice(0, -1), "a_b"].map((language) => ({
    language,
    date: "2024-03-15",
    group: "capped-refused",
  })),
  // Three on one day, in id order, around the bounds of a range.
  {
    language: "cs",
    date: "2024-03-20",
    source: "allowed",
    slug: "range-before",
  },
  { language: "cs", date: "2024-03-20", slug: "range-start" },
  { language: "cs", date: "2024-03-20", slug: "range-inside" },
  { language: "cs", date: "2024-03-21", slug: "range-end" },
  // A later id on an earlier day: the read orders by date, then id.
  { language: "cs", date: "2024-03-02", slug: "earlier-day" },
  // Undated decisions, and a December, whose month ends in another year.
  { language: "cs", date: null },
  { language: "cs", date: "2023-12-01" },
  { language: "cs", date: "2023-12-31" },
  // One group at the bounds of what a language segment may be. Listed: three
  // letters, a subtag with digits, two subtags, the longest subtag stored.
  { language: "ces", date: "2024-03-16", group: "bounds" },
  { language: "es-419", date: "2024-03-16", group: "bounds" },
  { language: "az-cy-ir", date: "2024-03-16", group: "bounds" },
  { language: LONGEST_SUBTAG_LANGUAGE, date: "2024-03-16", group: "bounds" },
  // Left out: one letter, four letters, a digit in the first tag, a letter
  // outside a to z that folds to one inside, and a subtag with punctuation.
  { language: "c", date: "2024-03-16", group: "bounds" },
  { language: "latn", date: "2024-03-16", group: "bounds" },
  { language: "a1", date: "2024-03-16", group: "bounds" },
  { language: "ſl", date: "2024-03-16", group: "bounds" },
  { language: "fr-f.r", date: "2024-03-16", group: "bounds" },
  // A month that is still a shard though none of its decisions is public here.
  { language: "cs", date: "2024-05-06", withheld: "redacted" },
  { language: "cs", date: "2024-05-07", withheld: "listingOnly" },
  { language: "cs", date: "2024-05-08", source: "refused" },
  { language: "cs", date: "2024-05-09", country: NEIGHBOUR },
] as const satisfies readonly FixtureVersion[];

const documentRows = DOCUMENTS.map((document: FixtureVersion, index) => ({
  id: toSafeId<"caseLawDecision">(fixtureId(1, index + 1)),
  sourceId: SOURCES[document.source ?? "legacy"].id,
  caseNumber: `${String(index + 1)} Tdo ${String(1000 + index)}/2023`,
  slug: document.slug ?? null,
  country: document.country ?? COUNTRY,
  court: index % 2 === 0 ? "Nejvyšší soud" : "Vrchní soud v Olomouci",
  language: document.language,
  languageGroupKey:
    document.group === undefined ? null : `sitemap-evidence-${document.group}`,
  decisionDate: document.date,
  redactedAt:
    document.withheld === "redacted"
      ? new Date("2026-02-01T00:00:00.000Z")
      : null,
  metadata:
    document.withheld === "listingOnly"
      ? { _stellaPartialObservation: { isListingOnly: true } }
      : {},
  // Distinct milliseconds, so each version's own time is the one answered.
  updatedAt: new Date(Date.UTC(2026, 0, 1) + (index + 1) * 60_001),
}));

const rowOfSlug = (slug: string) =>
  documentRows.find((row) => row.slug === slug) ??
  panic(`The fixture has no decision with the slug ${slug}`);

const boundAt = (slug: string) => {
  const { decisionDate, id } = rowOfSlug(slug);
  return {
    date: decisionDate ?? panic("A range bound of the fixture is dated"),
    id,
  };
};

/** One decision more than a range may list, all on one day. */
const FULL_MONTH = { year: "2022", month: "05", block: 2 } as const;
const FULL_MONTH_ROWS = SITEMAP_RANGE_ROWS_CEILING + 1;
const fullMonthRow = (position: number) => ({
  date: "2022-05-16",
  id: fixtureId(FULL_MONTH.block, position),
});

/**
 * One language group more than a batch of the alternates read takes, two
 * versions each: the second batch reads the last group alone.
 */
const BATCHED_MONTH = { year: "2022", month: "06", block: 3 } as const;
const BATCHED_GROUPS = 1001;

const bulkIdSql = (block: number, position: SQL): SQL =>
  sql`(${fixtureId(block, 0).slice(0, -12)}::text || lpad((${position})::text, 12, '0'))::uuid`;

const seedFixture = async (tx: DriverTransaction): Promise<void> => {
  await tx.insert(caseLawSources).values(
    Object.entries(SOURCES).map(([name, { id, descriptor }]) => ({
      id,
      adapterKey: `sitemap-evidence-${name}`,
      name: "Sbírka rozhodnutí",
      descriptor,
    })),
  );
  // Stored in the reverse of the order they are listed in.
  await tx.insert(caseLawDecisions).values(documentRows.toReversed());
  await tx.execute(sql`
    INSERT INTO ${caseLawDecisions}
      (id, source_id, case_number, court, country, language, decision_date, updated_at)
    SELECT ${bulkIdSql(FULL_MONTH.block, sql`n`)}, ${SOURCES.legacy.id}::uuid,
      n || ' Nd ' || n || '/2022', 'Nejvyšší soud', ${COUNTRY}, 'cs',
      ${fullMonthRow(1).date}::date, '2026-01-02T00:00:00Z'::timestamptz
    FROM generate_series(${FULL_MONTH_ROWS}::int, 1, -1) AS n
  `);
  await tx.execute(sql`
    INSERT INTO ${caseLawDecisions}
      (id, source_id, case_number, court, country, language, language_group_key,
        decision_date, updated_at)
    SELECT ${bulkIdSql(BATCHED_MONTH.block, sql`2 * n + version`)}, ${SOURCES.legacy.id}::uuid,
      n || ' Cdo ' || n || '/2022', 'Nejvyšší soud', ${COUNTRY},
      CASE version WHEN 0 THEN 'cs' ELSE 'en' END,
      'sitemap-evidence-batch-' || lpad(n::text, 4, '0'),
      '2022-06-15'::date, '2026-01-03T00:00:00Z'::timestamptz
    FROM generate_series(${BATCHED_GROUPS}::int, 1, -1) AS n,
      generate_series(0, 1) AS version
  `);
  // The render's probes are planned for the rows just stored.
  await tx.execute(sql`ANALYZE ${caseLawDecisions}, ${caseLawSources}`);
};

const WHOLE_MONTH = { start: null, end: null } as const;

/** The shards rendered from the fixture, by what each one shows. */
export const SITEMAP_EVIDENCE_SHARDS = [
  // Named in lower case, as a shard's path names its country.
  {
    name: "month",
    state: {
      country: COUNTRY.toLowerCase(),
      year: "2024",
      month: "03",
      bucket: SITEMAP_ALL_BUCKET,
      total: DOCUMENTS.length,
      range: WHOLE_MONTH,
    },
  },
  // From one decision, itself listed, to another, itself not.
  {
    name: "range",
    state: {
      country: COUNTRY,
      year: "2024",
      month: "03",
      bucket: "0001",
      total: 2,
      range: { start: boundAt("range-start"), end: boundAt("range-end") },
    },
  },
  {
    name: "undated",
    state: {
      country: COUNTRY,
      year: "undated",
      month: "00",
      bucket: SITEMAP_ALL_BUCKET,
      total: 1,
      range: WHOLE_MONTH,
    },
  },
  {
    name: "december",
    state: {
      country: COUNTRY,
      year: "2023",
      month: "12",
      bucket: SITEMAP_ALL_BUCKET,
      total: 2,
      range: WHOLE_MONTH,
    },
  },
  // Its row still counts decisions of which none is public any more.
  {
    name: "emptied",
    state: {
      country: COUNTRY,
      year: "2024",
      month: "05",
      bucket: SITEMAP_ALL_BUCKET,
      total: 3,
      range: WHOLE_MONTH,
    },
  },
  // As many decisions as a range may list, its row counting as many.
  {
    name: "atCeiling",
    state: {
      country: COUNTRY,
      year: FULL_MONTH.year,
      month: FULL_MONTH.month,
      bucket: "0000",
      total: SITEMAP_RANGE_ROWS_CEILING,
      range: { start: null, end: fullMonthRow(FULL_MONTH_ROWS) },
    },
  },
  // One more than a range may list, which its row does not count yet.
  {
    name: "pastCeiling",
    state: {
      country: COUNTRY,
      year: FULL_MONTH.year,
      month: FULL_MONTH.month,
      bucket: SITEMAP_ALL_BUCKET,
      total: SITEMAP_RANGE_ROWS_CEILING,
      range: WHOLE_MONTH,
    },
  },
  // One more by its row's count, refused unread though it holds fewer.
  {
    name: "countedPastCeiling",
    state: {
      country: COUNTRY,
      year: "2023",
      month: "12",
      bucket: SITEMAP_ALL_BUCKET,
      total: SITEMAP_RANGE_ROWS_CEILING + 1,
      range: WHOLE_MONTH,
    },
  },
  {
    name: "batched",
    state: {
      country: COUNTRY,
      year: BATCHED_MONTH.year,
      month: BATCHED_MONTH.month,
      bucket: SITEMAP_ALL_BUCKET,
      total: BATCHED_GROUPS,
      range: WHOLE_MONTH,
    },
  },
  // Three names of no month.
  {
    name: "noSuchMonth",
    state: {
      country: COUNTRY,
      year: "2024",
      month: "13",
      bucket: SITEMAP_ALL_BUCKET,
      total: 1,
      range: WHOLE_MONTH,
    },
  },
  {
    name: "undatedMonth",
    state: {
      country: COUNTRY,
      year: "undated",
      month: "03",
      bucket: SITEMAP_ALL_BUCKET,
      total: 1,
      range: WHOLE_MONTH,
    },
  },
  {
    name: "undatedYear",
    state: {
      country: COUNTRY,
      year: "2024",
      month: "00",
      bucket: SITEMAP_ALL_BUCKET,
      total: 1,
      range: WHOLE_MONTH,
    },
  },
] as const satisfies readonly { name: string; state: SitemapShardState }[];

export type SitemapEvidenceShard =
  (typeof SITEMAP_EVIDENCE_SHARDS)[number]["name"];

/** The render under observation: the build's own, or an edited copy of it. */
export type ObservedShardRender = (
  tx: CaseLawPublicReadTransaction,
  shard: SitemapShardState,
  runStatement: typeof runEverySitemapShardStatement,
) => ReturnType<typeof renderSitemapShardBody<never>>;

type RecordedStatement = { query: string; params: readonly unknown[] };

export type SitemapShardObservation = {
  shard: SitemapEvidenceShard;
  /** The statements the render issued, in order. */
  statements: readonly RecordedStatement[];
  answer: Awaited<ReturnType<ObservedShardRender>>;
};

/** A render to observe, on the named shards or on every one. */
type ObservedRun = {
  render: ObservedShardRender;
  only?: readonly SitemapEvidenceShard[];
};

type EvidenceDatabase = {
  transaction: <TResult>(
    run: (tx: DriverTransaction) => Promise<TResult>,
  ) => Promise<TResult>;
};

/**
 * Render the fixture's shards as each of `runs` asks, on a database opened by
 * `openDatabase` with the recorder as its logger, and roll the fixture back.
 */
export const observeSitemapShardRenders = async (
  openDatabase: (logger: Logger) => EvidenceDatabase,
  runs: readonly ObservedRun[],
): Promise<(readonly SitemapShardObservation[])[]> => {
  let issued: RecordedStatement[] = [];
  const database = openDatabase({
    logQuery: (query, params) => {
      issued.push({ query, params });
    },
  });
  const observed: (readonly SitemapShardObservation[])[] = [];
  const rolledBack = await Result.tryPromise({
    try: async () =>
      await database.transaction(async (tx) => {
        await seedFixture(tx);
        const readTx = testTransaction(tx);
        for (const { render, only } of runs) {
          const observations: SitemapShardObservation[] = [];
          for (const { name: shard, state } of SITEMAP_EVIDENCE_SHARDS) {
            if (only !== undefined && !only.includes(shard)) {
              continue;
            }
            issued = [];
            // db-await-in-loop: one shard at a time, so its statements are its own
            const answer = await render(
              readTx,
              state,
              runEverySitemapShardStatement,
            );
            observations.push({ shard, statements: issued, answer });
          }
          observed.push(observations);
        }
        tx.rollback();
      }),
    catch: (cause: unknown) => cause,
  });
  if (
    rolledBack.isErr() &&
    is(rolledBack.error, TransactionRollbackError) &&
    observed.length === runs.length
  ) {
    return observed;
  }
  return panic(
    "The sitemap evidence was not recorded",
    rolledBack.isErr() ? rolledBack.error : undefined,
  );
};

/**
 * The view every statement names, as this build declares it: its predicate
 * takes part of its text from outside `SITEMAP_SHARD_LISTING_SOURCES`.
 */
const publishedViewStatement = (): RecordedStatement => {
  const { sql: query, params } = new PgDialect().sqlToQuery(
    getViewConfig(publishedCaseLawDecisions).query ??
      panic("The published view declares its query"),
  );
  return { query, params };
};

export const sitemapShardStatementsHash = (
  observations: readonly SitemapShardObservation[],
): string =>
  sha256Hex(
    JSON.stringify([
      publishedViewStatement(),
      ...observations.map(({ shard, statements }) => ({ shard, statements })),
    ]),
  );

export const sitemapShardAnswersHash = (
  observations: readonly SitemapShardObservation[],
): string =>
  sha256Hex(
    JSON.stringify(
      observations.map(({ shard, answer }) => ({ shard, answer })),
    ),
  );

/** SHA-256 over each source's path and bytes, in the listed order. */
const sourcesHash = async (paths: readonly string[]): Promise<string> => {
  const sources = await Promise.all(
    paths.map(async (path) => ({
      path,
      bytes: await Bun.file(new URL(path, API_ROOT)).bytes(),
    })),
  );
  const hasher = createSha256();
  for (const { path, bytes } of sources) {
    hasher.update(`${path}\0`);
    hasher.update(bytes);
    hasher.update("\0");
  }
  return hasher.digest("hex");
};

/** This checkout's build as `SITEMAP_SHARD_BUILDS.recorded` states one. */
export const sitemapShardBuildOf = async (
  observations: readonly SitemapShardObservation[],
): Promise<SitemapShardBuild> => ({
  renderSourceSha256: await sourcesHash(SITEMAP_SHARD_RENDER_SOURCES),
  evidence: {
    listingSources: await sourcesHash(SITEMAP_SHARD_LISTING_SOURCES),
    statements: sitemapShardStatementsHash(observations),
    answers: sitemapShardAnswersHash(observations),
    method: await sourcesHash([METHOD_SOURCE]),
  },
});
