import { panic, Result, TaggedError } from "better-result";
import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  type CaseLawJurisdiction,
  isCaseLawJurisdiction,
} from "@stll/api-contract/case-law-jurisdictions";
import { isPublicCaseLawCountry } from "@stll/api-contract/case-law-launch-readiness";
import {
  isPrintedCourtJurisdiction,
  readPrintedCourt,
} from "@stll/api-contract/court-identity";
import {
  ADAPTER_MANIFESTS,
  ADAPTER_SCHEDULE,
  type AdapterEdition,
  type AdapterSchedule,
  IMPORT_SOURCE_MANIFESTS,
  type PublisherTotalDeclaration,
} from "@stll/case-law-ingestion-core/adapter-manifest";
import {
  ADAPTER_KEYS,
  CASE_LAW_SOURCE_ROWS_BOUND,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import { maxOf, minOf } from "@stll/collections";
import { classifyFailure } from "@stll/errors";

import { caseLawSources } from "@/api/db/schema";
import type { SourceTotalOrigin } from "@/api/db/schema";
import {
  type CaseLawSourceArrivals,
  readCaseLawArrivalsQuery,
} from "@/api/handlers/case-law/decisions/coverage-arrivals";
import {
  type CaseLawCountryCompleteness,
  caseLawCountryCompleteness,
  caseLawCountryFreshness,
  type CaseLawIngestionRun,
  caseLawIngestionRun,
  caseLawPublishedTotalReadOf,
  type CaseLawSourceCompleteness,
  caseLawSourceCompleteness,
  type CaseLawSourceHealth,
  caseLawSourceHealth,
  countIsStale,
  expireStoredComparison,
  timedSourceHealth,
} from "@/api/handlers/case-law/decisions/coverage-health";
import {
  type CaseLawKnownGaps,
  readCaseLawCoverageYearsQuery,
  sourceReconciliationOf,
} from "@/api/handlers/case-law/decisions/coverage-years";
import {
  type CaseLawCourtStatusRow,
  caseLawCourtStatusRows,
  readCaseLawCourtActivityQuery,
} from "@/api/handlers/case-law/decisions/status-courts";
import {
  type SourceFailureRuns,
  sourceFailureRunsOf,
} from "@/api/handlers/case-law/ingestion/adapter-park";
import { coverageSnapshotSchema } from "@/api/handlers/case-law/public-response-schemas";
import type { SafeId } from "@/api/lib/branded-types";
import type {
  CaseLawPublicReadDb,
  CaseLawPublicReadTransaction,
} from "@/api/lib/case-law-public-read-db";
import {
  currentCensusSourceScopes,
  readCompletenessCensusQuery,
  unmeasuredSourceCensus,
} from "@/api/lib/case-law/completeness-census";
import { censusCapabilityFor } from "@/api/lib/case-law/completeness-census-capabilities";
import {
  countryCensusVerdict,
  publisherCensusOf,
} from "@/api/lib/case-law/completeness-census-contract";
import type {
  PublisherCensus,
  SourceCensus,
} from "@/api/lib/case-law/completeness-census-contract";
import {
  type CaseLawCoverageFreshness,
  caseLawCoverageFreshness,
} from "@/api/lib/case-law/coverage-freshness";
import {
  type CaseLawCoveragePart,
  orderedCoverageParts,
} from "@/api/lib/case-law/coverage-parts";
import {
  CASE_LAW_COMPLETENESS_REASON,
  CASE_LAW_COVERAGE_HEALTH,
  type CaseLawCountryHealth,
  caseLawSourceHealthSchema,
} from "@/api/lib/case-law/coverage-verdict-contract";
import {
  type PopulationCountsFreshness,
  populationCountsFreshness,
  readCaseLawPopulationFreshness,
} from "@/api/lib/case-law/population-count-freshness";
import { caseLawPopulationRows } from "@/api/lib/case-law/population-counts";
import {
  readProvisionPendingCounts,
  unavailableProvisionPendingCounts,
} from "@/api/lib/case-law/provision-pending";
import { loadPublicCourtWeightsWithin } from "@/api/lib/case-law/public-case-law-config";
import { PUBLICATION_COVERAGE_BASIS } from "@/api/lib/case-law/publication-coverage-contract";
import {
  PUBLICATION_OPEN_MARKERS,
  publicationRangeLabel,
} from "@/api/lib/case-law/publication-ranges";
import { redistributableCaseLawSource } from "@/api/lib/case-law/redistribution";
import { withExecutorSavepoint } from "@/api/lib/db/aggregate-lock";
import { executedRows } from "@/api/lib/db/executed-rows";
import { readPgFtsBrowseFacets } from "@/api/lib/legal-search/pg-fts-browse-facets";
import {
  createUnrecognizedSourceReporter,
  SOURCE_REPORT_FEATURE,
  sourceRegistryMembership,
} from "@/api/lib/legal-search/source-registry-membership";
import type { LegalBrowseFacets } from "@/api/lib/legal-search/types";
import { LIMITS } from "@/api/lib/limits";
import { failureSink } from "@/api/lib/observability/failure";
import { logger } from "@/api/lib/observability/logger";
import { observeFailure } from "@/api/lib/observability/observe-failure";
import { isPgError, PG_ERROR } from "@/api/lib/pg-error";
import type { PublicLawReadOptions } from "@/api/lib/public-law-read-db";
import {
  definePublicLawSharedQuery,
  PUBLIC_LAW_SHARED_QUERY,
} from "@/api/lib/public-law-shared-query";
import { projectResponseText } from "@/api/lib/search/project-response-text";
import { typedPgArray } from "@/api/lib/search/sql";
import { isRecord, isUnknownArray } from "@/api/lib/type-guards";

/**
 * How much case law the corpus holds, per country and per source, and whether
 * each is being kept up.
 *
 * Deliberately not country-scoped: the page's job is the whole picture in one
 * round trip, and a country a reader has to already know the code of is not a
 * picture. That also puts this read outside the per-country admission boundary
 * the other public case-law reads carry, so admission appears here as a
 * property of each country rather than as a 404 — a country the public search
 * does not answer for is reported `in-preparation`, with stored numbers,
 * rather than hidden.
 *
 * Two populations of number appear, and they are never added together:
 *
 * - `searchable` is the published population eligible for public search,
 *   counted independently of the provider. Only an admitted country has one.
 * - `stored`, counted from the corpus itself, is what is held, including the
 *   identities a publisher listed whose document has not arrived. It is what
 *   the publisher's own total describes, so it is the completeness numerator.
 */

/** Whether a country's decisions can be searched publicly yet. */
export const CASE_LAW_COVERAGE_AVAILABILITY = {
  /** Admitted: the numbers describe the published, policy-eligible population. */
  SEARCHABLE: "searchable",
  /** Ingested, not yet admitted: the numbers are what the corpus stores. */
  IN_PREPARATION: "in-preparation",
} as const;

type CoverageCourt = { court: string | null; decisions: number };
type CoverageOmittedCourts = { courts: number; decisions: number };

/** One court feed, as a public page may describe it. */
type CaseLawCoverageSource = {
  /**
   * The adapter's key, which is also its name in the open-source registry.
   * It identifies the feed without exposing the source row's own id.
   */
  adapterKey: string;
  /** The publisher as it names itself, in its own language; never translated. */
  name: string;
  /** Where the publisher offers it, for attribution. */
  publicHomeUrl: string;
  health: CaseLawSourceHealth;
  /**
   * What the publisher can still add: `live`, or one fixed `snapshot` and the
   * day it was taken, which is how current such a source can ever be.
   */
  edition: AdapterEdition;
  /**
   * When the publisher last answered a sync, ISO 8601; null before the first
   * answer. A run that asked nothing, or whose requests all failed, leaves it.
   */
  lastSyncAt: string | null;
  /** Exact decision-year bounds for decisions held from this source. */
  decisionYearFrom: number | null;
  decisionYearTo: number | null;
  /** Publisher-listed decisions whose text has not arrived. */
  pendingTextCount: number;
  /**
   * Everything the corpus holds for this source, as the ingestion side last
   * counted it; null before the first count, never a zero standing in for one.
   */
  storedDecisions: number | null;
  storedAsOf?: string | null | undefined;
  /** Published decisions, partitioned by deciding court in the same snapshot. */
  publishedDecisions: number;
  courts: readonly CoverageCourt[];
  /**
   * Decisions whose court was not stated (blank stored court, or a Czech/Slovak
   * stored name not recognized by the court directory), kept apart from named
   * courts and from any cap truncation.
   */
  courtNotStatedDecisions?: number | undefined;
  /** Named courts beyond `LIMITS.caseLawCoverageSourceCourtsMax`, never silent. */
  courtsOmitted?: CoverageOmittedCourts | undefined;
  /** Reconciled slice-ledger completeness by calendar year. */
  knownGaps: CaseLawKnownGaps;
  publisherCensus: PublisherCensus;
  completeness: CaseLawSourceCompleteness;
  /**
   * Decisions published for this source in the last seven days; null when
   * the week's read did not answer. A zero there would be a claim the corpus
   * never made.
   */
  addedLastWeek: number | null;
};

type CaseLawCoverageCountryBase = {
  /** ISO 3166-1 alpha-3, or `EU` for the Court of Justice. */
  country: CaseLawJurisdiction;
  health: CaseLawCountryHealth;
  /** When the country's case law was last updated (`CaseLawCountryFreshness`). */
  latestSourceSyncAt: string | null;
  /** Sources expected to update that are not current. */
  sourcesBehind: number;
  /**
   * Everything the corpus holds for the country, listing-only rows included,
   * summed from what the ingestion side counted per source. `asOf` is the
   * oldest of those counts: the sum is only as current as its stalest part.
   */
  stored: { decisions: number; asOf: string | null };
  /** The sources' week summed; null as soon as one of them is unknown. */
  addedLastWeek: number | null;
  completeness: CaseLawCountryCompleteness;
  sources: readonly CaseLawCoverageSource[];
  /**
   * The parts of this country's figures the refresh could not read; empty
   * when every figure was read. Each one left its figures in their own
   * unknown state rather than a zero.
   */
  unreadParts: readonly CaseLawCoveragePart[];
  censusVerdict: SourceCensus["verdict"];
};

type CaseLawCoverageCountry =
  | (CaseLawCoverageCountryBase & {
      availability: typeof CASE_LAW_COVERAGE_AVAILABILITY.SEARCHABLE;
      /** Published decisions eligible for search under the live source policy. */
      searchable: number;
      /** Earliest and latest held decision year; null when empty. */
      decisionYearFrom: number | null;
      decisionYearTo: number | null;
      /**
       * The country's courts, apex tiers named and the rest grouped; null
       * when the breakdown could not be read. An empty list means the index
       * names no court, which is a different fact.
       */
      courts: readonly CaseLawCourtStatusRow[] | null;
    })
  | (CaseLawCoverageCountryBase & {
      availability: typeof CASE_LAW_COVERAGE_AVAILABILITY.IN_PREPARATION;
    });

type CaseLawCoverage = {
  /** ISO 8601 instant the figures were computed. */
  generatedAt: string;
  /** Whether ingestion is reaching the sources at all, stated once. */
  ingestionRun: CaseLawIngestionRun;
  /** Every part some country's figures are missing; empty for a full answer. */
  unreadParts: readonly CaseLawCoveragePart[];
  /**
   * The two populations, kept apart. Summing them would count a searchable
   * decision twice and imply that an in-preparation country can be searched.
   */
  totals: {
    addedLastWeek: number | null;
    searchable: number | null;
    stored: CaseLawCoverageCountryBase["stored"];
  };
  countries: readonly CaseLawCoverageCountry[];
};

const provisionStatusReadFailure = failureSink({
  event: "case_law.coverage.provision_status_unavailable",
  expected: [],
});

const publisherCensusReadFailure = failureSink({
  event: "case_law.coverage.publisher_census_unavailable",
  expected: [],
});

const sliceCompletenessReadFailure = failureSink({
  event: "case_law.coverage.slice_completeness_unavailable",
  expected: [],
});

// Every part the page answers without is observed with the error that cost it,
// so the record carries the cause chain and the SQLSTATE rather than the
// wrapper's tag alone.
const arrivalsReadFailure = failureSink({
  event: "case_law.coverage.arrivals_unavailable",
  expected: [],
});

const facetsReadFailure = failureSink({
  event: "case_law.coverage.facets_unavailable",
  expected: [],
});

const courtsReadFailure = failureSink({
  event: "case_law.coverage.courts_unavailable",
  expected: [],
});

const coverageReadFailure = failureSink({
  event: "case_law.coverage.unavailable",
  expected: [],
});

class CoverageError extends TaggedError("CoverageError")<{
  message: string;
  cause?: unknown;
}> {}

/**
 * The breakdown's own statement is bounded so a cold index degrades the page
 * instead of stalling it; that bound ending is the designed outcome, graded
 * as a public read's timeout rather than a defect. The cause is read, not the
 * error: evidence is memoized on first read, so the error is classified
 * before anything reads it.
 */
const observeCourtsReadFailure = (error: CoverageError, country: string) => {
  if (isPgError(error.cause, PG_ERROR.QUERY_CANCELED)) {
    classifyFailure(error, "public_read_timeout");
  }
  observeFailure(error, {
    sink: courtsReadFailure,
    ctx: { jurisdiction: country },
  });
};

/**
 * Each source's attempts as the public coverage read may state them: when
 * each source last recorded a cycle, and the
 * failure runs a source's latest attempt ends. The error text stays
 * operator-only.
 */
export type CoverageSourceAttempts = {
  /** A source's latest event, by source id; absent when it has none. */
  lastAttempts: Partial<Record<string, string>>;
  failureRuns: Partial<
    Record<
      string,
      {
        failedCycles: number;
        failingSince: string;
        parkCycles: number;
        parkStartedAt: string | null;
        lastAt: string;
      }
    >
  >;
  /**
   * Each source's publisher-total read times, by source id; absent when it
   * has none. Staged here until a later release grants the two columns to
   * the public reader and this read selects them directly.
   */
  publisherReads: Partial<
    Record<string, { readAt: string | null; unreadableSince: string | null }>
  >;
};

/** Uncorrelated, so it runs once for the statement it is selected in. */
export const coverageSourceAttempts = sql<CoverageSourceAttempts>`(SELECT public.read_case_law_coverage_source_attempts())`;

export const coverageAttemptTimeOf = (
  attempts: CoverageSourceAttempts,
  sourceId: SafeId<"caseLawSource">,
): Date | null => {
  const lastAttempt = attempts.lastAttempts[sourceId];
  return lastAttempt === undefined ? null : new Date(lastAttempt);
};

/** Only standing attempts show that scheduled ingestion is running. */
export const latestCoverageAttemptAt = (
  sources: readonly { adapterKey: string; lastAttemptAt: Date | null }[],
): Date | null => {
  let latest: Date | null = null;
  for (const { adapterKey, lastAttemptAt } of sources) {
    if (
      MANIFEST_BY_ADAPTER_KEY.get(adapterKey)?.schedule !==
      ADAPTER_SCHEDULE.STANDING
    ) {
      continue;
    }
    if (lastAttemptAt !== null && (latest === null || lastAttemptAt > latest)) {
      latest = lastAttemptAt;
    }
  }
  return latest;
};

/** A source's publisher-total read times, as the row columns would state them. */
const coveragePublisherReadOf = (
  attempts: CoverageSourceAttempts,
  sourceId: SafeId<"caseLawSource">,
): {
  reportedTotalReadAt: Date | null;
  reportedTotalUnreadableSince: Date | null;
} => {
  const read = attempts.publisherReads[sourceId];
  const readAt = read?.readAt ?? null;
  const unreadableSince = read?.unreadableSince ?? null;
  return {
    reportedTotalReadAt: readAt === null ? null : new Date(readAt),
    reportedTotalUnreadableSince:
      unreadableSince === null ? null : new Date(unreadableSince),
  };
};

export const coverageFailureRunOf = (
  attempts: CoverageSourceAttempts,
  sourceId: SafeId<"caseLawSource">,
): SourceFailureRuns | null => {
  const run = attempts.failureRuns[sourceId];
  return run === undefined ? null : sourceFailureRunsOf(run);
};

/**
 * The adapter registry keyed the way a source row names it. A row whose key
 * has no manifest is history the registry no longer knows about, which the
 * loader reports rather than placing in a country it guessed.
 */
const MANIFEST_BY_ADAPTER_KEY: ReadonlyMap<
  string,
  (typeof ADAPTER_MANIFESTS)[keyof typeof ADAPTER_MANIFESTS]
> = new Map(
  Object.values(ADAPTER_MANIFESTS).map((manifest) => [manifest.key, manifest]),
);

/**
 * The country a source row belongs to, from its adapter's manifest; null for
 * a key the registry does not know. The coverage page and the corpus status
 * both place sources through this, so they judge a country by the same set.
 */
const caseLawSourceJurisdiction = (
  adapterKey: string,
): CaseLawJurisdiction | null => {
  const country = MANIFEST_BY_ADAPTER_KEY.get(adapterKey)?.country;
  return country !== undefined && isCaseLawJurisdiction(country)
    ? country
    : null;
};

/**
 * Where a source row sits on the public pages, and what it states about
 * itself there. A crawl adapter takes its country and edition from its
 * manifest. A bulk import takes its country from its manifest and its edition
 * from the snapshot its last completed run read; until a run completes it has
 * no edition to state and is not placed. A key neither registry knows cannot
 * be placed at all. The coverage page and the corpus status both place
 * sources through this, so they judge a country by the same set.
 */
export type CaseLawSourcePlacement =
  | {
      type: "placed";
      country: CaseLawJurisdiction;
      edition: AdapterEdition;
      /** How the adapter's cycles are started. */
      schedule: AdapterSchedule;
      /** What the manifest declares the publisher's total counts, and how. */
      publisherTotal: PublisherTotalDeclaration;
      publisher: string;
      publicHomeUrl: string;
    }
  | { type: "import-pending" }
  | { type: "unregistered" };

export const caseLawSourcePlacement = ({
  adapterKey,
  importSnapshotDate,
}: {
  adapterKey: string;
  importSnapshotDate: string | null;
}): CaseLawSourcePlacement => {
  const membership = sourceRegistryMembership(adapterKey);
  if (membership.type === "import") {
    const manifest = IMPORT_SOURCE_MANIFESTS[membership.importKey];
    if (!isCaseLawJurisdiction(manifest.country)) {
      return { type: "unregistered" };
    }
    return importSnapshotDate === null
      ? { type: "import-pending" }
      : {
          type: "placed",
          country: manifest.country,
          edition: { type: "snapshot", snapshotDate: importSnapshotDate },
          schedule: manifest.schedule,
          // A bulk import states no total of its own.
          publisherTotal: { type: "none" },
          publisher: manifest.publisher,
          publicHomeUrl: manifest.publicHomeUrl,
        };
  }
  const manifest = MANIFEST_BY_ADAPTER_KEY.get(adapterKey);
  const country = caseLawSourceJurisdiction(adapterKey);
  return manifest === undefined || country === null
    ? { type: "unregistered" }
    : {
        type: "placed",
        country,
        edition: manifest.edition,
        schedule: manifest.schedule,
        publisherTotal: manifest.publisherTotal,
        publisher: manifest.publisher,
        publicHomeUrl: manifest.publicHomeUrl,
      };
};

type CaseLawCoverageSourceRow = {
  id: SafeId<"caseLawSource">;
  adapterKey: string;
  enabled: boolean;
  lastSyncAt: Date | null;
  importSnapshotDate: string | null;
  reportedTotal: number | null;
  reportedTotalAsOf: Date | null;
  reportedTotalOrigin: SourceTotalOrigin | null;
  reportedTotalReadAt: Date | null;
  reportedTotalUnreadableSince: Date | null;
  storedTotal: number | null;
  storedTotalAsOf: Date | null;
  decisionYearFrom: number | null;
  decisionYearTo: number | null;
  pendingTextCount: number;
  courts: readonly CoverageCourt[];
  courtNotStatedDecisions?: number | undefined;
  courtsOmitted?: CoverageOmittedCourts | undefined;
  publishedDecisions: number;
  failureRun: SourceFailureRuns | null;
  /** When this source last recorded a cycle, whatever its outcome. */
  lastAttemptAt: Date | null;
};

type CoverageSourceCourtCounts = {
  courts: CoverageCourt[];
  publishedDecisions: number;
  courtNotStatedDecisions: number;
  omittedCourts: number;
  omittedDecisions: number;
};

/**
 * Separate named courts from decisions without a stated court. For Czechia and
 * Slovakia, stored court names unknown to `readPrintedCourt` are folded into
 * `courtNotStatedDecisions` rather than emitted as courts; other jurisdictions
 * keep their stored court names.
 */
export const partitionCoverageSourceCourts = (
  country: CaseLawJurisdiction,
  source: Pick<
    CaseLawCoverageSource,
    "courts" | "courtNotStatedDecisions" | "courtsOmitted"
  >,
): {
  courts: CoverageCourt[];
  courtNotStatedDecisions: number;
  courtsOmitted?: CoverageOmittedCourts | undefined;
} => {
  const checkDirectory = isPrintedCourtJurisdiction(country);
  const courts: CoverageCourt[] = [];
  let courtNotStatedDecisions = source.courtNotStatedDecisions ?? 0;
  for (const row of source.courts) {
    if (
      row.court === null ||
      (checkDirectory && readPrintedCourt(country, row.court).type !== "court")
    ) {
      courtNotStatedDecisions += row.decisions;
    } else {
      courts.push({ court: row.court, decisions: row.decisions });
    }
  }
  return {
    courts,
    courtNotStatedDecisions,
    ...(source.courtsOmitted === undefined
      ? {}
      : { courtsOmitted: source.courtsOmitted }),
  };
};

const compareCoverageCourts = (
  left: CoverageCourt,
  right: CoverageCourt,
): number => {
  if (right.decisions !== left.decisions) {
    return right.decisions - left.decisions;
  }
  if (left.court === null) {
    return 1;
  }
  if (right.court === null) {
    return -1;
  }
  return left.court < right.court ? -1 : Number(left.court > right.court);
};

/**
 * Legacy top-`caseLawFacetLimit` bucketing for unrequested countries and v2
 * storage compatibility with older readers (`maxLength = caseLawFacetLimit + 1`).
 */
export const bucketCoverageCourts = (
  courts: readonly CoverageCourt[],
  courtNotStatedDecisions = 0,
  courtsOmitted?: CoverageOmittedCourts,
): CoverageCourt[] => {
  const named: { court: string; decisions: number }[] = [];
  let remainder = courtNotStatedDecisions + (courtsOmitted?.decisions ?? 0);
  for (const row of courts) {
    if (row.court === null) {
      remainder += row.decisions;
    } else {
      named.push({ court: row.court, decisions: row.decisions });
    }
  }
  named.sort(compareCoverageCourts);
  const kept: CoverageCourt[] = named.slice(0, LIMITS.caseLawFacetLimit);
  for (const row of named.slice(LIMITS.caseLawFacetLimit)) {
    remainder += row.decisions;
  }
  if (remainder > 0) {
    kept.push({ court: null, decisions: remainder });
  }
  return kept.toSorted(compareCoverageCourts);
};

/**
 * Every redistributable court feed, with the freshness and completeness
 * bookkeeping a public page may state.
 *
 * The cursor, the lease, the observation orders and the source's own
 * configuration are not selected: they are the ingestion service's state, and
 * nothing a reader of the corpus needs. The redistribution gate is applied
 * here rather than per number, so a withheld source contributes to nothing.
 */
export const readCaseLawCoverageSourcesQuery = definePublicLawSharedQuery(
  PUBLIC_LAW_SHARED_QUERY.caseLawCoverageSources,
  async (
    tx: CaseLawPublicReadTransaction,
    excludedSourceIds: readonly string[],
  ) => {
    const population = caseLawPopulationRows(tx, excludedSourceIds);
    const sources = await tx
      .select({
        countsFreshness: populationCountsFreshness,
        id: caseLawSources.id,
        adapterKey: caseLawSources.adapterKey,
        enabled: caseLawSources.enabled,
        lastSyncAt: caseLawSources.lastSyncAt,
        importSnapshotDate: caseLawSources.importSnapshotDate,
        reportedTotal: caseLawSources.reportedTotal,
        reportedTotalAsOf: caseLawSources.reportedTotalAsOf,
        reportedTotalOrigin: caseLawSources.reportedTotalOrigin,
        attempts: coverageSourceAttempts,
        storedTotal: caseLawSources.storedTotal,
        storedTotalAsOf: caseLawSources.storedTotalAsOf,
        courtCounts: sql<CoverageSourceCourtCounts>`(
          WITH population AS (
            SELECT court, decisions FROM jsonb_to_recordset(coalesce(
              jsonb_agg(jsonb_build_object(
                'court', ${population.value},
                'decisions', ${population.total}
              )) FILTER (WHERE ${population.kind} = 'court'),
              '[]'::jsonb
            )) AS counts(court text, decisions integer)
          ), normalized AS (
            SELECT nullif(btrim(court), '') AS court, decisions FROM population
          ), grouped AS (
            SELECT court, sum(decisions)::integer AS decisions
            FROM normalized GROUP BY court
          ), named AS (
            SELECT court, decisions,
              row_number() OVER (ORDER BY decisions DESC, court ASC) AS position
            FROM grouped
            WHERE court IS NOT NULL
          ), kept AS (
            SELECT court, decisions
            FROM named
            WHERE position <= ${LIMITS.caseLawCoverageSourceCourtsMax}
          ), omitted AS (
            SELECT count(*)::integer AS courts,
              coalesce(sum(decisions), 0)::integer AS decisions
            FROM named
            WHERE position > ${LIMITS.caseLawCoverageSourceCourtsMax}
          )
          SELECT jsonb_build_object(
            'courts', coalesce((
              SELECT jsonb_agg(jsonb_build_object('court', court, 'decisions', decisions)
                ORDER BY decisions DESC, court ASC)
              FROM kept
            ), '[]'::jsonb),
            'publishedDecisions', coalesce((SELECT sum(decisions)::integer FROM grouped), 0),
            'courtNotStatedDecisions', coalesce((SELECT decisions FROM grouped WHERE court IS NULL), 0),
            'omittedCourts', (SELECT courts FROM omitted),
            'omittedDecisions', (SELECT decisions FROM omitted)
          )
        )`,
        pendingTextCount: sql<number>`coalesce(sum(${population.total})
          FILTER (WHERE ${population.kind} = 'pending-text'), 0)::integer`,
        decisionYearFrom: sql<number | null>`min(${population.value}::integer)
          FILTER (WHERE ${population.kind} = 'coverage-year')`,
        decisionYearTo: sql<number | null>`max(${population.value}::integer)
          FILTER (WHERE ${population.kind} = 'coverage-year')`,
      })
      .from(caseLawSources)
      .leftJoin(population, eq(population.sourceId, caseLawSources.id))
      .where(
        sql`${redistributableCaseLawSource}
          AND ${caseLawSources.id} <> ALL(${typedPgArray(excludedSourceIds, "uuid")})
          AND (SELECT public.assert_case_law_population_ready())`,
      )
      .groupBy(caseLawSources.id)
      .orderBy(caseLawSources.adapterKey)
      .limit(CASE_LAW_SOURCE_ROWS_BOUND);
    return sources.map(({ attempts, courtCounts, ...source }) => ({
      ...source,
      courts: courtCounts.courts,
      publishedDecisions: courtCounts.publishedDecisions,
      courtNotStatedDecisions: courtCounts.courtNotStatedDecisions,
      ...(courtCounts.omittedCourts > 0
        ? {
            courtsOmitted: {
              courts: courtCounts.omittedCourts,
              decisions: courtCounts.omittedDecisions,
            },
          }
        : {}),
      failureRun: coverageFailureRunOf(attempts, source.id),
      lastAttemptAt: coverageAttemptTimeOf(attempts, source.id),
      ...coveragePublisherReadOf(attempts, source.id),
    }));
  },
);

/** The slice ledger read failed: unknown for every source, never "no gaps". */
const UNREAD_YEAR_COMPLETENESS = {
  type: "not_reconciled",
  reason: "Slice completeness could not be read.",
} as const satisfies CaseLawKnownGaps;

/** The ledger answered but holds no reconciled slices for the source. */
const NO_YEAR_COMPLETENESS = {
  type: "not_reconciled",
  reason: "The source has no slice completeness result.",
} as const satisfies CaseLawKnownGaps;

/** A source the week's read did not answer for: unknown, never zero. */
const UNKNOWN_ARRIVALS = {
  addedLastWeek: null,
} as const satisfies Pick<CaseLawCoverageSource, "addedLastWeek">;

/**
 * A sum that is unknown as soon as one term is: adding the known terms and
 * printing the result would understate the week by exactly the sources that
 * did not answer, with nothing on the page to say so.
 */
const sumOfKnown = (terms: readonly (number | null)[]): number | null => {
  let total = 0;
  for (const term of terms) {
    if (term === null) {
      return null;
    }
    total += term;
  }
  return total;
};

const searchableCoverageTotals = (
  countries: readonly CaseLawCoverageCountry[],
) => {
  // Admission determines who contributes; a failed facet read has no observed country count.
  const searchable = countries
    .filter(({ country }) => isPublicCaseLawCountry(country))
    .map((country) =>
      country.availability === CASE_LAW_COVERAGE_AVAILABILITY.SEARCHABLE
        ? country
        : null,
    );
  return {
    searchable: sumOfKnown(
      searchable.map((country) => country?.searchable ?? null),
    ),
    addedLastWeek: sumOfKnown(
      searchable.map((country) => country?.addedLastWeek ?? null),
    ),
  };
};

export type { CaseLawCoveragePart };

type CompletenessSources = readonly Pick<
  CaseLawCoverageSourceRow,
  "id" | "adapterKey"
>[];
type CoverageLoadOptions = {
  excludedSourceIds: readonly SafeId<"caseLawSource">[];
  /**
   * Called by every branch that answers without a part it could not read.
   * The page still answers, and names the part on each country it touches.
   */
  onPartialFailure: (part: CaseLawCoveragePart) => void;
  now: Date;
  readSources: () => Promise<CaseLawCoverageSourceRow[]>;
  readCompleteness: ReturnType<typeof createCoverageCompletenessReader>;
  /** Unavailable when the read failed as a whole, so no source gets a number. */
  readArrivals: (
    sourceIds: readonly SafeId<"caseLawSource">[],
  ) => Promise<
    ReadonlyMap<string, CaseLawSourceArrivals> | { status: "unavailable" }
  >;
  readFacets: (
    country: string,
  ) => Promise<Result<LegalBrowseFacets, { message: string }>>;
  readCourts: (options: {
    country: string;
    buckets: LegalBrowseFacets["court"];
    /** The country's searchable count, which the rows are made to sum to. */
    total: number;
  }) => Promise<readonly CaseLawCourtStatusRow[]>;
};

/** Explicit sentinel when an optional coverage read failed as a whole. */
const CASE_LAW_ARRIVALS_UNAVAILABLE = { status: "unavailable" } as const;

/** A read whose unavailable sentinel means it failed; reported as it is read. */
const reportingUnavailable = async <Value extends object>(
  read: () => Promise<Value | { status: "unavailable" }>,
  onUnavailable: () => void,
): Promise<Value | null> => {
  const value = await read();
  if ("status" in value) {
    onUnavailable();
    return null;
  }
  return value;
};

const coverageError = (fallback: string) => (cause: unknown) =>
  new CoverageError({
    message: cause instanceof Error ? cause.message : fallback,
    cause,
  });

const publisherCensusForSource = (
  census: ReadonlyMap<string, SourceCensus>,
  source: Pick<CaseLawCoverageSourceRow, "id" | "adapterKey">,
  knownGaps: CaseLawKnownGaps,
) => {
  const measurement =
    census.get(String(source.id)) ?? unmeasuredSourceCensus(source.adapterKey);
  const publicationProofIncomplete =
    source.adapterKey === ADAPTER_KEYS.CZ_US &&
    (knownGaps.type !== "reconciled" ||
      Object.values(PUBLICATION_OPEN_MARKERS).some(({ yearField }) =>
        knownGaps.years.some((year) =>
          yearField === "incompleteRechecks"
            ? (year.incompleteRechecks?.length ?? 0) > 0
            : year.type === "unlisted" && (year[yearField] ?? 0) > 0,
        ),
      ));
  return publisherCensusOf(
    publicationProofIncomplete
      ? { ...measurement, verdict: "unmeasured" }
      : measurement,
  );
};

const coverageCountryCensus = (
  country: CaseLawJurisdiction,
  sources: readonly CaseLawCoverageSource[],
) =>
  countryCensusVerdict(
    Object.values(ADAPTER_KEYS)
      .filter((key) => caseLawSourceJurisdiction(key) === country)
      .map(
        (key) =>
          sources.find(({ adapterKey }) => adapterKey === key)?.publisherCensus
            .measurement ?? unmeasuredSourceCensus(key),
      ),
  );
/** The earliest and latest decision year over the sources that state both. */
const decisionYearRange = (
  sources: readonly Pick<
    CaseLawCoverageSource,
    "decisionYearFrom" | "decisionYearTo"
  >[],
): { from: number | null; to: number | null } => {
  const bounded = sources.flatMap(({ decisionYearFrom, decisionYearTo }) =>
    decisionYearFrom === null || decisionYearTo === null
      ? []
      : [{ from: decisionYearFrom, to: decisionYearTo }],
  );
  return bounded.length === 0
    ? { from: null, to: null }
    : {
        from: minOf(bounded.map(({ from }) => from)),
        to: maxOf(bounded.map(({ to }) => to)),
      };
};

/** A source's freshness and its completeness verdict, both as of `now`. */
const coverageSourceVerdicts = ({
  source,
  edition,
  schedule,
  publisherTotal,
  lastEventAt,
  knownGaps,
  now,
}: {
  source: CaseLawCoverageSourceRow;
  edition: AdapterEdition;
  schedule: AdapterSchedule;
  publisherTotal: PublisherTotalDeclaration;
  lastEventAt: Date | null;
  knownGaps: CaseLawKnownGaps;
  now: Date;
}) => {
  const health = caseLawSourceHealth({
    edition,
    schedule,
    enabled: source.enabled,
    failureRun: source.failureRun,
    lastAttemptAt: source.lastAttemptAt,
    lastEventAt,
    lastSyncAt: source.lastSyncAt,
    now,
  });
  return {
    health:
      source.storedTotalAsOf && countIsStale(source.storedTotalAsOf, now)
        ? { ...health, storedCount: "stale" as const }
        : health,
    completeness: caseLawSourceCompleteness({
      edition,
      health,
      publisherTotal,
      reportedTotal: source.reportedTotal,
      reportedTotalAsOf: source.reportedTotalAsOf,
      reportedTotalOrigin: source.reportedTotalOrigin,
      publishedTotalRead: caseLawPublishedTotalReadOf(source),
      storedTotal: source.storedTotal,
      storedTotalAsOf: source.storedTotalAsOf,
      reconciliation: sourceReconciliationOf(knownGaps),
      now,
    }),
  };
};

/**
 * The whole page, assembled from the source catalogue outward.
 *
 * Countries come from the sources that feed them, through the adapter
 * manifest, rather than from a scan of the corpus for country codes: a
 * country nothing ingests into is not a country this page can say anything
 * useful about, and a source whose adapter has been retired is reported
 * rather than silently dropped.
 */
export const loadCaseLawCoverage = async ({
  excludedSourceIds,
  now,
  onPartialFailure,
  readArrivals,
  readCourts,
  readFacets,
  readSources,
  readCompleteness,
}: CoverageLoadOptions): Promise<Result<CaseLawCoverage, CoverageError>> => {
  const sources = await Result.tryPromise({
    try: readSources,
    catch: coverageError("reading the case-law source catalogue failed"),
  });
  if (Result.isError(sources)) {
    return sources;
  }

  const withheld = new Set<string>(excludedSourceIds.map(String));
  const admitted = sources.value.filter(({ id }) => !withheld.has(String(id)));
  const lastEventAt = latestCoverageAttemptAt(admitted);
  // Parts read once for every country: a failure leaves each country without it.
  const sharedUnread = new Set<CaseLawCoveragePart>();
  const unreadEverywhere = (part: CaseLawCoveragePart) => {
    sharedUnread.add(part);
    onPartialFailure(part);
  };
  const arrivals = await reportingUnavailable(
    async () => await readArrivals(admitted.map(({ id }) => id)),
    () => unreadEverywhere("arrivals"),
  );
  // Per-year completeness is a per-source detail: a failed ledger read marks
  // every source not reconciled and the rest of the page still answers.
  const { yearCompleteness, censusRows } = await readCompleteness(
    admitted,
    unreadEverywhere,
  );

  const reportUnrecognizedSource = createUnrecognizedSourceReporter(
    SOURCE_REPORT_FEATURE.coverage,
  );
  const byCountry = new Map<
    CaseLawJurisdiction,
    {
      sources: CaseLawCoverageSource[];
      stored: number;
      storedAsOf: string | null;
    }
  >();

  for (const source of admitted) {
    const placement = caseLawSourcePlacement(source);
    if (placement.type === "import-pending") {
      // A bulk import that has not finished a run has no edition to state
      // yet. It is known, not missing, so it is left off without a report.
      continue;
    }
    if (placement.type === "unregistered") {
      // A row whose key no registry knows cannot be placed at all: the
      // source table carries no country of its own, and the manifest that
      // would supply one is exactly what is missing. Every figure on this
      // page hangs off a country, so the row is left out and reported rather
      // than counted into whichever country happened to be first. The
      // telemetry is the point: a key with no adapter is deployment state
      // someone has to fix, not a corpus fact a reader can act on.
      reportUnrecognizedSource(source.adapterKey);
      continue;
    }
    const { country, edition } = placement;
    const sourceArrivals = arrivals?.get(String(source.id)) ?? UNKNOWN_ARRIVALS;
    const entry = byCountry.get(country) ?? {
      sources: [],
      stored: 0,
      storedAsOf: null,
    };
    const knownGaps = Result.isError(yearCompleteness)
      ? UNREAD_YEAR_COMPLETENESS
      : (yearCompleteness.value.get(String(source.id)) ?? NO_YEAR_COMPLETENESS);
    entry.sources.push({
      adapterKey: source.adapterKey,
      name: placement.publisher,
      publicHomeUrl: placement.publicHomeUrl,
      ...coverageSourceVerdicts({
        source,
        edition,
        schedule: placement.schedule,
        publisherTotal: placement.publisherTotal,
        lastEventAt,
        knownGaps,
        now,
      }),
      edition,
      lastSyncAt: source.lastSyncAt?.toISOString() ?? null,
      decisionYearFrom: source.decisionYearFrom,
      decisionYearTo: source.decisionYearTo,
      pendingTextCount: source.pendingTextCount,
      publisherCensus: publisherCensusForSource(censusRows, source, knownGaps),
      ...partitionCoverageSourceCourts(country, source),
      publishedDecisions: source.publishedDecisions,
      storedDecisions: source.storedTotalAsOf ? source.storedTotal : null,
      storedAsOf: source.storedTotalAsOf?.toISOString() ?? null,
      knownGaps,
      addedLastWeek: sourceArrivals.addedLastWeek,
    });
    // A source nobody has counted contributes nothing to the sum and says so
    // through its own completeness state, rather than adding a zero that
    // would read as "holds nothing".
    if (source.storedTotal !== null && source.storedTotalAsOf !== null) {
      const asOf = source.storedTotalAsOf.toISOString();
      entry.stored += source.storedTotal;
      entry.storedAsOf =
        entry.storedAsOf === null || asOf < entry.storedAsOf
          ? asOf
          : entry.storedAsOf;
    }
    byCountry.set(country, entry);
  }

  const countries: CaseLawCoverageCountry[] = [];
  let storedTotal = 0;
  let storedAsOf: string | null = null;

  // Sorted so the page's order is the payload's order and two requests a
  // minute apart cannot reshuffle the table. Codepoint order rather than the
  // reader's collation: these are ISO codes, not words, and the page orders
  // the rows it renders by what its own locale says about their names.
  for (const [country, entry] of [...byCountry].toSorted(([left], [right]) =>
    left < right ? -1 : Number(left > right),
  )) {
    const base = {
      country,
      ...caseLawCountryFreshness(entry.sources, now),
      stored: { decisions: entry.stored, asOf: entry.storedAsOf },
      addedLastWeek: sumOfKnown(
        entry.sources.map(({ addedLastWeek }) => addedLastWeek),
      ),
      completeness: caseLawCountryCompleteness(
        entry.sources.map(({ completeness }) => completeness),
      ),
      sources: entry.sources,
      unreadParts: orderedCoverageParts(sharedUnread),
      censusVerdict: coverageCountryCensus(country, entry.sources),
    } satisfies CaseLawCoverageCountryBase;
    storedTotal += entry.stored;
    if (
      entry.storedAsOf !== null &&
      (storedAsOf === null || entry.storedAsOf < storedAsOf)
    ) {
      storedAsOf = entry.storedAsOf;
    }

    if (!isPublicCaseLawCountry(country)) {
      countries.push({
        ...base,
        availability: CASE_LAW_COVERAGE_AVAILABILITY.IN_PREPARATION,
      });
      continue;
    }

    const facets = await readFacets(country);
    if (Result.isError(facets)) {
      // An admitted country whose index cannot be read has no searchable
      // number, and zero is not that: the row degrades to what is stored,
      // which is true whatever the index is doing.
      onPartialFailure("facets");
      observeFailure(facets.error, {
        sink: facetsReadFailure,
        ctx: { jurisdiction: country },
      });
      countries.push({
        ...base,
        availability: CASE_LAW_COVERAGE_AVAILABILITY.IN_PREPARATION,
        unreadParts: orderedCoverageParts([...sharedUnread, "facets"]),
      });
      continue;
    }
    const bucket = facets.value.country.find(({ value }) => value === country);
    const searchable = bucket?.count ?? 0;
    const { from, to } = decisionYearRange(entry.sources);
    const courts = await Result.tryPromise({
      try: async () =>
        await readCourts({
          country,
          buckets: facets.value.court.slice(0, LIMITS.caseLawFacetLimit),
          total: searchable,
        }),
      catch: coverageError("reading the per-court breakdown failed"),
    });
    if (Result.isError(courts)) {
      onPartialFailure("courts");
      observeCourtsReadFailure(courts.error, country);
    }
    countries.push({
      ...base,
      availability: CASE_LAW_COVERAGE_AVAILABILITY.SEARCHABLE,
      searchable,
      decisionYearFrom: from,
      decisionYearTo: to,
      courts: Result.isError(courts) ? null : courts.value,
      unreadParts: Result.isError(courts)
        ? orderedCoverageParts([...sharedUnread, "courts"])
        : base.unreadParts,
    });
  }

  return Result.ok({
    generatedAt: now.toISOString(),
    ingestionRun: caseLawIngestionRun({
      lastEventAt,
      now,
    }),
    unreadParts: orderedCoverageParts(
      countries.flatMap(({ unreadParts }) => unreadParts),
    ),
    totals: {
      ...searchableCoverageTotals(countries),
      stored: { decisions: storedTotal, asOf: storedAsOf },
    },
    countries,
  });
};

/** The answer the scheduler computes and stores. */
type CaseLawCoverageSnapshot = CaseLawCoverage & {
  countsFreshness?: PopulationCountsFreshness | undefined;
  provisionProcessing: Awaited<ReturnType<typeof readProvisionPendingCounts>>;
};

type CaseLawCoverageUnavailable = { message: string };

type CaseLawCoverageAnswer =
  CaseLawCoverageSnapshot | CaseLawCoverageUnavailable;

const COVERAGE_UNAVAILABLE = {
  message: "Coverage is unavailable",
} as const satisfies CaseLawCoverageUnavailable;

/** Freeze the legacy verdict at summary time, after computing the headline. */
export const sourceHealthForV2 = (
  health: CaseLawSourceHealth,
  generatedAt: Date,
): Exclude<
  CaseLawSourceHealth,
  { state: typeof CASE_LAW_COVERAGE_HEALTH.ON_REQUEST }
> => {
  if (health.state !== CASE_LAW_COVERAGE_HEALTH.ON_REQUEST) {
    return health;
  }
  const count = health.storedCount ? { storedCount: health.storedCount } : {};
  return health.failure === null
    ? {
        ...timedSourceHealth(
          health.lastSyncAt === null ? null : new Date(health.lastSyncAt),
          generatedAt,
        ),
        ...count,
      }
    : {
        state: CASE_LAW_COVERAGE_HEALTH.FAILING,
        lastSyncAt: health.lastSyncAt,
        ...health.failure,
        ...count,
      };
};

/** Keep the shared summary compatible until all
 * readers of stella_case_law_coverage_summary_v2 understand schedules and full court lists. */
export const coverageForV2 = <T extends CaseLawCoverageSnapshot>({
  countries,
  ...answer
}: T) => {
  const generatedAt = new Date(answer.generatedAt);
  return {
    ...answer,
    countries: countries.map((country) => ({
      ...country,
      sources: country.sources.map((source) => {
        const legacyCourts = bucketCoverageCourts(
          source.courts,
          source.courtNotStatedDecisions,
          source.courtsOmitted,
        );
        const keepAllCourts =
          source.courts.length > LIMITS.caseLawFacetLimit ||
          (source.courtNotStatedDecisions ?? 0) > 0 ||
          source.courtsOmitted !== undefined;
        return {
          ...source,
          health: sourceHealthForV2(source.health, generatedAt),
          courts: legacyCourts,
          ...(keepAllCourts ? { allCourts: source.courts } : {}),
        };
      }),
    })),
  };
};

/**
 * The stored answer as the versioned summary function serves it: refused
 * (null) while it counts a source that is no longer redistributable,
 * otherwise returned with whether it was computed under the redistribution
 * policy now in force. The original function stays for releases still
 * rolling out, which parse its result as the bare answer.
 */
const storedCoverageSchema = v.object({
  answer: coverageSnapshotSchema,
  policyCurrent: v.boolean(),
});

type StoredCaseLawCoverage =
  v.InferOutput<typeof storedCoverageSchema> | CaseLawCoverageUnavailable;

const withCurrentCensusYearBasis = (
  census: unknown,
  adapterKey: string,
): unknown => {
  if (!isRecord(census) || !isRecord(census["measurement"])) {
    return census;
  }
  const measurement = census["measurement"];
  const years = measurement["years"];
  const worstSlices = measurement["worstSlices"];
  const basis = adapterKey === ADAPTER_KEYS.CZ_US ? "publication" : "decision";
  return {
    ...census,
    measurement: {
      ...measurement,
      years: isUnknownArray(years)
        ? years.map((row: unknown) =>
            isRecord(row) && row["basis"] === undefined
              ? { ...row, basis }
              : row,
          )
        : years,
      worstSlices: isUnknownArray(worstSlices)
        ? worstSlices.map((row: unknown) =>
            isRecord(row) && typeof row["slice"] === "string"
              ? {
                  ...row,
                  slice: publicationRangeLabel(row["slice"]),
                  basis: row["basis"] ?? basis,
                }
              : row,
          )
        : worstSlices,
    },
  };
};

const storedHeadlineSourcesSchema = v.array(
  v.object({
    health: caseLawSourceHealthSchema,
    publishedDecisions: v.number(),
  }),
);

/**
 * The headline of a country stored before it carried one, stated by the owner
 * that states it when a summary is built, as of the moment that summary was
 * generated. Sources it cannot read give no headline, so the stored schema
 * refuses the summary rather than serve a guess.
 */
const storedCountryHeadline = (
  sources: unknown,
  generatedAt: unknown,
): Partial<
  Pick<CaseLawCoverageCountryBase, "latestSourceSyncAt" | "sourcesBehind">
> => {
  const parsed = v.safeParse(storedHeadlineSourcesSchema, sources);
  const at = typeof generatedAt === "string" ? new Date(generatedAt) : null;
  if (!parsed.success || at === null || Number.isNaN(at.getTime())) {
    return {};
  }
  const { latestSourceSyncAt, sourcesBehind } = caseLawCountryFreshness(
    parsed.output,
    at,
  );
  return { latestSourceSyncAt, sourcesBehind };
};

/**
 * Preserve other coverage in a stored snapshot while retiring any old
 * decision-year claims for the publication-month pilot.
 */
const withCurrentCoverageBasis = (summary: unknown): unknown => {
  if (!isRecord(summary) || !isRecord(summary["answer"])) {
    return summary;
  }
  const countries = summary["answer"]["countries"];
  if (!isUnknownArray(countries)) {
    return summary;
  }
  const generatedAt = summary["answer"]["generatedAt"];
  return {
    ...summary,
    answer: {
      ...summary["answer"],
      countries: countries.map((country: unknown) => {
        if (!isRecord(country)) {
          return country;
        }
        const sources = country["sources"];
        let updatedSources = sources;
        let retiredYearCoverage = false;
        if (isUnknownArray(sources)) {
          const normalized: unknown[] = [];
          for (const source of sources) {
            if (!isRecord(source) || typeof source["adapterKey"] !== "string") {
              normalized.push(source);
              continue;
            }
            const gaps = source["knownGaps"];
            const census = source["publisherCensus"];
            const measurement = isRecord(census) ? census["measurement"] : null;
            const years = isRecord(measurement) ? measurement["years"] : null;
            const unreadLedger =
              isRecord(gaps) &&
              gaps["type"] === UNREAD_YEAR_COMPLETENESS.type &&
              gaps["reason"] === UNREAD_YEAR_COMPLETENESS.reason;
            const currentCensusWithUnreadLedger =
              unreadLedger &&
              isUnknownArray(years) &&
              years.every(
                (year) => isRecord(year) && year["basis"] === "publication",
              );
            if (
              source["adapterKey"] === ADAPTER_KEYS.CZ_US &&
              !currentCensusWithUnreadLedger &&
              (!isRecord(gaps) || gaps["basis"] !== PUBLICATION_COVERAGE_BASIS)
            ) {
              retiredYearCoverage = true;
              normalized.push({
                ...source,
                knownGaps: unreadLedger
                  ? UNREAD_YEAR_COMPLETENESS
                  : {
                      type: "not_reconciled",
                      reason:
                        "Publication-range coverage has not been measured yet.",
                    },
                publisherCensus: publisherCensusOf(
                  unmeasuredSourceCensus(ADAPTER_KEYS.CZ_US),
                ),
              });
              continue;
            }
            normalized.push({
              ...source,
              publisherCensus:
                census === undefined &&
                censusCapabilityFor(source["adapterKey"]) !== undefined
                  ? publisherCensusOf(
                      unmeasuredSourceCensus(source["adapterKey"]),
                    )
                  : withCurrentCensusYearBasis(census, source["adapterKey"]),
            });
          }
          updatedSources = normalized;
        }
        return {
          ...(country["latestSourceSyncAt"] === undefined
            ? storedCountryHeadline(updatedSources, generatedAt)
            : {}),
          ...country,
          censusVerdict: retiredYearCoverage
            ? "unmeasured"
            : (country["censusVerdict"] ?? "unmeasured"),
          sources: updatedSources,
        };
      }),
    },
  };
};

/**
 * Whether this release reads a stored answer, by the reader's own parse. A
 * refresh replaces one it cannot read with any answer, partial included: an
 * answer stored by an earlier release is never kept over one this release
 * can serve.
 */
export const storedCoverageAnswerReadable = (answer: unknown): boolean =>
  v.safeParse(
    storedCoverageSchema,
    withCurrentCoverageBasis({ answer, policyCurrent: true }),
  ).success;

/** What a reader receives: the stored figures and how fresh they are. */
type CaseLawCoverageResponse =
  | (CaseLawCoverageSnapshot & { freshness: CaseLawCoverageFreshness })
  | CaseLawCoverageUnavailable;

/**
 * One computed answer and whether every part of it was read. `complete` is
 * false as soon as any branch of the computation answered without a part,
 * and for an unavailable answer. A partial answer names its unread parts on
 * each country and may still be stored; an unavailable one never is.
 */
export type CaseLawCoverageComputation = {
  answer: CaseLawCoverageAnswer;
  complete: boolean;
};

/** One bounded snapshot read; policy revocation is enforced inside the SQL function. */
export const readCaseLawCoverageSummaryQuery = definePublicLawSharedQuery(
  PUBLIC_LAW_SHARED_QUERY.caseLawCoverageSummary,
  async (tx: CaseLawPublicReadTransaction): Promise<StoredCaseLawCoverage> => {
    const row = executedRows(
      await tx.execute(
        sql`SELECT public.stella_case_law_coverage_summary_v2() AS summary`,
      ),
    ).at(0);
    if (!isRecord(row) || row["summary"] === null) {
      return COVERAGE_UNAVAILABLE;
    }
    return readStoredCaseLawCoverage(row["summary"]);
  },
);

/** A stored summary as this release serves it, or unavailable. */
export const readStoredCaseLawCoverage = (
  summary: unknown,
): StoredCaseLawCoverage => {
  const parsed = v.safeParse(
    storedCoverageSchema,
    withCurrentCoverageBasis(summary),
  );
  if (!parsed.success) {
    logger.warn("case_law.coverage.summary_invalid");
    return COVERAGE_UNAVAILABLE;
  }
  const { answer, policyCurrent } = parsed.output;
  const generatedAt = new Date(answer.generatedAt);
  const countries = answer.countries.map((country) => {
    const sources = country.sources.map(({ allCourts, ...rawSource }) => {
      const source =
        allCourts === undefined
          ? rawSource
          : { ...rawSource, courts: allCourts };
      const { health, adapterKey, lastSyncAt } = source;
      if (
        health.state === CASE_LAW_COVERAGE_HEALTH.DISABLED ||
        health.state === CASE_LAW_COVERAGE_HEALTH.SNAPSHOT ||
        health.state === CASE_LAW_COVERAGE_HEALTH.ON_REQUEST ||
        MANIFEST_BY_ADAPTER_KEY.get(adapterKey)?.schedule !==
          ADAPTER_SCHEDULE.ON_REQUEST
      ) {
        return source;
      }
      // v2 also holds pre-rollout timed verdicts. A formerly current source
      // can no longer certify completeness from its last manual check.
      const comparison = source.completeness;
      let completeness = comparison;
      if (
        comparison.state === "complete" ||
        comparison.state === "incomplete"
      ) {
        const {
          stored,
          storedAsOf,
          reported,
          reportedAsOf,
          reportedBy,
          publisherStatement,
        } = comparison;
        completeness = {
          state: "unverified",
          stored,
          storedAsOf,
          reported,
          reportedAsOf,
          reportedBy,
          publisherStatement,
          reasons: [{ type: CASE_LAW_COMPLETENESS_REASON.UPDATES_NOT_CURRENT }],
        };
      }
      return {
        ...source,
        completeness,
        health: {
          state: CASE_LAW_COVERAGE_HEALTH.ON_REQUEST,
          lastSyncAt,
          failure:
            health.state === CASE_LAW_COVERAGE_HEALTH.FAILING
              ? { since: health.since, failedAttempts: health.failedAttempts }
              : null,
          ...(health.storedCount && { storedCount: health.storedCount }),
        } satisfies CaseLawSourceHealth,
      };
    });
    if (
      !sources.some(
        ({ health }) => health.state === CASE_LAW_COVERAGE_HEALTH.ON_REQUEST,
      )
    ) {
      return { ...country, sources };
    }
    return {
      ...country,
      sources,
      ...caseLawCountryFreshness(sources, generatedAt),
      completeness: caseLawCountryCompleteness(
        sources.map((source) => source.completeness),
      ),
    };
  });
  return { policyCurrent, answer: { ...answer, countries } };
};

/**
 * Cold replicas read the same stored answer; requests never rebuild the
 * corpus summary. The last answer the policy still permits is served with its
 * age, so a refresh that has not landed yet reads as pending, not as absent.
 */
export const readCaseLawCoverageHandler = async (
  caseLawDb: CaseLawPublicReadDb,
  now: Date = new Date(),
): Promise<CaseLawCoverageResponse> => {
  const stored = await caseLawDb(readCaseLawCoverageSummaryQuery);
  if ("message" in stored) {
    return stored;
  }
  const generatedAt = new Date(stored.answer.generatedAt);
  if (Number.isNaN(generatedAt.getTime())) {
    logger.warn("case_law.coverage.summary_invalid");
    return COVERAGE_UNAVAILABLE;
  }
  const countries = stored.answer.countries.map((country) => {
    const sources = country.sources.map((source) => {
      if (source.storedDecisions === null) {
        return source;
      }
      const observed =
        source.storedAsOf ??
        ("storedAsOf" in source.completeness
          ? source.completeness.storedAsOf
          : null);
      // The oldest count can prove all legacy sources fresh, but cannot date one.
      const lowerBound = observed ?? country.stored.asOf;
      if (lowerBound && !countIsStale(new Date(lowerBound), now)) {
        return source;
      }
      return {
        ...source,
        storedAsOf: observed,
        health: { ...source.health, storedCount: "stale" as const },
        completeness: expireStoredComparison(source.completeness),
      };
    });
    if (!sources.some(({ health }) => health.storedCount === "stale")) {
      return country;
    }
    return {
      ...country,
      sources,
      completeness: caseLawCountryCompleteness(
        sources.map(({ completeness }) => completeness),
      ),
    };
  });
  return {
    ...stored.answer,
    countries,
    freshness: caseLawCoverageFreshness({
      generatedAt,
      now,
      policyCurrent: stored.policyCurrent,
      countsFreshness: stored.answer.countsFreshness,
    }),
  };
};

type CoverageAssembly = {
  load: Omit<CoverageLoadOptions, "onPartialFailure">;
  readProvisionProcessing: () => Promise<
    Awaited<ReturnType<typeof readProvisionPendingCounts>>
  >;
};

/**
 * The answer and its completeness from one set of readers. Completeness is
 * collected from the branches that degrade, as they degrade: no separate
 * check can disagree with what the answer holds.
 */
export const assembleCaseLawCoverageAnswer = async ({
  load,
  readProvisionProcessing,
}: CoverageAssembly): Promise<CaseLawCoverageComputation> => {
  const failedParts = new Set<CaseLawCoveragePart>();
  const result = await loadCaseLawCoverage({
    ...load,
    onPartialFailure: (part) => {
      failedParts.add(part);
    },
  });
  if (Result.isError(result)) {
    // Unlike the hint beside the search box, this page IS the numbers:
    // degrading to zeros would publish a false corpus. It reports that it
    // cannot answer instead.
    observeFailure(result.error, { sink: coverageReadFailure });
    return { answer: COVERAGE_UNAVAILABLE, complete: false };
  }

  const provisionProcessing = await Result.tryPromise({
    try: readProvisionProcessing,
    catch: coverageError("reading provision status failed"),
  });
  if (Result.isError(provisionProcessing)) {
    failedParts.add("provision-processing");
    observeFailure(provisionProcessing.error, {
      sink: provisionStatusReadFailure,
    });
  }
  if (Result.isError(provisionProcessing)) {
    return {
      answer: {
        ...result.value,
        unreadParts: orderedCoverageParts([
          ...result.value.unreadParts,
          "provision-processing",
        ]),
        countries: result.value.countries.map((country) => ({
          ...country,
          unreadParts: orderedCoverageParts([
            ...country.unreadParts,
            "provision-processing",
          ]),
        })),
        provisionProcessing: unavailableProvisionPendingCounts(),
      },
      complete: false,
    };
  }
  return {
    answer: { ...result.value, provisionProcessing: provisionProcessing.value },
    complete: failedParts.size === 0,
  };
};

export type CaseLawCoverageReadDb = <T>(
  read: (tx: CaseLawPublicReadTransaction) => Promise<T>,
  options?: PublicLawReadOptions,
) => Promise<T>;

type CompletenessSnapshotQueries = {
  readYearCompleteness: (
    tx: CaseLawPublicReadTransaction,
    sources: CompletenessSources,
  ) => Promise<ReadonlyMap<string, CaseLawKnownGaps>>;
  readCensus: (
    tx: CaseLawPublicReadTransaction,
    sources: CompletenessSources,
  ) => Promise<ReadonlyMap<string, SourceCensus>>;
};

export const createCoverageCompletenessReader =
  (caseLawDb: CaseLawCoverageReadDb, queries: CompletenessSnapshotQueries) =>
  async (
    sources: CompletenessSources,
    onPartialFailure: (part: CaseLawCoveragePart) => void,
  ) => {
    const snapshot = await Result.tryPromise({
      try: async () =>
        await caseLawDb(
          async (tx) => ({
            // A failure in either query rolls back only its savepoint.
            year: await withExecutorSavepoint(tx, async () => ({
              type: "commit",
              value: await queries.readYearCompleteness(tx, sources),
            })),
            census: await withExecutorSavepoint(tx, async () => ({
              type: "commit",
              value: await queries.readCensus(tx, sources),
            })),
          }),
          { isolation: "repeatable-read" },
        ),
      catch: coverageError("opening the coverage completeness snapshot failed"),
    });
    const yearCompleteness = snapshot.isOk()
      ? snapshot.value.year.mapError(
          coverageError("reading case-law slice completeness failed"),
        )
      : Result.err(snapshot.error);
    if (yearCompleteness.isErr()) {
      onPartialFailure("slice-completeness");
      observeFailure(yearCompleteness.error, {
        sink: sliceCompletenessReadFailure,
      });
    }
    const census = snapshot.isOk()
      ? snapshot.value.census.mapError(
          coverageError("reading the publisher census failed"),
        )
      : Result.err(snapshot.error);
    if (census.isErr()) {
      onPartialFailure("publisher-census");
      observeFailure(census.error, { sink: publisherCensusReadFailure });
    }
    return {
      yearCompleteness,
      censusRows: census.unwrapOr(new Map<string, SourceCensus>()),
    };
  };

type CensusAdapterLoader = Parameters<
  typeof currentCensusSourceScopes
>[0]["loadAdapter"];

/** `coverage-computation.ts` supplies the adapters; see there. */
export const computeCaseLawCoverage = async (
  loadAdapter: CensusAdapterLoader,
  caseLawDb: CaseLawCoverageReadDb,
  excludedSourceIds: readonly SafeId<"caseLawSource">[],
): Promise<CaseLawCoverageComputation> => {
  // One instant for the whole page: the freshness windows, the arrivals window
  // and `generatedAt` all describe the same moment, so a reader comparing a
  // source's last sync against the stated time is comparing like with like.
  const now = new Date();
  let countsFreshness: PopulationCountsFreshness | undefined;

  const computation = await assembleCaseLawCoverageAnswer({
    readProvisionProcessing: async () =>
      await caseLawDb(readProvisionPendingCounts, {
        isolation: "repeatable-read",
      }),
    load: {
      excludedSourceIds,
      now,
      readSources: async () =>
        await caseLawDb(
          async (tx) => {
            const sources = await readCaseLawCoverageSourcesQuery(
              tx,
              excludedSourceIds,
            );
            countsFreshness =
              sources.at(0)?.countsFreshness ??
              (await readCaseLawPopulationFreshness(tx));
            return sources;
          },
          { isolation: "repeatable-read" },
        ),
      readCompleteness: createCoverageCompletenessReader(caseLawDb, {
        readYearCompleteness: async (tx, sources) =>
          await readCaseLawCoverageYearsQuery(tx, sources, now),
        readCensus: async (tx, sources) => {
          const scopes = await currentCensusSourceScopes({
            sources,
            now,
            loadAdapter,
          });
          return await readCompletenessCensusQuery(tx, scopes);
        },
      }),
      readArrivals: async (sourceIds) => {
        // One stored count per source, recounted by the scheduler: the week's
        // window is never walked on the request path. A failure leaves the
        // window unknown rather than failing the page: how much arrived this
        // week is the smallest claim here, and the totals beside it still answer.
        const arrivals = await Result.tryPromise({
          try: async () =>
            await caseLawDb(
              async (tx) =>
                await readCaseLawArrivalsQuery(tx, { sourceIds, now }),
            ),
          catch: coverageError("reading the week's arrivals failed"),
        });
        if (Result.isError(arrivals)) {
          observeFailure(arrivals.error, { sink: arrivalsReadFailure });
          return CASE_LAW_ARRIVALS_UNAVAILABLE;
        }
        return arrivals.value;
      },
      readFacets: async (country) =>
        await Result.tryPromise({
          try: async () => {
            const facets = await caseLawDb(
              async (tx) =>
                await readPgFtsBrowseFacets(tx, {
                  jurisdiction: country,
                  excludedSourceIds,
                  limit: LIMITS.caseLawFacetLimit,
                }),
            );
            if (facets.countsFreshness?.status === "stale") {
              countsFreshness = facets.countsFreshness;
            }
            return facets;
          },
          catch: coverageError("reading maintained coverage facets failed"),
        }),
      readCourts: async ({ buckets, country, total }) => {
        const [courtWeights, activity, courtCount] = await Promise.all([
          caseLawDb(async (tx) => await loadPublicCourtWeightsWithin(tx)),
          caseLawDb(
            async (tx) =>
              await readCaseLawCourtActivityQuery(tx, {
                country,
                courts: buckets.map(({ value }) => value),
                excludedSourceIds,
                now,
              }),
          ),
          caseLawDb(async (tx) => {
            const population = caseLawPopulationRows(tx, excludedSourceIds);
            const [row] = await tx
              .select({
                courts: sql<number>`count(DISTINCT ${population.value})::integer`,
                countsFreshness: populationCountsFreshness,
              })
              .from(population).where(sql`${population.kind} = 'court'
                AND ${population.country} = ${country}`);
            if (!row) {
              return panic("Coverage court count returned no aggregate row");
            }
            if (row.countsFreshness.status === "stale") {
              countsFreshness = row.countsFreshness;
            }
            return row.courts;
          }),
        ]);
        return caseLawCourtStatusRows({
          activity,
          buckets,
          country,
          courtWeights,
          courtCount,
          total,
        });
      },
    },
  });
  if ("message" in computation.answer) {
    return computation;
  }
  const snapshot = { ...computation.answer, countsFreshness };
  return {
    answer: projectResponseText(snapshot, coverageSnapshotSchema),
    complete: computation.complete,
  };
};
