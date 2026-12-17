import { panic } from "better-result";
import { desc, sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";

import { publicCaseLawCountry } from "@stll/api-contract/case-law-launch-readiness";
import { docketFamilyKeyOf } from "@stll/api-contract/decision-docket-reference";
import {
  DECISION_LIST_SORTS,
  type DecisionListSort,
} from "@stll/api-contract/search";
import { DEFERRED_DOCUMENT_ADAPTER_KEYS } from "@stll/case-law-ingestion-core/adapter-manifest";
import { DAY_IN_MS, Temporal } from "@stll/time";

import { publishedCaseLawDecisions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { courtWeightMapFromSeed } from "@/api/handlers/case-law/court-weight-seed";
import { CITATION_DIGEST_TOP_CITING } from "@/api/handlers/case-law/decisions/citation-digest";
import {
  decisionCitationPageQuery,
  decisionCitationStatsStateQuery,
  decisionCitationSummaryQuery,
  EXACT_CITATION_SUMMARY_MAX_ROWS,
  exactDecisionCitationSummaryQuery,
} from "@/api/handlers/case-law/decisions/citation-graph";
import { caseLawArrivalsSnapshotQuery } from "@/api/handlers/case-law/decisions/coverage-arrivals";
import {
  decisionRecordQuery,
  decisionTextPresenceQuery,
} from "@/api/handlers/case-law/decisions/get";
import { listDecisionsPageQuery } from "@/api/handlers/case-law/decisions/list";
import {
  absorbedCitationCountSql,
  decisionIdsByIdentityQuery,
  provisionDecisionWalkQuery,
  servableCandidateRevisionsStatement,
  unresolvedCandidateDecisionRowsStatement,
  unresolvedPageDecisionRowsStatement,
} from "@/api/handlers/case-law/decisions/search";
import { courtNamesQuery } from "@/api/handlers/case-law/decisions/shelf-courts";
import { listedShardFileQuery } from "@/api/handlers/case-law/decisions/sitemap";
import {
  citingDecisionConditions,
  citingDecisionsPageQuery,
  citingJurisdictionScope,
} from "@/api/handlers/case-law/provisions/citing-decisions";
import { LEGISLATION_DOCUMENT_TYPE_BUCKET_LIMIT } from "@/api/handlers/legislation/catalog-response";
import {
  buildLegislationFacetsQuery,
  legislationFacetSnapshotQuery,
} from "@/api/handlers/legislation/facets";
import { buildListStatutesQuery } from "@/api/handlers/legislation/list";
import {
  listedStatuteShardQuery,
  statuteSitemapIndexQuery,
  statuteSitemapShardQuery,
} from "@/api/handlers/legislation/sitemap";
import { caseNumberMatchKey } from "@/api/lib/case-law/case-number-match-key";
import { coalescedGraphCitationReachFor } from "@/api/lib/case-law/citation-jurisdiction-policy";
import { keyReopenQuery } from "@/api/lib/case-law/citation-key-reopen-drain";
import { hostReopenPageSql } from "@/api/lib/case-law/citation-resolution-transitions";
import {
  DECISION_DATE_BANDS,
  type DecisionDateBand,
} from "@/api/lib/case-law/decision-date-order";
import {
  DECISION_WORK_MANIFESTATIONS_MAX,
  decisionWorkQuery,
} from "@/api/lib/case-law/decision-work";
import type { DecisionWork } from "@/api/lib/case-law/decision-work";
import { caseLawLanguageMembershipQuery } from "@/api/lib/case-law/filter-country-scope";
import {
  decisionPageSql,
  ID_PAGE_SIZE,
} from "@/api/lib/case-law/provision-state-backfill/backfill";
import { CASE_LAW_SURFACE_COUNTRIES } from "@/api/lib/case-law/public-subject";
import {
  SITEMAP_RANGE_ROWS,
  SITEMAP_RANGE_ROWS_CEILING,
} from "@/api/lib/case-law/sitemap-shard-budget";
import {
  SITEMAP_SHARD_FILE_PLAN_LIMIT,
  sitemapShardFileCandidatesSql,
} from "@/api/lib/case-law/sitemap-shard-files";
import { sitemapMonthCountSql } from "@/api/lib/case-law/sitemap-shard-refresh";
import {
  getShardConditions,
  SITEMAP_SHARD_DECISIONS_ORDER,
  sitemapShardDecisionsQuery,
} from "@/api/lib/case-law/sitemap-shard-render";
import { SITEMAP_RANGES_PER_MONTH_MAX } from "@/api/lib/case-law/sitemap-shard-sql";
import {
  sourceArrivalsCountSql,
  sourceArrivalsRefreshQuery,
} from "@/api/lib/case-law/source-arrivals-refresh";
import {
  corpusProjectionQueryOnlyReplacementClaimQuery,
  corpusProjectionQueryOnlyReplacementIndexIdsQuery,
} from "@/api/lib/db/aggregate-lock/corpus-projection";
import { boundedReadLimit } from "@/api/lib/db/read-bounded";
import { isTimestampCasToken } from "@/api/lib/db/timestamp-cas";
import { liveLegacyReferenceQuery } from "@/api/lib/legal-search/case-law-raw-sweeps";
import {
  CORPUS_ADDRESS_HOLDS_COUNTED,
  oldestCorpusAddressHoldsQuery,
} from "@/api/lib/legal-search/corpus-address-holds";
import { corpusChangeLogPruneWindowQuery } from "@/api/lib/legal-search/corpus-change-log";
import {
  corpusIndexFlipBehindCursorQuery,
  corpusIndexFlipCoveragePageQuery,
  corpusIndexFlipRegressionQuery,
} from "@/api/lib/legal-search/corpus-index-flip-parity";
import { corpusIndexFlipAppliedCensusCursorQuery } from "@/api/lib/legal-search/corpus-index-generation-flip";
import {
  corpusIndexNamedCopyCountsQuery,
  corpusIndexNamedRoutesQuery,
} from "@/api/lib/legal-search/corpus-index-named-routes";
import { CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE } from "@/api/lib/legal-search/corpus-index-projection-desired-state";
import { corpusProjectionErasureClaimQuery } from "@/api/lib/legal-search/corpus-index-projection-erasure-store";
import {
  corpusProjectionUnservedCountQuery,
  corpusProjectionUnservedPageQuery,
} from "@/api/lib/legal-search/corpus-index-projection-unserved";
import { rehydrateCorpusIndexProviderCandidatesStatement } from "@/api/lib/legal-search/corpus-index-provider";
import {
  retiredDeleteTasksWindowQuery,
  retiredIntentsWindowQuery,
  retiredRevisionLogWindowQuery,
  retiredStatesWindowQuery,
} from "@/api/lib/legal-search/corpus-index-retired-history-store";
import { legislationFacetRefreshQuery } from "@/api/lib/legal-search/legislation-facet-refresh";
import { legalDayAt } from "@/api/lib/legal-search/legislation-validity-window";
import {
  corpusServedDecisionsQuery,
  refusedCopyPageQuery,
} from "@/api/lib/legal-search/refused-copy-reopen";
import {
  pendingDocumentPresenceQuery,
  remainingDocumentCandidateQuery,
} from "@/api/lib/legal-search/sk-document-backfill";
import { DOCUMENT_SCAN_ROW_BUDGET } from "@/api/lib/legal-search/sk-document-remaining-scan";
import { LIMITS } from "@/api/lib/limits";
import { caseLawFreshnessPendingStatesQuery } from "@/api/lib/observability/case-law-freshness-metrics";
import { PUBLIC_LAW_SHARED_QUERY } from "@/api/lib/public-law-shared-query";
import type { PublicLawSharedQuery } from "@/api/lib/public-law-shared-query";
import {
  SYSTEM_AUDIT_RETENTION_DAYS,
  systemAuditPurgeCandidatesQuery,
} from "@/api/lib/scheduler/tasks/system-audit-retention";
import planContracts from "@/api/tests/query-plans/contracts.json" with { type: "json" };
import type {
  AccessPath,
  HeapFetchMitigation,
} from "@/api/tests/query-plans/plan-walker";
import { onPublishedFlag } from "@/api/tests/query-plans/published-flag";
import {
  QUERY_PLAN_PROVISION_SUBTREE_ROWS,
  QUERY_PLAN_ROW_COUNT,
  QUERY_PLAN_SAMPLE,
} from "@/api/tests/query-plans/seed";

/**
 * How a contract's plan is taken where the seed's own costs cannot show it:
 * - `covering-index`: the heap priced out, so an index that covers the read
 *   is the cheapest path.
 * - `registered-sources`: `case_law_sources` counted as one row per registered
 *   adapter. The seed holds one source, for which a probe per source costs
 *   no more than the country's own index.
 * - `executed`: the plan of a run (`EXPLAIN ANALYZE`). A recursive query's
 *   worktable scan builds its output only when it first runs, so an unrun
 *   plan leaves out the subqueries that output computes. The read must not
 *   write.
 */
export type QueryPlanMode =
  "covering-index" | "registered-sources" | "executed";

type QueryPlanEntry = {
  id: string;
  class: "point" | "page" | "aggregate";
  role: "root" | "public-law-reader";
  build: (tx: Transaction) => SQLWrapper;
  seed: "case-law" | "legislation";
  planMode?: QueryPlanMode;
  /** The seed holds rows for this query: a plan over an empty range proves nothing. */
  seededRows?: "required";
  heapFetchMitigation?: HeapFetchMitigation;
  contract: {
    scans: readonly AccessPath[];
    allowSeqScan?: string;
  };
};

/** A generation a flip could move the seeded one's readers to. */
const FLIP_CANDIDATE_GENERATION = "case_law_v10";

/** The seeded generation, as the retired-history pages would walk it. */
const RETIRED_HISTORY_PLAN_TARGET = {
  family: "case_law",
  generation: QUERY_PLAN_SAMPLE.caseLaw.generation,
} as const;
/**
 * A page well inside the seed: the command's page size
 * (`CORPUS_INDEX_RETIRED_HISTORY_PAGE_SIZE`) would cover every seeded
 * row, which costs as much as sorting them; a retired generation's history
 * is far larger than any page, which this bound stands for.
 */
const RETIRED_HISTORY_PLAN_PAGE = QUERY_PLAN_ROW_COUNT / 30;

/**
 * A read that resolves a decision's language versions probes that one group,
 * a handful of rows per decision on the page, off the covering group index.
 */
const LANGUAGE_GROUP_HEAP_FETCHES = {
  type: "heapFetchBudget",
  rows: 1000,
  reason:
    "One decision's language group per row of a bounded page, and heap visits are only for pages not yet all-visible.",
} as const;

const shardConditions = getShardConditions({
  country: "CZE",
  year: "2010",
  month: "02",
});
if (!Array.isArray(shardConditions)) {
  panic("The query-plan shard fixture must be valid");
}
const sampleCountry =
  publicCaseLawCountry("CZE") ?? panic("The query-plan country must be public");
const citationPageSize = 10;
const keyReopenSample = QUERY_PLAN_SAMPLE.caseLaw.keyReopen;
/** The folded key of one seeded case file, as the key reopen queue stores it. */
const KEY_REOPEN_PLAN_KEY = caseNumberMatchKey(keyReopenSample.citationKey);
const KEY_REOPEN_ACTIVATED_AT: string = "2026-12-12 12:00:00+00";
const KEY_REOPEN_PLAN_SCAN = {
  matchKey: KEY_REOPEN_PLAN_KEY,
  decisionDate: keyReopenSample.holderDate,
  earliestKnownDate: keyReopenSample.holderDate,
  activatedAt: isTimestampCasToken(KEY_REOPEN_ACTIVATED_AT)
    ? KEY_REOPEN_ACTIVATED_AT
    : panic("The plan scan needs an exact activation time"),
} as const;
/** A key reopen page past its first citation. */
const KEY_REOPEN_PLAN_PAGE = {
  type: "citations",
  reach:
    coalescedGraphCitationReachFor({
      jurisdiction: QUERY_PLAN_SAMPLE.caseLaw.country,
      earliestKnownDate: keyReopenSample.holderDate,
    }) ?? panic("The query-plan jurisdiction must reach citations"),
  size: citationPageSize,
} as const;
/** The sample decision as its work's only version. */
const sampleWork: DecisionWork = {
  subjectId: QUERY_PLAN_SAMPLE.caseLaw.decisionId,
  manifestationIds: [QUERY_PLAN_SAMPLE.caseLaw.decisionId],
};
/** Three versions: the read shape of a judgment held in several languages. */
const sampleMultilingualWork: DecisionWork = {
  subjectId: QUERY_PLAN_SAMPLE.caseLaw.decisionId,
  manifestationIds: QUERY_PLAN_SAMPLE.caseLaw.candidateIds.slice(0, 3),
};
/** A raw `$1` statement with its one parameter bound, as a Drizzle query. */
const withFirstParameter = (text: string, value: string): SQLWrapper => {
  const [head, tail, ...rest] = text.split("$1");
  if (head === undefined || tail === undefined || rest.length > 0) {
    return panic("The statement must use $1 exactly once");
  }
  return sql`${sql.raw(head)}${value}${sql.raw(tail)}`;
};

const systemAuditPurgeCutoff = new Date(
  Temporal.Instant.from(QUERY_PLAN_SAMPLE.systemAudit.now).epochMilliseconds -
    SYSTEM_AUDIT_RETENTION_DAYS * DAY_IN_MS,
);

/**
 * One browse walk per order and date band: each direction commits the access
 * path of both ranges it reads.
 */
const DECISION_LIST_PLAN_IDS = {
  newest: {
    dated: "case-law.decisions-list",
    undated: "case-law.decisions-list-undated",
  },
  oldest: {
    dated: "case-law.decisions-list-oldest",
    undated: "case-law.decisions-list-oldest-undated",
  },
} as const satisfies Record<DecisionListSort, Record<DecisionDateBand, string>>;

/**
 * The same walks with one language chosen. A language is a minority of a
 * multilingual country's versions, which is exactly when a probe of every
 * version in it looks cheap to the planner and a page sorts them all; the
 * contract holds each band to the language's own walk range.
 */
const DECISION_LIST_LANGUAGE_PLAN_IDS = {
  newest: {
    dated: "case-law.decisions-list-language",
    undated: "case-law.decisions-list-language-undated",
  },
  oldest: {
    dated: "case-law.decisions-list-language-oldest",
    undated: "case-law.decisions-list-language-oldest-undated",
  },
} as const satisfies Record<DecisionListSort, Record<DecisionDateBand, string>>;

/** A minority language of the seed: the selective case a probe would sort. */
const sampleListLanguage = "en";
/** Rows of the rank index the sample walk may examine. */
const AUTHORITY_WALK_PLAN_BUDGET = 100;
/** A court the seed gives decisions of the sample country. */
const sampleListCourt = "Query Plan Court 3";

/** The newest dated page of the browse list, with one more filter chosen. */
const flagListPage = (
  tx: Transaction,
  filter: Pick<
    Parameters<typeof listDecisionsPageQuery>[0]["query"],
    "court" | "decisionType" | "language"
  >,
) =>
  listDecisionsPageQuery({
    band: "dated",
    position: undefined,
    take: LIMITS.caseLawSearchPageSizeDefault + 1,
    query: { country: sampleCountry, ...filter },
    sort: "newest",
    tx,
  });

/** Curated production builders with a committed access path for each scan. */
export const QUERY_PLAN_REGISTRY = [
  {
    id: "system-audit.purge-candidates",
    class: "page",
    role: "root",
    build: () => systemAuditPurgeCandidatesQuery(systemAuditPurgeCutoff),
    seed: "case-law",
    contract: planContracts["system-audit.purge-candidates"],
  },
  {
    id: "case-law.outstanding-document-candidates",
    class: "page",
    role: "root",
    build: (tx) =>
      remainingDocumentCandidateQuery({
        tx,
        sourceId: QUERY_PLAN_SAMPLE.caseLaw.sourceId,
        limit: DOCUMENT_SCAN_ROW_BUDGET,
      }),
    seed: "case-law",
    planMode: "covering-index",
    contract: planContracts["case-law.outstanding-document-candidates"],
  },
  {
    id: "case-law.outstanding-document-probe",
    class: "point",
    role: "root",
    build: (tx) =>
      pendingDocumentPresenceQuery({
        sourceId: QUERY_PLAN_SAMPLE.caseLaw.sourceId,
        tx,
      }),
    seed: "case-law",
    planMode: "covering-index",
    contract: planContracts["case-law.outstanding-document-probe"],
  },
  {
    // Where every walk starts: the same read with no lower bound.
    id: "case-law.refused-copy-first-page",
    class: "page",
    role: "root",
    build: (tx) =>
      refusedCopyPageQuery(tx, {
        after: null,
        limit: CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE,
      }),
    seed: "case-law",
    contract: planContracts["case-law.refused-copy-first-page"],
  },
  {
    id: "case-law.refused-copy-page",
    class: "page",
    role: "root",
    build: (tx) =>
      refusedCopyPageQuery(tx, {
        after: QUERY_PLAN_SAMPLE.caseLaw.decisionId,
        limit: CASE_LAW_PROJECTION_REPAIR_BATCH_SIZE,
      }),
    seed: "case-law",
    contract: planContracts["case-law.refused-copy-page"],
  },
  {
    id: "case-law.refused-copy-decisions",
    class: "point",
    role: "root",
    build: (tx) =>
      corpusServedDecisionsQuery(tx, {
        decisionIds: QUERY_PLAN_SAMPLE.caseLaw.candidateIds,
        adapterKeys: DEFERRED_DOCUMENT_ADAPTER_KEYS,
      }),
    seed: "case-law",
    contract: planContracts["case-law.refused-copy-decisions"],
  },
  {
    // The legacy raw sweep's refusal probe: one source's live pointers that
    // name neither the row's own prefix nor a pack.
    id: "case-law.live-legacy-raw-probe",
    class: "point",
    role: "root",
    build: (tx) =>
      liveLegacyReferenceQuery(tx, {
        sourceId: QUERY_PLAN_SAMPLE.caseLaw.sourceId,
      }),
    seed: "case-law",
    contract: planContracts["case-law.live-legacy-raw-probe"],
  },
  {
    // A search hit counts the citations that name rows absorbed into it:
    // one seek of their partial index, then the citations of each row.
    id: "case-law.search-hit-absorbed-citations",
    class: "point",
    role: "public-law-reader",
    build: () =>
      sql`SELECT (${absorbedCitationCountSql(
        sql`${QUERY_PLAN_SAMPLE.caseLaw.decisionId}::uuid`,
      )}) AS absorbed_citations`,
    seed: "case-law",
    contract: planContracts["case-law.search-hit-absorbed-citations"],
  },
  {
    id: "case-law.ecli-identity",
    class: "point",
    role: "public-law-reader",
    build: (tx) =>
      decisionIdsByIdentityQuery({
        country: QUERY_PLAN_SAMPLE.caseLaw.country,
        familyKey: null,
        identity: {
          type: "identifier",
          kind: "ecli",
          value: QUERY_PLAN_SAMPLE.caseLaw.sharedEcli,
        },
        tx,
      }),
    seed: "case-law",
    contract: planContracts["case-law.ecli-identity"],
  },
  {
    // A docket reads its whole case file: every stored spelling a member can
    // carry, as one membership test on the citation key and the identifier
    // rows; never a pattern. A sheet names one decision, so it reads no
    // case-file key.
    id: "case-law.docket-family-identity",
    class: "point",
    role: "public-law-reader",
    build: (tx) =>
      decisionIdsByIdentityQuery({
        country: QUERY_PLAN_SAMPLE.caseLaw.country,
        familyKey: null,
        identity: {
          type: "identifier",
          kind: "docket",
          jurisdiction: "CZE",
          value: "12 Cdo 3456/2021-7",
          family: "12 Cdo 3456/2021",
          selector: { kind: "sheet", value: "7" },
        },
        tx,
      }),
    seed: "case-law",
    contract: planContracts["case-law.docket-family-identity"],
  },
  {
    // A bare docket also reads the members stored with a sheet by their
    // case-file key. Planned as the owner until the reader's column grant
    // ships; the read itself probes for that grant first.
    id: "case-law.docket-family-key-identity",
    class: "point",
    role: "root",
    build: (tx) =>
      decisionIdsByIdentityQuery({
        country: QUERY_PLAN_SAMPLE.caseLaw.country,
        familyKey:
          docketFamilyKeyOf("12 Cdo 3456/2021", "CZE") ??
          panic("The sample docket has no case-file key"),
        identity: {
          type: "identifier",
          kind: "docket",
          jurisdiction: "CZE",
          value: "12 Cdo 3456/2021",
          family: "12 Cdo 3456/2021",
          selector: { kind: "none" },
        },
        tx,
      }),
    seed: "case-law",
    contract: planContracts["case-law.docket-family-key-identity"],
  },
  {
    id: "case-law.sitemap-month-count",
    class: "aggregate",
    role: "root",
    build: () =>
      sitemapMonthCountSql({
        country: QUERY_PLAN_SAMPLE.caseLaw.country,
        year: "2010",
        month: "02",
      }),
    seed: "case-law",
    planMode: "covering-index",
    heapFetchMitigation: {
      type: "heapFetchBudget",
      rows: SITEMAP_RANGES_PER_MONTH_MAX * SITEMAP_RANGE_ROWS,
      reason:
        "Scheduler-only recount of one country-month, read as one range of the partial sitemap index for the cut and again for the count; a month the sitemap can list holds at most as many ranges as their names hold, and heap visits are only for pages not yet all-visible.",
    },
    contract: planContracts["case-law.sitemap-month-count"],
  },
  {
    // A resumed page. Its generic plan is checked in the backfill's own test.
    id: "case-law.provision-backfill-page",
    class: "page",
    role: "root",
    build: () =>
      withFirstParameter(
        decisionPageSql("after", ID_PAGE_SIZE),
        QUERY_PLAN_SAMPLE.caseLaw.decisionId,
      ),
    seed: "case-law",
    contract: planContracts["case-law.provision-backfill-page"],
  },
  {
    id: "case-law.sitemap-shard-read",
    class: "page",
    role: "public-law-reader",
    // The statement the render sends: the range in its index's order, limited
    // at the ceiling and the overflow probe `readBounded` adds.
    build: (tx) =>
      sitemapShardDecisionsQuery(tx, shardConditions, {
        start: { date: "2010-02-11", id: QUERY_PLAN_SAMPLE.caseLaw.decisionId },
        end: null,
      })
        .orderBy(...SITEMAP_SHARD_DECISIONS_ORDER)
        .limit(boundedReadLimit(SITEMAP_RANGE_ROWS_CEILING)),
    seed: "case-law",
    heapFetchMitigation: {
      type: "heapFetchBudget",
      rows: boundedReadLimit(SITEMAP_RANGE_ROWS_CEILING),
      reason:
        "One range of one country-month, read as one range of the date index and stopped one decision past what a file may serve; each decision's language-group probes visit the heap only for pages not yet all-visible.",
    },
    contract: planContracts["case-law.sitemap-shard-read"],
  },
  {
    // The served read: one shard row, its stored file and one probe of the
    // change log's month key, never the decisions.
    id: "case-law.sitemap-shard-file-read",
    class: "point",
    role: "public-law-reader",
    build: (tx) =>
      listedShardFileQuery(tx, {
        country: QUERY_PLAN_SAMPLE.caseLaw.country,
        year: "2010",
        month: "02",
        bucket: "all",
      }),
    seed: "case-law",
    heapFetchMitigation: {
      type: "snapshot",
      relation: "case_law_sitemap_shard_files",
    },
    contract: planContracts["case-law.sitemap-shard-file-read"],
  },
  {
    // The renderer's plan: shard rows, their files and the change log's month
    // key, never the decisions. One shard handed on by an earlier run.
    id: "case-law.sitemap-shard-file-candidates",
    class: "page",
    role: "root",
    build: () =>
      sitemapShardFileCandidatesSql({
        deferred: ["CZE|2010|01|all"],
        limit: SITEMAP_SHARD_FILE_PLAN_LIMIT,
        renderedBefore: new Date("2010-02-01T00:00:00.000Z"),
        skipped: [],
      }),
    seed: "case-law",
    heapFetchMitigation: {
      type: "snapshot",
      relation: "case_law_sitemap_shard_files",
    },
    contract: planContracts["case-law.sitemap-shard-file-candidates"],
  },
  {
    id: "legislation.sitemap-shard-read",
    class: "page",
    role: "public-law-reader",
    build: (tx) =>
      statuteSitemapShardQuery({
        query: QUERY_PLAN_SAMPLE.legislation,
        tx,
      }),
    seed: "legislation",
    contract: planContracts["legislation.sitemap-shard-read"],
  },
  {
    // The served read: one shard row with its body, never the statutes.
    id: "legislation.sitemap-shard-body-read",
    class: "point",
    role: "public-law-reader",
    build: (tx) =>
      listedStatuteShardQuery(tx, {
        bucket: QUERY_PLAN_SAMPLE.legislation.bucket,
        country: QUERY_PLAN_SAMPLE.legislation.country.toUpperCase(),
      }),
    seed: "legislation",
    heapFetchMitigation: {
      type: "snapshot",
      relation: "statute_sitemap_shards",
    },
    contract: planContracts["legislation.sitemap-shard-body-read"],
  },
  {
    id: "legislation.sitemap-index-read",
    class: "page",
    role: "public-law-reader",
    build: (tx) => statuteSitemapIndexQuery(tx),
    seed: "legislation",
    heapFetchMitigation: {
      type: "snapshot",
      relation: "statute_sitemap_shards",
    },
    contract: planContracts["legislation.sitemap-index-read"],
  },
  ...DECISION_LIST_SORTS.flatMap((sort) =>
    DECISION_DATE_BANDS.map((band) => ({
      id: DECISION_LIST_PLAN_IDS[sort][band],
      class: "page" as const,
      role: "public-law-reader" as const,
      build: (tx: Transaction) =>
        listDecisionsPageQuery({
          band,
          position: undefined,
          take: LIMITS.caseLawSearchPageSizeDefault + 1,
          query: { country: sampleCountry },
          sort,
          tx,
        }),
      seed: "case-law" as const,
      contract: planContracts[DECISION_LIST_PLAN_IDS[sort][band]],
    })),
  ),
  ...DECISION_LIST_SORTS.flatMap((sort) =>
    DECISION_DATE_BANDS.map((band) => ({
      id: DECISION_LIST_LANGUAGE_PLAN_IDS[sort][band],
      class: "page" as const,
      role: "public-law-reader" as const,
      build: (tx: Transaction) =>
        listDecisionsPageQuery({
          band,
          position: undefined,
          take: LIMITS.caseLawSearchPageSizeDefault + 1,
          query: { country: sampleCountry, language: sampleListLanguage },
          sort,
          tx,
        }),
      seed: "case-law" as const,
      contract: planContracts[DECISION_LIST_LANGUAGE_PLAN_IDS[sort][band]],
    })),
  ),
  {
    id: PUBLIC_LAW_SHARED_QUERY.caseLawDecisionTextPresence,
    class: "point",
    role: "public-law-reader",
    build: (tx) =>
      decisionTextPresenceQuery(tx, QUERY_PLAN_SAMPLE.caseLaw.decisionId),
    seed: "case-law",
    contract:
      planContracts[PUBLIC_LAW_SHARED_QUERY.caseLawDecisionTextPresence],
  },
  {
    id: PUBLIC_LAW_SHARED_QUERY.caseLawDecisionRead,
    class: "point",
    role: "public-law-reader",
    build: (tx) =>
      decisionRecordQuery(tx, QUERY_PLAN_SAMPLE.caseLaw.decisionId),
    seed: "case-law",
    contract: planContracts[PUBLIC_LAW_SHARED_QUERY.caseLawDecisionRead],
  },
  {
    id: "case-law.search-candidate-rows",
    class: "page",
    role: "public-law-reader",
    build: (tx) =>
      unresolvedCandidateDecisionRowsStatement(tx, {
        admission: "indexed",
        body: { country: sampleCountry },
        // The seeded registry, so the plan reads the instance its scoped
        // rows name, as production does.
        courtWeights: courtWeightMapFromSeed(),
        generation: QUERY_PLAN_SAMPLE.caseLaw.generation,
        ids: QUERY_PLAN_SAMPLE.caseLaw.candidateIds,
      }),
    seed: "case-law",
    heapFetchMitigation: LANGUAGE_GROUP_HEAP_FETCHES,
    contract: planContracts["case-law.search-candidate-rows"],
  },
  {
    // The keyed read of an indexed ranking, once per scan round: which copy
    // Postgres serves each candidate from, by primary-key probes only.
    id: "case-law.search-servable-candidate-revisions",
    class: "page",
    role: "public-law-reader",
    build: (tx) =>
      servableCandidateRevisionsStatement(tx, {
        body: { country: sampleCountry },
        // The seeded registry, so the plan carries the instance projection
        // for the scoped courts it names, as production does.
        courtWeights: courtWeightMapFromSeed(),
        generation: QUERY_PLAN_SAMPLE.caseLaw.generation,
        ids: QUERY_PLAN_SAMPLE.caseLaw.candidateIds,
      }),
    seed: "case-law",
    heapFetchMitigation: {
      type: "heapFetchBudget",
      rows: LIMITS.corpusIndexSearchCandidateLimit,
      reason:
        "The decisions of one scan round, probed by the id array the round reached, and heap visits are only for pages not yet all-visible.",
    },
    contract: planContracts["case-law.search-servable-candidate-revisions"],
  },
  {
    id: PUBLIC_LAW_SHARED_QUERY.caseLawCorpusIndexRehydration,
    class: "page",
    role: "public-law-reader",
    build: (tx) =>
      rehydrateCorpusIndexProviderCandidatesStatement(tx, {
        generation: QUERY_PLAN_SAMPLE.caseLaw.generation,
        ids: QUERY_PLAN_SAMPLE.caseLaw.candidateIds,
      }),
    seed: "case-law",
    heapFetchMitigation: {
      type: "batched",
      pageSize: LIMITS.corpusIndexSearchCandidateLimit,
    },
    contract:
      planContracts[PUBLIC_LAW_SHARED_QUERY.caseLawCorpusIndexRehydration],
  },
  {
    id: "case-law.search-page-rows",
    class: "page",
    role: "public-law-reader",
    build: (tx) =>
      unresolvedPageDecisionRowsStatement(tx, {
        admission: "indexed",
        body: { country: sampleCountry },
        generation: QUERY_PLAN_SAMPLE.caseLaw.generation,
        ids: QUERY_PLAN_SAMPLE.caseLaw.candidateIds,
      }),
    seed: "case-law",
    heapFetchMitigation: {
      type: "batched",
      pageSize: QUERY_PLAN_SAMPLE.caseLaw.candidateIds.length,
    },
    contract: planContracts["case-law.search-page-rows"],
  },
  {
    // The key drain's next holders after an interior, dated cursor: one
    // ordered seek of the match-key index per remaining range.
    id: "case-law.citation-key-reopen-holders",
    class: "page",
    role: "root",
    build: () =>
      keyReopenQuery({
        type: "holders",
        scan: {
          matchKey: KEY_REOPEN_PLAN_KEY,
          holderCountry: QUERY_PLAN_SAMPLE.caseLaw.country,
          holderDate: keyReopenSample.holderDate,
          holderId: keyReopenSample.holderId,
          soleHolderId: null,
        },
      }),
    seed: "case-law",
    seededRows: "required",
    contract: planContracts["case-law.citation-key-reopen-holders"],
  },
  {
    // One page of the edges drawn to a holder.
    id: "case-law.citation-key-reopen-contest",
    class: "page",
    role: "root",
    build: () =>
      keyReopenQuery({
        ...KEY_REOPEN_PLAN_PAGE,
        scan: {
          ...KEY_REOPEN_PLAN_SCAN,
          cursorCitationId: keyReopenSample.incomingCursor,
        },
        targetId: keyReopenSample.holderId,
      }),
    seed: "case-law",
    seededRows: "required",
    contract: planContracts["case-law.citation-key-reopen-contest"],
  },
  {
    // One host drain page of the citations linked to a decision.
    id: "case-law.citation-host-reopen-page",
    class: "page",
    role: "root",
    build: () =>
      hostReopenPageSql({
        host: keyReopenSample.holderId,
        cursor: keyReopenSample.incomingCursor,
        size: KEY_REOPEN_PLAN_PAGE.size,
      }),
    seed: "case-law",
    seededRows: "required",
    contract: planContracts["case-law.citation-host-reopen-page"],
  },
  {
    // One page of the unlinked citations under a key.
    id: "case-law.citation-key-reopen-revive",
    class: "page",
    role: "root",
    build: () =>
      keyReopenQuery({
        ...KEY_REOPEN_PLAN_PAGE,
        scan: {
          ...KEY_REOPEN_PLAN_SCAN,
          cursorCitationId: keyReopenSample.unmatchedCursor,
        },
        targetId: null,
      }),
    seed: "case-law",
    seededRows: "required",
    contract: planContracts["case-law.citation-key-reopen-revive"],
  },
  {
    id: "case-law.citation-page-incoming",
    class: "page",
    role: "public-law-reader",
    build: (tx) =>
      decisionCitationPageQuery({
        // The public reader holds no doctrine grants in this release.
        doctrineAvailable: false,
        cursorId: undefined,
        work: sampleWork,
        direction: "incoming",
        limit: citationPageSize,
        countries: CASE_LAW_SURFACE_COUNTRIES.search,
        tx,
      }),
    seed: "case-law",
    heapFetchMitigation: LANGUAGE_GROUP_HEAP_FETCHES,
    contract: planContracts["case-law.citation-page-incoming"],
  },
  {
    id: "case-law.citation-page-incoming-doctrine",
    class: "page",
    role: "root",
    build: (tx) =>
      decisionCitationPageQuery({
        doctrineAvailable: true,
        cursorId: undefined,
        work: sampleWork,
        direction: "incoming",
        doctrine: "limits",
        limit: citationPageSize,
        countries: CASE_LAW_SURFACE_COUNTRIES.search,
        tx,
      }),
    seed: "case-law",
    heapFetchMitigation: LANGUAGE_GROUP_HEAP_FETCHES,
    contract: planContracts["case-law.citation-page-incoming-doctrine"],
  },
  {
    id: "case-law.citation-page-outgoing",
    class: "page",
    role: "public-law-reader",
    build: (tx) =>
      decisionCitationPageQuery({
        // The public reader holds no doctrine grants in this release.
        doctrineAvailable: false,
        cursorId: undefined,
        work: sampleWork,
        direction: "outgoing",
        limit: citationPageSize,
        countries: CASE_LAW_SURFACE_COUNTRIES.search,
        tx,
      }),
    seed: "case-law",
    contract: planContracts["case-law.citation-page-outgoing"],
  },
  {
    id: "case-law.citation-summary",
    class: "aggregate",
    role: "public-law-reader",
    build: (tx) =>
      decisionCitationSummaryQuery({
        currentYear: 2026,
        work: sampleWork,
        countries: CASE_LAW_SURFACE_COUNTRIES.search,
        tx,
      }).summary,
    seed: "case-law",
    planMode: "covering-index",
    heapFetchMitigation: LANGUAGE_GROUP_HEAP_FETCHES,
    contract: planContracts["case-law.citation-summary"],
  },
  {
    id: "case-law.citation-summary-state",
    class: "point",
    role: "public-law-reader",
    build: (tx) =>
      decisionCitationStatsStateQuery({
        decisionId: QUERY_PLAN_SAMPLE.caseLaw.decisionId,
        tx,
      }),
    seed: "case-law",
    contract: planContracts["case-law.citation-summary-state"],
  },
  {
    id: "case-law.citation-summary-exact",
    class: "aggregate",
    role: "public-law-reader",
    build: (tx) =>
      exactDecisionCitationSummaryQuery({
        limit: EXACT_CITATION_SUMMARY_MAX_ROWS + 1,
        currentYear: 2026,
        decisionId: QUERY_PLAN_SAMPLE.caseLaw.decisionId,
        countries: CASE_LAW_SURFACE_COUNTRIES.search,
        tx,
      }),
    seed: "case-law",
    contract: planContracts["case-law.citation-summary-exact"],
  },
  {
    id: "case-law.top-citing-decisions",
    class: "aggregate",
    role: "public-law-reader",
    build: (tx) =>
      decisionCitationSummaryQuery({
        currentYear: 2026,
        work: sampleWork,
        countries: CASE_LAW_SURFACE_COUNTRIES.search,
        tx,
      }).topCiting(CITATION_DIGEST_TOP_CITING),
    seed: "case-law",
    planMode: "covering-index",
    heapFetchMitigation: LANGUAGE_GROUP_HEAP_FETCHES,
    contract: planContracts["case-law.top-citing-decisions"],
  },
  {
    // The versions of one judgment: one bounded group read of its language
    // key, whatever the corpus holds. The limit is the overflow probe
    // `readBounded` adds to the ceiling `readDecisionWork` reads under.
    id: "case-law.decision-work",
    class: "point",
    role: "public-law-reader",
    build: (tx) =>
      decisionWorkQuery(tx, QUERY_PLAN_SAMPLE.caseLaw.decisionId).limit(
        boundedReadLimit(DECISION_WORK_MANIFESTATIONS_MAX),
      ),
    seed: "case-law",
    contract: planContracts["case-law.decision-work"],
  },
  {
    // A judgment held in several languages: one anchor range per version
    // under a merge on citation id, never every edge of the work.
    id: "case-law.citation-page-incoming-work",
    class: "page",
    role: "public-law-reader",
    build: (tx) =>
      decisionCitationPageQuery({
        doctrineAvailable: false,
        cursorId: undefined,
        work: sampleMultilingualWork,
        direction: "incoming",
        limit: citationPageSize,
        countries: CASE_LAW_SURFACE_COUNTRIES.search,
        tx,
      }),
    seed: "case-law",
    heapFetchMitigation: LANGUAGE_GROUP_HEAP_FETCHES,
    contract: planContracts["case-law.citation-page-incoming-work"],
  },
  {
    id: "case-law.citation-page-outgoing-work",
    class: "page",
    role: "public-law-reader",
    build: (tx) =>
      decisionCitationPageQuery({
        doctrineAvailable: false,
        cursorId: undefined,
        work: sampleMultilingualWork,
        direction: "outgoing",
        limit: citationPageSize,
        countries: CASE_LAW_SURFACE_COUNTRIES.search,
        tx,
      }),
    seed: "case-law",
    heapFetchMitigation: LANGUAGE_GROUP_HEAP_FETCHES,
    contract: planContracts["case-law.citation-page-outgoing-work"],
  },
  {
    id: "case-law.citation-summary-work",
    class: "aggregate",
    role: "public-law-reader",
    build: (tx) =>
      decisionCitationSummaryQuery({
        currentYear: 2026,
        work: sampleMultilingualWork,
        countries: CASE_LAW_SURFACE_COUNTRIES.search,
        tx,
      }).summary,
    seed: "case-law",
    heapFetchMitigation: LANGUAGE_GROUP_HEAP_FETCHES,
    contract: planContracts["case-law.citation-summary-work"],
  },
  {
    // A provision's cited-by page: its subtree of link rows is one
    // index-only range of the byte-ordered anchor index, never a walk of the
    // work's links, grouped per decision before any decision is read. The
    // seed concentrates thousands of link rows on this one subtree.
    // `citing-decisions-plan.db.test.ts` holds the decision and heap reads
    // to the page at two subtree sizes.
    id: "case-law.provision-citing-decisions",
    class: "page",
    role: "public-law-reader",
    build: (tx) =>
      citingDecisionsPageQuery({
        tx,
        conditions:
          citingDecisionConditions(
            {
              jurisdiction: QUERY_PLAN_SAMPLE.caseLaw.country,
              work: QUERY_PLAN_SAMPLE.caseLaw.provisionWork,
              anchor: QUERY_PLAN_SAMPLE.caseLaw.provisionAnchor,
            },
            citingJurisdictionScope(QUERY_PLAN_SAMPLE.caseLaw.country) ??
              panic("The query-plan country must be public"),
          ) ?? panic("The query-plan request names one work key"),
        cursor: null,
        sort: undefined,
        limit: citationPageSize,
      }),
    seed: "case-law",
    // The seeded subtree is two thirds of a small table, where a sequential
    // scan would win; the corpus table is many times the subtree.
    planMode: "covering-index",
    heapFetchMitigation: {
      type: "heapFetchBudget",
      rows: QUERY_PLAN_PROVISION_SUBTREE_ROWS,
      reason:
        "The subtree range visits at most one heap page per link row under the provision, and none on an all-visible page; it reads no decision.",
    },
    contract: planContracts["case-law.provision-citing-decisions"],
  },
  {
    id: "legislation.list",
    class: "page",
    role: "public-law-reader",
    build: (tx) =>
      buildListStatutesQuery(tx, {
        country: "CZE",
        query: {},
        limit: 20,
        cursor: null,
        asOf: legalDayAt(sql`${"CZE"}::text`),
      }),
    seed: "legislation",
    heapFetchMitigation: {
      type: "heapFetchBudget",
      // Two correlated covering SubPlans, about one row each, per listed row.
      rows: 2 * 21,
      reason:
        "Each version SubPlan run reads about one row, and the SubPlans run at most once per row under the outer Limit(21).",
    },
    contract: planContracts["legislation.list"],
  },
  {
    // The request path: a sum over the refreshed snapshot, never a walk of
    // the legislation corpus. A guarded-table scan here fails the contract.
    id: "legislation.facets",
    class: "aggregate",
    role: "public-law-reader",
    build: (tx) =>
      legislationFacetSnapshotQuery(
        tx,
        "CZE",
        LEGISLATION_DOCUMENT_TYPE_BUCKET_LIMIT + 1,
      ),
    seed: "legislation",
    heapFetchMitigation: {
      type: "snapshot",
      relation: "legislation_facet_counts",
    },
    contract: planContracts["legislation.facets"],
  },
  {
    // Served only by a database the scheduler has never refreshed.
    id: "legislation.facets-unrefreshed",
    class: "aggregate",
    role: "public-law-reader",
    build: (tx) => buildLegislationFacetsQuery(tx, "CZE"),
    seed: "legislation",
    contract: planContracts["legislation.facets-unrefreshed"],
  },
  {
    id: "legislation.facets-refresh",
    class: "aggregate",
    role: "root",
    build: (tx) => legislationFacetRefreshQuery(tx),
    seed: "legislation",
    contract: planContracts["legislation.facets-refresh"],
  },
  {
    // The coverage page's weekly figure: one stored row per source.
    id: PUBLIC_LAW_SHARED_QUERY.caseLawCoverageArrivals,
    class: "point",
    role: "public-law-reader",
    build: (tx) =>
      caseLawArrivalsSnapshotQuery(tx, {
        sourceIds: [QUERY_PLAN_SAMPLE.caseLaw.sourceId],
        now: new Date(QUERY_PLAN_SAMPLE.systemAudit.now),
      }),
    seed: "case-law",
    heapFetchMitigation: {
      type: "snapshot",
      relation: "case_law_source_arrivals",
    },
    contract: planContracts[PUBLIC_LAW_SHARED_QUERY.caseLawCoverageArrivals],
  },
  {
    // The scheduler scans one created_at range, then groups by source.
    id: "case-law.source-arrivals-refresh",
    class: "aggregate",
    role: "root",
    build: () =>
      sourceArrivalsRefreshQuery(new Date(QUERY_PLAN_SAMPLE.systemAudit.now)),
    seed: "case-law",
    contract: planContracts["case-law.source-arrivals-refresh"],
  },
  {
    id: "corpus-index.projection-erasure-claim",
    class: "page",
    role: "root",
    build: (tx) =>
      corpusProjectionErasureClaimQuery(tx, {
        family: "case_law",
        generation: QUERY_PLAN_SAMPLE.caseLaw.generation,
        limit: 64,
        scopedEntityIds: null,
      }),
    seed: "case-law",
    contract: planContracts["corpus-index.projection-erasure-claim"],
  },
  {
    // The erasure turn's walk of the named copies query_only replacements
    // wait behind, one desired index at a time: the partial replacement
    // index in its own order, once for each index's head to rank it and once
    // stopping at its share, never the generation.
    id: "corpus-index.projection-query-only-replacement-claim",
    class: "page",
    role: "root",
    build: (tx) =>
      corpusProjectionQueryOnlyReplacementClaimQuery(tx, {
        family: "case_law",
        generation: QUERY_PLAN_SAMPLE.caseLaw.generation,
        desiredIndexIds: [
          `${QUERY_PLAN_SAMPLE.caseLaw.generation}_cze`,
          `${QUERY_PLAN_SAMPLE.caseLaw.generation}_svk`,
        ],
        limit: 64,
        scopedEntityIds: null,
      }),
    seed: "case-law",
    contract:
      planContracts["corpus-index.projection-query-only-replacement-claim"],
  },
  {
    // The desired indexes that walk runs over: a loose scan of the same
    // index, one entry per distinct index id.
    id: "corpus-index.projection-query-only-replacement-index-ids",
    class: "page",
    role: "root",
    build: () =>
      corpusProjectionQueryOnlyReplacementIndexIdsQuery({
        family: "case_law",
        generation: QUERY_PLAN_SAMPLE.caseLaw.generation,
      }),
    seed: "case-law",
    contract:
      planContracts["corpus-index.projection-query-only-replacement-index-ids"],
  },
  {
    // Scheduler gauge: a bounded walk of one served generation's queue
    // index, never a count over the table.
    id: "case-law.freshness-pending-states",
    class: "page",
    role: "root",
    build: () =>
      caseLawFreshnessPendingStatesQuery(
        {
          family: "case_law",
          generation: QUERY_PLAN_SAMPLE.caseLaw.generation,
        },
        // Every seeded state is pending, so a walk allowed past the seed's
        // size costs as much as sorting it; a served generation's queue is a
        // small part of it, which this bound stands for.
        QUERY_PLAN_ROW_COUNT / 10,
      ),
    seed: "case-law",
    contract: planContracts["case-law.freshness-pending-states"],
  },
  {
    // Scheduler gauge: a bounded walk of the unproven-delete revision index,
    // each joined to the state naming it by primary key.
    id: "corpus-index.projection-unserved-at-risk-count",
    class: "page",
    role: "root",
    build: () =>
      corpusProjectionUnservedCountQuery("at_risk", {
        family: "case_law",
        generation: QUERY_PLAN_SAMPLE.caseLaw.generation,
      }),
    seed: "case-law",
    contract: planContracts["corpus-index.projection-unserved-at-risk-count"],
  },
  {
    // Scheduler gauge: a bounded walk of the absent-state index.
    id: "corpus-index.projection-unserved-absent-count",
    class: "page",
    role: "root",
    build: () =>
      corpusProjectionUnservedCountQuery("absent", {
        family: "case_law",
        generation: QUERY_PLAN_SAMPLE.caseLaw.generation,
      }),
    seed: "case-law",
    contract: planContracts["corpus-index.projection-unserved-absent-count"],
  },
  {
    id: "corpus-index.projection-unserved-at-risk-page",
    class: "page",
    role: "root",
    build: (tx) =>
      corpusProjectionUnservedPageQuery(tx, {
        family: "case_law",
        generation: QUERY_PLAN_SAMPLE.caseLaw.generation,
        kind: "at_risk",
        limit: 100,
        after: null,
      }),
    seed: "case-law",
    contract: planContracts["corpus-index.projection-unserved-at-risk-page"],
  },
  {
    id: "corpus-index.projection-unserved-absent-page",
    class: "page",
    role: "root",
    build: (tx) =>
      corpusProjectionUnservedPageQuery(tx, {
        family: "case_law",
        generation: QUERY_PLAN_SAMPLE.caseLaw.generation,
        kind: "absent",
        limit: 100,
        after: null,
      }),
    seed: "case-law",
    contract: planContracts["corpus-index.projection-unserved-absent-page"],
  },
  {
    // Operator read and flip gate: four bounded walks of the candidate's
    // partial queue indexes, each walked entity probed in both generations
    // by primary key.
    id: "corpus-index.flip-regressions",
    class: "page",
    role: "root",
    build: () =>
      corpusIndexFlipRegressionQuery(
        {
          family: "case_law",
          serving: QUERY_PLAN_SAMPLE.caseLaw.generation,
          candidate: FLIP_CANDIDATE_GENERATION,
        },
        Temporal.Instant.from("2026-01-01T00:00:00Z"),
      ),
    seed: "case-law",
    contract: planContracts["corpus-index.flip-regressions"],
  },
  {
    // The same walks less a given-up country's index, whose whole backlog is
    // read once more for copies the serving generation shows elsewhere.
    id: "corpus-index.flip-regressions-given-up",
    class: "page",
    role: "root",
    build: () =>
      corpusIndexFlipRegressionQuery(
        {
          family: "case_law",
          serving: QUERY_PLAN_SAMPLE.caseLaw.generation,
          candidate: FLIP_CANDIDATE_GENERATION,
        },
        Temporal.Instant.from("2026-01-01T00:00:00Z"),
        [
          {
            candidateIndexId: `${FLIP_CANDIDATE_GENERATION}_usa`,
            servingIndexId: `${QUERY_PLAN_SAMPLE.caseLaw.generation}_usa`,
          },
        ],
      ),
    seed: "case-law",
    heapFetchMitigation: {
      type: "heapFetchBudget",
      rows: 100_000,
      reason:
        "Operator-only, for one flip back: each state owed for a given-up country once, and heap visits are only for pages not yet all-visible.",
    },
    contract: planContracts["corpus-index.flip-regressions-given-up"],
  },
  {
    // The routes a generation's states name: one index probe per route.
    id: "corpus-index.named-routes",
    class: "page",
    role: "root",
    build: () =>
      corpusIndexNamedRoutesQuery({
        family: "case_law",
        generation: QUERY_PLAN_SAMPLE.caseLaw.generation,
      }),
    seed: "case-law",
    contract: planContracts["corpus-index.named-routes"],
  },
  {
    // The states naming a copy on each index asked for: one index range each.
    id: "corpus-index.named-copy-counts",
    class: "page",
    role: "root",
    build: () =>
      corpusIndexNamedCopyCountsQuery({
        family: "case_law",
        generation: QUERY_PLAN_SAMPLE.caseLaw.generation,
        indexIds: [
          `${QUERY_PLAN_SAMPLE.caseLaw.generation}_cze`,
          `${QUERY_PLAN_SAMPLE.caseLaw.generation}_svk`,
        ],
      }),
    seed: "case-law",
    heapFetchMitigation: {
      type: "heapFetchBudget",
      rows: 100_000,
      reason:
        "Operator-only, for one flip back: each copy of a given-up country once, and heap visits are only for pages not yet all-visible.",
    },
    contract: planContracts["corpus-index.named-copy-counts"],
  },
  {
    // One coverage page: the serving generation's states in primary-key
    // order, each probed in the candidate by primary key.
    id: "corpus-index.flip-coverage-page",
    class: "page",
    role: "root",
    build: () =>
      corpusIndexFlipCoveragePageQuery(
        {
          family: "case_law",
          serving: QUERY_PLAN_SAMPLE.caseLaw.generation,
          candidate: FLIP_CANDIDATE_GENERATION,
        },
        {
          after: null,
          limit: 1000,
        },
      ),
    seed: "case-law",
    heapFetchMitigation: {
      type: "heapFetchBudget",
      rows: 1000,
      reason:
        "Operator-only page: one candidate primary-key probe per serving copy the page walked, at most the page size, and heap visits are only for pages not yet all-visible.",
    },
    contract: planContracts["corpus-index.flip-coverage-page"],
  },
  {
    // Phase 1 of a flip: the applied-document census cursor, walked in
    // entity order so every fetch reads on from the last one.
    id: "corpus-index.flip-applied-census",
    class: "page",
    role: "root",
    build: () =>
      corpusIndexFlipAppliedCensusCursorQuery({
        family: "case_law",
        generation: QUERY_PLAN_SAMPLE.caseLaw.generation,
        indexId: `${QUERY_PLAN_SAMPLE.caseLaw.generation}_cze`,
      }),
    seed: "case-law",
    heapFetchMitigation: {
      type: "heapFetchBudget",
      rows: 10_000,
      reason:
        "Operator-only census: one state heap visit and one revision primary-key probe per applied state a fetch reads, at most the fetch size per statement.",
    },
    contract: planContracts["corpus-index.flip-applied-census"],
  },
  {
    // A change-log prune page: from the stored position up, below the
    // horizon, in key order, stopping at the page's row bound, never walking
    // the entries earlier pages deleted.
    id: "corpus-change-log.prune-window",
    class: "page",
    role: "root",
    build: (tx) =>
      corpusChangeLogPruneWindowQuery(tx, {
        after: "1200",
        horizon: "1800",
        limit: QUERY_PLAN_ROW_COUNT / 30,
      }),
    seed: "case-law",
    contract: planContracts["corpus-change-log.prune-window"],
  },
  {
    // Under the flip's fence: the serving states inserted since the walk's
    // insert watermark, through the insert-order index, and the listed ones,
    // each probed by primary key in both generations.
    id: "corpus-index.flip-behind-cursor",
    class: "page",
    role: "root",
    build: () =>
      corpusIndexFlipBehindCursorQuery(
        {
          family: "case_law",
          serving: QUERY_PLAN_SAMPLE.caseLaw.generation,
          candidate: FLIP_CANDIDATE_GENERATION,
        },
        {
          // Far above the seed's values, as a watermark is above all but the
          // few states inserted since the walk began.
          insertedAfter: Number.MAX_SAFE_INTEGER - 1,
          limit: 50_001,
          listed: ["0198e331-e578-7000-8000-000000000900"],
        },
      ),
    seed: "case-law",
    heapFetchMitigation: {
      type: "heapFetchBudget",
      rows: 50_000,
      reason:
        "Operator-only, under the flip's fence: one serving and one candidate primary-key probe per state inserted since the walk began or listed by it, at most the read's cap, and heap visits are only for pages not yet all-visible.",
    },
    contract: planContracts["corpus-index.flip-behind-cursor"],
  },
  {
    // A retired generation's history pages: each read starts at its keyset
    // through the kind's own index and stops at the page's row bound, never
    // re-reading the range earlier pages deleted.
    id: "corpus-index.retired-states-window",
    class: "page",
    role: "root",
    build: (tx) =>
      retiredStatesWindowQuery(tx, RETIRED_HISTORY_PLAN_TARGET, {
        after: QUERY_PLAN_SAMPLE.caseLaw.decisionId,
        limit: RETIRED_HISTORY_PLAN_PAGE,
      }),
    seed: "case-law",
    contract: planContracts["corpus-index.retired-states-window"],
  },
  {
    id: "corpus-index.retired-intents-window",
    class: "page",
    role: "root",
    build: (tx) =>
      retiredIntentsWindowQuery(tx, RETIRED_HISTORY_PLAN_TARGET, {
        after: {
          entityId: QUERY_PLAN_SAMPLE.caseLaw.decisionId,
          createdAt: "2024-01-01T00:00:00.000000Z",
        },
        limit: RETIRED_HISTORY_PLAN_PAGE,
      }),
    seed: "case-law",
    contract: planContracts["corpus-index.retired-intents-window"],
  },
  {
    id: "corpus-index.retired-delete-tasks-window",
    class: "page",
    role: "root",
    build: (tx) =>
      retiredDeleteTasksWindowQuery(tx, RETIRED_HISTORY_PLAN_TARGET, {
        after: {
          indexId: `${QUERY_PLAN_SAMPLE.caseLaw.generation}_cze`,
          deleteOpstamp: String(QUERY_PLAN_ROW_COUNT / 2),
        },
        limit: RETIRED_HISTORY_PLAN_PAGE,
      }),
    seed: "case-law",
    contract: planContracts["corpus-index.retired-delete-tasks-window"],
  },
  {
    id: "corpus-index.retired-revision-log-window",
    class: "page",
    role: "root",
    build: (tx) =>
      retiredRevisionLogWindowQuery(tx, RETIRED_HISTORY_PLAN_TARGET, {
        after: String(QUERY_PLAN_ROW_COUNT / 2),
        limit: RETIRED_HISTORY_PLAN_PAGE,
      }),
    seed: "case-law",
    contract: planContracts["corpus-index.retired-revision-log-window"],
  },
  {
    id: "corpus-storage.oldest-address-holds",
    class: "page",
    role: "root",
    build: (tx) =>
      oldestCorpusAddressHoldsQuery(
        tx,
        boundedReadLimit(CORPUS_ADDRESS_HOLDS_COUNTED),
      ),
    seed: "case-law",
    contract: planContracts["corpus-storage.oldest-address-holds"],
  },
  {
    id: "case-law.published-flag.decision-work",
    class: "point",
    role: "root",
    build: (tx) =>
      onPublishedFlag(
        decisionWorkQuery(tx, QUERY_PLAN_SAMPLE.caseLaw.decisionId).limit(
          boundedReadLimit(DECISION_WORK_MANIFESTATIONS_MAX),
        ),
      ),
    seed: "case-law",
    contract: planContracts["case-law.published-flag.decision-work"],
  },
  {
    // The search's keyed read of its candidates, with the columns its own
    // filters and court weights read.
    id: "case-law.published-flag.search-servable-candidate-revisions",
    class: "page",
    role: "root",
    build: (tx) =>
      onPublishedFlag(
        servableCandidateRevisionsStatement(tx, {
          body: { country: sampleCountry },
          courtWeights: courtWeightMapFromSeed(),
          generation: QUERY_PLAN_SAMPLE.caseLaw.generation,
          ids: QUERY_PLAN_SAMPLE.caseLaw.candidateIds,
        }),
      ),
    seed: "case-law",
    heapFetchMitigation: {
      type: "heapFetchBudget",
      rows: LIMITS.corpusIndexSearchCandidateLimit,
      reason:
        "The decisions of one scan round, probed by the id array the round reached, and heap visits are only for pages not yet all-visible.",
    },
    contract:
      planContracts[
        "case-law.published-flag.search-servable-candidate-revisions"
      ],
  },
  {
    id: "case-law.published-flag.docket-identity",
    class: "point",
    role: "root",
    build: (tx) =>
      onPublishedFlag(
        decisionIdsByIdentityQuery({
          country: QUERY_PLAN_SAMPLE.caseLaw.country,
          familyKey: null,
          identity: {
            type: "identifier",
            kind: "docket",
            jurisdiction: "CZE",
            value: "12 Cdo 3456/2021-7",
            family: "12 Cdo 3456/2021",
            selector: { kind: "sheet", value: "7" },
          },
          tx,
        }),
      ),
    seed: "case-law",
    contract: planContracts["case-law.published-flag.docket-identity"],
  },
  {
    id: "case-law.published-flag.sitemap-shard-read",
    class: "page",
    role: "root",
    build: (tx) =>
      onPublishedFlag(
        sitemapShardDecisionsQuery(tx, shardConditions, {
          start: {
            date: "2010-02-11",
            id: QUERY_PLAN_SAMPLE.caseLaw.decisionId,
          },
          end: null,
        })
          .orderBy(...SITEMAP_SHARD_DECISIONS_ORDER)
          .limit(boundedReadLimit(SITEMAP_RANGE_ROWS_CEILING)),
      ),
    seed: "case-law",
    heapFetchMitigation: {
      type: "heapFetchBudget",
      rows: boundedReadLimit(SITEMAP_RANGE_ROWS_CEILING),
      reason:
        "The same bounded range as case-law.sitemap-shard-read; each decision's language-group probes visit the heap only for pages not yet all-visible.",
    },
    contract: planContracts["case-law.published-flag.sitemap-shard-read"],
  },
  {
    // One descent of the court index per distinct court: the first court's,
    // then the recursive step's, which only a run of the walk plans.
    id: "case-law.published-flag.court-names",
    class: "point",
    role: "root",
    build: () =>
      onPublishedFlag(courtNamesQuery(QUERY_PLAN_SAMPLE.caseLaw.country)),
    seed: "case-law",
    planMode: "executed",
    contract: planContracts["case-law.published-flag.court-names"],
  },
  {
    // A language the country lacks: one it holds ends the probe at the first
    // row of any scan, while an absent one is told only by its key.
    id: "case-law.published-flag.language-membership",
    class: "point",
    role: "root",
    build: (tx) =>
      onPublishedFlag(
        caseLawLanguageMembershipQuery({
          tx,
          country: QUERY_PLAN_SAMPLE.caseLaw.country,
          language: "zz",
        }),
      ),
    seed: "case-law",
    planMode: "registered-sources",
    contract: planContracts["case-law.published-flag.language-membership"],
  },
  {
    // One source's day, as the ingestion invariant counts it.
    id: "case-law.published-flag.source-arrivals",
    class: "aggregate",
    role: "root",
    build: () => {
      const until = new Date(QUERY_PLAN_SAMPLE.systemAudit.now);
      return onPublishedFlag(
        sourceArrivalsCountSql({
          since: new Date(until.getTime() - DAY_IN_MS),
          sourceId: sql`${QUERY_PLAN_SAMPLE.caseLaw.sourceId}::uuid`,
          until,
        }),
      );
    },
    seed: "case-law",
    heapFetchMitigation: {
      type: "heapFetchBudget",
      rows: 100_000,
      reason:
        "Scheduler-only count of one source's arrivals in one window, read as one range of the index; heap visits are only for pages not yet all-visible.",
    },
    contract: planContracts["case-law.published-flag.source-arrivals"],
  },
  {
    id: "case-law.published-flag.decisions-list",
    class: "page",
    role: "root",
    build: (tx) => onPublishedFlag(flagListPage(tx, {})),
    seed: "case-law",
    contract: planContracts["case-law.published-flag.decisions-list"],
  },
  {
    id: "case-law.published-flag.decisions-list-court",
    class: "page",
    role: "root",
    build: (tx) =>
      onPublishedFlag(flagListPage(tx, { court: sampleListCourt })),
    seed: "case-law",
    // The seed's court holds fewer rows than a page, so its own costs read
    // them all and sort.
    planMode: "covering-index",
    contract: planContracts["case-law.published-flag.decisions-list-court"],
  },
  {
    id: "case-law.published-flag.decisions-list-language",
    class: "page",
    role: "root",
    build: (tx) =>
      onPublishedFlag(flagListPage(tx, { language: sampleListLanguage })),
    seed: "case-law",
    contract: planContracts["case-law.published-flag.decisions-list-language"],
  },
  {
    // A stated type is one folded key, so the walk is one range of the index.
    id: "case-law.published-flag.decisions-list-decision-type",
    class: "page",
    role: "root",
    build: (tx) =>
      onPublishedFlag(flagListPage(tx, { decisionType: "Stated type" })),
    seed: "case-law",
    // The planner takes no statistics of the folded type from a partial
    // index, so it expects a few rows of the seed whatever types it holds,
    // and its own costs read them all and sort.
    planMode: "covering-index",
    contract:
      planContracts["case-law.published-flag.decisions-list-decision-type"],
  },
  {
    id: "case-law.published-flag.provision-authority-walk",
    class: "page",
    role: "root",
    build: (tx) =>
      onPublishedFlag(
        provisionDecisionWalkQuery(tx, {
          body: {
            country: sampleCountry,
            provision: {
              work: QUERY_PLAN_SAMPLE.caseLaw.provisionWork,
              anchor: QUERY_PLAN_SAMPLE.caseLaw.provisionAnchor,
            },
          },
          generation: QUERY_PLAN_SAMPLE.caseLaw.generation,
          after: undefined,
          rank: {
            key: publishedCaseLawDecisions.citationAuthority,
            direction: desc,
          },
          budget: AUTHORITY_WALK_PLAN_BUDGET,
          stopAfter: LIMITS.caseLawSearchPageSizeDefault + 1,
        }),
      ),
    seed: "case-law",
    heapFetchMitigation: {
      type: "heapFetchBudget",
      rows: AUTHORITY_WALK_PLAN_BUDGET,
      reason:
        "One probe by id, and at most one of its citing links, per examined row of a budgeted walk; heap visits are only for pages not yet all-visible.",
    },
    contract: planContracts["case-law.published-flag.provision-authority-walk"],
  },
] as const satisfies readonly QueryPlanEntry[];

type SharedQueryDisposition =
  { type: "registered"; id: string } | { type: "excluded"; reason: string };

/** Explicit disposition for every shared query id; adding one requires a choice. */
export const PUBLIC_LAW_PLAN_DISPOSITION = {
  [PUBLIC_LAW_SHARED_QUERY.caseLawAnalysis]: {
    type: "excluded",
    reason: "Subject-id relational read has no standalone statement builder.",
  },
  [PUBLIC_LAW_SHARED_QUERY.caseLawBrowseFacets]: {
    type: "excluded",
    reason: "Facets come from the corpus-index provider, not PostgreSQL.",
  },
  [PUBLIC_LAW_SHARED_QUERY.caseLawCorpusIndexRehydration]: {
    type: "registered",
    id: PUBLIC_LAW_SHARED_QUERY.caseLawCorpusIndexRehydration,
  },
  [PUBLIC_LAW_SHARED_QUERY.caseLawCorpusStatus]: {
    type: "excluded",
    reason: "Status combines several separately built statements.",
  },
  [PUBLIC_LAW_SHARED_QUERY.caseLawCourtActivity]: {
    type: "excluded",
    reason:
      "Seed-sized partial-index stats cannot model a court's rows; court-activity-plan.db.test.ts measures the rows each lateral reads on a reparsed court.",
  },
  [PUBLIC_LAW_SHARED_QUERY.caseLawCourtCount]: {
    type: "excluded",
    reason:
      "Court count is a cached aggregate over the public-corpus court index.",
  },
  [PUBLIC_LAW_SHARED_QUERY.caseLawCourtWeights]: {
    type: "excluded",
    reason: "Reads the small court-weight configuration table.",
  },
  [PUBLIC_LAW_SHARED_QUERY.caseLawCoverageArrivals]: {
    type: "registered",
    id: PUBLIC_LAW_SHARED_QUERY.caseLawCoverageArrivals,
  },
  [PUBLIC_LAW_SHARED_QUERY.caseLawCoverageSummary]: {
    type: "excluded",
    reason:
      "SECURITY DEFINER hides the singleton lookup from EXPLAIN; coverage-summary.db.test.ts checks the one-statement budget at two corpus sizes and policy revocation.",
  },
  [PUBLIC_LAW_SHARED_QUERY.caseLawCoverageSources]: {
    type: "excluded",
    reason: "Coverage mixes source metadata and decision counts.",
  },
  [PUBLIC_LAW_SHARED_QUERY.caseLawDecisionRead]: {
    type: "registered",
    id: PUBLIC_LAW_SHARED_QUERY.caseLawDecisionRead,
  },
  [PUBLIC_LAW_SHARED_QUERY.caseLawDecisionTextPresence]: {
    type: "registered",
    id: PUBLIC_LAW_SHARED_QUERY.caseLawDecisionTextPresence,
  },
  [PUBLIC_LAW_SHARED_QUERY.caseLawFtsConfigs]: {
    type: "excluded",
    reason: "Reads the small FTS configuration table.",
  },
  [PUBLIC_LAW_SHARED_QUERY.caseLawLanguageAlternates]: {
    type: "excluded",
    reason: "Language-group array size changes the window query shape.",
  },
  [PUBLIC_LAW_SHARED_QUERY.caseLawNonRedistributableSources]: {
    type: "excluded",
    reason: "Reads the small source registry; two statements share this id.",
  },
  [PUBLIC_LAW_SHARED_QUERY.caseLawProviderSearchFacet]: {
    type: "excluded",
    reason: "Facet query depends on the corpus-index provider.",
  },
  [PUBLIC_LAW_SHARED_QUERY.caseLawProviderSearchHits]: {
    type: "excluded",
    reason: "Candidate hits depend on the corpus-index provider.",
  },
  [PUBLIC_LAW_SHARED_QUERY.caseLawSearchFacet]: {
    type: "excluded",
    reason: "Facet SQL varies by filter and facet kind.",
  },
  [PUBLIC_LAW_SHARED_QUERY.caseLawSearchHits]: {
    type: "excluded",
    reason: "Search SQL varies by rank, cursor and filter profile.",
  },
  [PUBLIC_LAW_SHARED_QUERY.caseLawSearchTotal]: {
    type: "excluded",
    reason: "Search total SQL varies by filter profile.",
  },
  [PUBLIC_LAW_SHARED_QUERY.caseLawSourceHealth]: {
    type: "excluded",
    reason:
      "Reads the small source registry with its maintained population counts.",
  },
  [PUBLIC_LAW_SHARED_QUERY.legislationNonRedistributableSources]: {
    type: "excluded",
    reason: "Reads the small legislation source registry.",
  },
  [PUBLIC_LAW_SHARED_QUERY.legislationSearchHits]: {
    type: "excluded",
    reason: "FTS query varies by term and cursor profile.",
  },
} as const satisfies Record<PublicLawSharedQuery, SharedQueryDisposition>;
