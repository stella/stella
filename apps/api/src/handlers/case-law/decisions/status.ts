import { panic, Result, TaggedError } from "better-result";
import { and, desc, eq, notInArray, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  PUBLIC_CASE_LAW_COUNTRIES,
  type PublicCaseLawCountry,
  publicCaseLawCountry,
} from "@stll/api-contract/case-law-launch-readiness";
import type {
  AdapterEdition,
  AdapterSchedule,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import { CASE_LAW_SOURCE_ROWS_BOUND } from "@stll/case-law-ingestion-core/ingestion-constants";

import { caseLawSources, publishedCaseLawDecisions } from "@/api/db/schema";
import {
  caseLawSourcePlacement,
  coverageAttemptTimeOf,
  coverageFailureRunOf,
  coverageSourceAttempts,
  latestCoverageAttemptAt,
} from "@/api/handlers/case-law/decisions/coverage";
import {
  caseLawCountryFreshness,
  type CaseLawIngestionRun,
  caseLawIngestionRun,
  type CaseLawSourceHealth,
  caseLawSourceHealth,
} from "@/api/handlers/case-law/decisions/coverage-health";
import { readBrowseFacetsUnderPolicy } from "@/api/handlers/case-law/decisions/facets";
import type { SourceFailureRuns } from "@/api/handlers/case-law/ingestion/adapter-park";
import { status } from "@/api/http/status";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  CASE_LAW_COVERAGE_HEALTH,
  type CaseLawCountryHealth,
  sourceHealthQuery,
} from "@/api/lib/case-law/coverage-verdict-contract";
import { readNonRedistributableCaseLawSourceIds } from "@/api/lib/case-law/non-redistributable-sources";
import {
  isCaseLawPopulationBuilding,
  populationCountsCacheVersion,
} from "@/api/lib/case-law/population-count-freshness";
import { caseLawPopulationRows } from "@/api/lib/case-law/population-counts";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";
import { type BoundedReadResult, readBounded } from "@/api/lib/db/read-bounded";
import { errorTag } from "@/api/lib/errors/utils";
import { createTtlResultCache } from "@/api/lib/legal-search/browse-facets-cache";
import {
  readPublicLawCountry,
  tPublicLawCountry,
} from "@/api/lib/legal-search/public-law-country";
import type { LegalBrowseFacets } from "@/api/lib/legal-search/types";
import { logger } from "@/api/lib/observability/logger";
import {
  definePublicLawSharedQuery,
  PUBLIC_LAW_SHARED_QUERY,
} from "@/api/lib/public-law-shared-query";

/**
 * How much public case law the corpus serves, when it last changed, and
 * whether its sources are being kept up. The coverage page states the same
 * country source by source and court by court; this is the line beside the
 * search box that points there.
 */
export type CaseLawCorpusStatus = {
  sourceHealth?: v.InferOutput<typeof sourceHealthQuery>;
  countsFreshness?: LegalBrowseFacets["countsFreshness"];
  /**
   * Decisions of the requested country the corpus index serves, so the number
   * beside the search box is the number a search can find. It is read from the
   * browse facets, and is the count their country bucket shows.
   */
  decisions: number;
  /** ISO 8601, or null while the public table is empty. */
  updatedAt: string | null;
  /**
   * The country's health as the coverage page states it: the same sources,
   * the same windows and the same decision-weighted rule, so the badge and
   * the page cannot disagree about whether the country is current.
   */
  health: CaseLawCountryHealth;
  /** When the country's case law was last updated; see `CaseLawCountryFreshness`. */
  latestSourceSyncAt: string | null;
  /** Sources expected to update that are not current; each is in `sources`. */
  sourcesBehind: number;
  /**
   * Whether ingestion is reaching the sources at all; null when the status
   * could not be read, which states nothing about it.
   */
  ingestionRun: CaseLawIngestionRun | null;
  /**
   * The country's sources, each with its own state, so the badge can name
   * the ones behind the headline instead of leaving them to the coverage page.
   */
  sources: readonly CaseLawCorpusStatusSource[];
};

type CaseLawCorpusStatusSource = {
  adapterKey: string;
  /** The publisher as it names itself; never translated. */
  name: string;
  publicHomeUrl: string;
  health: CaseLawSourceHealth;
  /** ISO 8601; null before the first sync. */
  lastSyncAt: string | null;
};

class CorpusStatusError extends TaggedError("CorpusStatusError")<{
  message: string;
  cause?: unknown;
}> {}

type CorpusUpdatedAtRead = {
  country: PublicCaseLawCountry;
  /** The sources a public surface may not count, as the other public reads exclude them. */
  excludedSourceIds: readonly SafeId<"caseLawSource">[];
};

export const readCaseLawCorpusStatusQuerySchema = v.object({
  country: tPublicLawCountry,
  sourceHealth: sourceHealthQuery,
});

type ReadCaseLawCorpusStatusQuery = v.InferOutput<
  typeof readCaseLawCorpusStatusQuerySchema
>;

/**
 * The newest public decision's timestamp:
 * `case_law_decisions_country_updated_idx` walked newest first within the
 * country and stopped at the first row the source policy admits. Led by
 * country so a large ingestion batch elsewhere is never walked past.
 * `max(updated_at)` cannot express that — an aggregate under a country
 * predicate has to read every row the predicate matches, which on a corpus
 * this size is a heap scan of a million rows per request.
 */
export const readCaseLawCorpusStatusQuery = definePublicLawSharedQuery(
  PUBLIC_LAW_SHARED_QUERY.caseLawCorpusStatus,
  async (
    tx: CaseLawPublicReadTransaction,
    { country, excludedSourceIds }: CorpusUpdatedAtRead,
  ): Promise<string | null> => {
    const [row] = await tx
      .select({
        updatedAt: sql<
          string | null
        >`to_json(${publishedCaseLawDecisions.updatedAt}) #>> '{}'`,
      })
      .from(publishedCaseLawDecisions)
      .where(
        and(
          eq(publishedCaseLawDecisions.country, country),
          excludedSourceIds.length === 0
            ? undefined
            : notInArray(publishedCaseLawDecisions.sourceId, [
                ...excludedSourceIds,
              ]),
        ),
      )
      // The index's own order, so the walk stops at the first admitted row.
      .orderBy(
        desc(publishedCaseLawDecisions.updatedAt),
        desc(publishedCaseLawDecisions.id),
      )
      .limit(1);

    return row?.updatedAt ?? null;
  },
);

type CaseLawSourceHealthRow = {
  id: SafeId<"caseLawSource">;
  adapterKey: string;
  enabled: boolean;
  lastSyncAt: Date | null;
  importSnapshotDate: string | null;
  /** Searchable decisions, as the coverage page counts them: the source's weight. */
  publishedDecisions: number;
  failureRun: SourceFailureRuns | null;
  /** When this source last recorded a cycle, whatever its outcome. */
  lastAttemptAt: Date | null;
};

/**
 * The redistributable sources with only what their health is judged from,
 * and the decisions each holds from the maintained population counts.
 * The source table carries no country; the adapter's manifest places each
 * row, as it does for the coverage page. A registry past the bound is
 * reported as such: a truncated list could leave out the one stalled source.
 */
export const readCaseLawSourceHealthQuery = definePublicLawSharedQuery(
  PUBLIC_LAW_SHARED_QUERY.caseLawSourceHealth,
  async (
    tx: CaseLawPublicReadTransaction,
    excludedSourceIds: readonly string[],
  ): Promise<BoundedReadResult<CaseLawSourceHealthRow>> => {
    const population = caseLawPopulationRows(tx, excludedSourceIds);
    const read = await readBounded(
      tx
        .select({
          id: caseLawSources.id,
          adapterKey: caseLawSources.adapterKey,
          enabled: caseLawSources.enabled,
          lastSyncAt: caseLawSources.lastSyncAt,
          importSnapshotDate: caseLawSources.importSnapshotDate,
          attempts: coverageSourceAttempts,
          // The court partition, as the coverage page sums a source's
          // published decisions, so the two weigh a source alike.
          publishedDecisions: sql<number>`coalesce(sum(${population.total})
            FILTER (WHERE ${population.kind} = 'court'), 0)::integer`,
        })
        .from(caseLawSources)
        .leftJoin(population, eq(population.sourceId, caseLawSources.id))
        .where(redistributableCaseLawSource)
        .groupBy(caseLawSources.id)
        .orderBy(caseLawSources.adapterKey),
      CASE_LAW_SOURCE_ROWS_BOUND,
    );
    return read.type === "overflow"
      ? read
      : {
          type: "complete",
          rows: read.rows.map(({ attempts, ...row }) => ({
            ...row,
            failureRun: coverageFailureRunOf(attempts, row.id),
            lastAttemptAt: coverageAttemptTimeOf(attempts, row.id),
          })),
        };
  },
);

type CorpusStatusLoad = CorpusUpdatedAtRead & {
  populationVersion?: string;
  /**
   * The facets with their failure kept: a facets read that degraded to an
   * empty set would count as a corpus of zero decisions beside a real
   * timestamp, which is a wrong number, not an unknown status. Both reads
   * take the same source-policy snapshot, so the count and the timestamp
   * describe one set of decisions.
   */
  readFacets: (
    read: CorpusUpdatedAtRead,
  ) => Promise<Result<LegalBrowseFacets, { message: string }>>;
  readUpdatedAt: (read: CorpusUpdatedAtRead) => Promise<string | null>;
  readSources: () => Promise<BoundedReadResult<CaseLawSourceHealthRow>>;
};

/**
 * What the status cache holds: the count, the timestamp and the country's
 * sources as health inputs. The health itself is judged per request, so the
 * windows are measured from the same instant the coverage page measures them
 * from and a cached snapshot never states a verdict its window has passed.
 */
export type CaseLawCorpusSnapshot = Omit<
  CaseLawCorpusStatus,
  | "health"
  | "ingestionRun"
  | "latestSourceSyncAt"
  | "sourceHealth"
  | "sources"
  | "sourcesBehind"
> & {
  /** When a standing source last recorded a cycle. */
  lastEventAt: Date | null;
  sources: readonly (Pick<
    CaseLawSourceHealthRow,
    | "adapterKey"
    | "enabled"
    | "failureRun"
    | "lastAttemptAt"
    | "lastSyncAt"
    | "publishedDecisions"
  > &
    Pick<CaseLawCorpusStatusSource, "name" | "publicHomeUrl"> & {
      /** What the source's manifest declares it reads. */
      edition: AdapterEdition;
      /** How the source's cycles are started. */
      schedule: AdapterSchedule;
    })[];
};

const corpusStatusError = (fallback: string) => (cause: unknown) =>
  new CorpusStatusError({
    message: cause instanceof Error ? cause.message : fallback,
    cause,
  });

/**
 * Each part of the status from the read that already answers it cheaply: the
 * count from the facets this page asks for anyway, the timestamp from one
 * index row, the health inputs from the small source table. Each read is normalised
 * to a value: the cache that holds the load would otherwise keep a rejected
 * promise for a full window. A failed source read fails the status rather
 * than reporting `unknown`, which the badge would state as a source that has
 * never run.
 */
export const loadCaseLawCorpusSnapshot = async ({
  country,
  excludedSourceIds,
  readFacets,
  readSources,
  readUpdatedAt,
}: CorpusStatusLoad): Promise<
  Result<CaseLawCorpusSnapshot, CorpusStatusError>
> => {
  const read = { country, excludedSourceIds };
  const [facets, updatedAt, sources] = await Promise.all([
    Result.tryPromise({
      try: async () => await readFacets(read),
      catch: corpusStatusError("reading the browse facets failed"),
    }),
    Result.tryPromise({
      try: async () => await readUpdatedAt(read),
      catch: corpusStatusError("reading the newest public decision failed"),
    }),
    Result.tryPromise({
      try: readSources,
      catch: corpusStatusError("reading the case-law sources failed"),
    }),
  ]);
  if (Result.isError(facets)) {
    return facets;
  }
  if (Result.isError(facets.value)) {
    return Result.err(
      new CorpusStatusError({
        message: facets.value.error.message,
        cause: facets.value.error,
      }),
    );
  }
  if (Result.isError(updatedAt)) {
    return updatedAt;
  }
  if (Result.isError(sources)) {
    return sources;
  }
  if (sources.value.type === "overflow") {
    return Result.err(
      new CorpusStatusError({
        message: `The case-law source registry exceeds the status read bound of ${sources.value.cap} rows.`,
      }),
    );
  }
  // A jurisdiction the corpus holds nothing for has no bucket at all: that is
  // the empty corpus, not a missed lookup.
  const bucket = facets.value.value.country.find(
    ({ value }) => value === country,
  );
  const withheld = new Set<string>(excludedSourceIds.map(String));
  const admitted = sources.value.rows.filter(
    ({ id }) => !withheld.has(String(id)),
  );
  return Result.ok({
    ...(facets.value.value.countsFreshness
      ? { countsFreshness: facets.value.value.countsFreshness }
      : {}),
    decisions: bucket?.count ?? 0,
    updatedAt: updatedAt.value,
    lastEventAt: latestCoverageAttemptAt(admitted),
    sources: admitted.flatMap(
      ({
        adapterKey,
        enabled,
        failureRun,
        importSnapshotDate,
        lastAttemptAt,
        lastSyncAt,
        publishedDecisions,
      }) => {
        // Placed the way the coverage page places it: a key no registry
        // knows, and an import with no completed run, belong to no country.
        const placement = caseLawSourcePlacement({
          adapterKey,
          importSnapshotDate,
        });
        return placement.type !== "placed" || placement.country !== country
          ? []
          : [
              {
                adapterKey,
                edition: placement.edition,
                schedule: placement.schedule,
                enabled,
                failureRun,
                lastAttemptAt,
                lastSyncAt,
                name: placement.publisher,
                publicHomeUrl: placement.publicHomeUrl,
                publishedDecisions,
              },
            ];
      },
    ),
  });
};

/** The snapshot as the badge states it at `now`. */
export const caseLawCorpusStatusAt = (
  {
    decisions,
    updatedAt,
    sources,
    countsFreshness,
    lastEventAt,
  }: CaseLawCorpusSnapshot,
  now: Date,
  { sourceHealth }: Pick<ReadCaseLawCorpusStatusQuery, "sourceHealth">,
): CaseLawCorpusStatus => {
  const judged = sources.map(
    ({ adapterKey, name, publicHomeUrl, publishedDecisions, ...source }) => ({
      adapterKey,
      name,
      publicHomeUrl,
      health: caseLawSourceHealth({ ...source, lastEventAt, now }),
      lastSyncAt: source.lastSyncAt?.toISOString() ?? null,
      publishedDecisions,
    }),
  );
  return {
    ...(countsFreshness ? { countsFreshness } : {}),
    ...(sourceHealth && { sourceHealth }),
    decisions,
    updatedAt,
    ingestionRun: caseLawIngestionRun({ lastEventAt, now }),
    ...caseLawCountryFreshness(judged, now),
    // Older popovers count every unfamiliar source as behind.
    sources: judged
      .filter(
        ({ health }) =>
          sourceHealth !== undefined ||
          health.state !== CASE_LAW_COVERAGE_HEALTH.ON_REQUEST,
      )
      .map(({ adapterKey, health, lastSyncAt, name, publicHomeUrl }) => ({
        adapterKey,
        name,
        publicHomeUrl,
        health,
        lastSyncAt,
      })),
  };
};

const STATUS_CACHE_TTL_MS = 5 * 60 * 1000;
const STATUS_CACHE_MAX_ENTRIES = 16;
/**
 * A failure is held briefly instead of being retried by the next request: the
 * timestamp read shares a pool of two connections with the rest of the page,
 * so a read that fails slowly must not be re-entered request after request.
 */
const STATUS_CACHE_FAILURE_TTL_MS = 30 * 1000;

const corpusStatus = createTtlResultCache({
  load: loadCaseLawCorpusSnapshot,
  // Source policy is an input to the answer, so a revocation changes the key
  // instead of waiting out the window; sorted because the set has no order.
  key: ({ country, excludedSourceIds, populationVersion }: CorpusStatusLoad) =>
    `${populationVersion ?? ""}:${country}:${excludedSourceIds.toSorted().join(",")}`,
  ttlMs: STATUS_CACHE_TTL_MS,
  failureTtlMs: STATUS_CACHE_FAILURE_TTL_MS,
  maxEntries: STATUS_CACHE_MAX_ENTRIES,
});

const EMPTY_STATUS: CaseLawCorpusStatus = {
  countsFreshness: { status: "unavailable" },
  decisions: 0,
  updatedAt: null,
  health: CASE_LAW_COVERAGE_HEALTH.UNKNOWN,
  latestSourceSyncAt: null,
  sourcesBehind: 0,
  ingestionRun: null,
  sources: [],
};

/** No count is stated while the seed is pending; the state says why. */
const BUILDING_STATUS: CaseLawCorpusStatus = {
  ...EMPTY_STATUS,
  countsFreshness: { status: "building" },
};

/** The status is a hint beside the box, not the page: degrade to "unknown". */
const unavailableCorpusStatus = (error: unknown): CaseLawCorpusStatus => {
  if (isCaseLawPopulationBuilding(error)) {
    logger.info("case_law.corpus_status.building");
    return BUILDING_STATUS;
  }
  logger.warn("case_law.corpus_status.unavailable", {
    "error.type": errorTag(error),
  });
  return EMPTY_STATUS;
};

export const readCaseLawCorpusStatusHandler = async (
  { country, sourceHealth }: ReadCaseLawCorpusStatusQuery,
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
  if (publicCountry === null) {
    return status(404, { message: "Not Found" });
  }
  // Read ahead of the cache: source policy is an input to the answer, so a
  // revocation changes the key rather than waiting out the window.
  const excludedSourceIds =
    await readNonRedistributableCaseLawSourceIds(caseLawDb);
  if (Result.isError(excludedSourceIds)) {
    return unavailableCorpusStatus(excludedSourceIds.error);
  }

  const facets = await readBrowseFacetsUnderPolicy({
    caseLawDb,
    country: publicCountry,
    excludedSourceIds: excludedSourceIds.value,
  });
  if (Result.isError(facets)) {
    return unavailableCorpusStatus(facets.error);
  }
  const result = await corpusStatus({
    country: publicCountry,
    excludedSourceIds: excludedSourceIds.value,
    populationVersion: populationCountsCacheVersion(
      facets.value.countsFreshness ??
        panic("Maintained facets returned no population freshness"),
    ),
    readFacets: async () => await Promise.resolve(facets),
    readUpdatedAt: async (read) =>
      await caseLawDb(
        async (tx) => await readCaseLawCorpusStatusQuery(tx, read),
      ),
    readSources: async () =>
      await caseLawDb(
        async (tx) =>
          await readCaseLawSourceHealthQuery(tx, excludedSourceIds.value),
      ),
  });
  if (Result.isError(result)) {
    return unavailableCorpusStatus(result.error);
  }

  return caseLawCorpusStatusAt(result.value, new Date(), { sourceHealth });
};
