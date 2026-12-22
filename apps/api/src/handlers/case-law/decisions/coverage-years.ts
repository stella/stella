import type { SQL } from "drizzle-orm";
import { and, eq, inArray, not, sql } from "drizzle-orm";

import {
  ADAPTER_KEYS,
  type AdapterKey,
  BR_TST_PRECEDENTS_SLICE,
  CASE_LAW_SOURCE_ROWS_BOUND,
  CZ_NS_SBIRKA_VAZNY_SLICE,
} from "@stll/case-law-ingestion-core/ingestion-constants";
import { Temporal } from "@stll/time";

import { anyOf } from "@/api/db/predicates";
import { caseLawCoverageSlices } from "@/api/db/schema";
import { readPublicationCoverageRows } from "@/api/handlers/case-law/ingestion/coverage-ledger";
import type { SafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadTransaction } from "@/api/lib/case-law-public-read-db";
import { PUBLICATION_COVERAGE_BASIS } from "@/api/lib/case-law/publication-coverage-contract";
import {
  CZ_US_FIRST_PUBLICATION_SLICE,
  latestClosedPublicationMonth,
  PUBLICATION_RANGE_PREFIX,
  publicationCoverageLeaves,
  type PublicationCoverageRow,
  publicationMonthKey,
  publicationMonths,
  publicationRangeLabel,
} from "@/api/lib/case-law/publication-ranges";
import { readBounded } from "@/api/lib/db/read-bounded";

type PublicationRecheck = {
  slice: string;
  type: "recheck-incomplete" | "needs-wider-budget";
  proofObservedAt: string | null;
  incompleteSince: string;
};

type PublicationProofSummary = {
  /** Oldest proof used by these counts. */
  proofObservedAt?: string | undefined;
  provedWithIncompleteRecheck?: number | undefined;
  needsWiderBudgetSlices?: number | undefined;
};

type CaseLawCoverageYear = (
  | { year: number; type: "complete" }
  | { year: number; type: "rechecks_incomplete" }
  | { year: number; type: "gaps"; missing: number; shortSlices: number }
  | {
      year: number;
      type: "unlisted";
      missing: number;
      shortSlices: number;
      unlistedSlices: number;
      cannotFitSlices?: number | undefined;
      notYetSurveyedSlices?: number | undefined;
    }
  | {
      year: number;
      type: "not_yet_surveyed";
      missing: number;
      shortSlices: number;
      notYetSurveyedSlices: number;
    }
) &
  PublicationProofSummary & {
    incompleteRechecks?: PublicationRecheck[] | undefined;
  };

export type CaseLawKnownGaps =
  | {
      type: "reconciled";
      basis?: typeof PUBLICATION_COVERAGE_BASIS | undefined;
      summary: PublicationProofSummary & {
        missing: number;
        shortSlices: number;
        unlistedSlices: number;
        notYetSurveyedSlices?: number | undefined;
      };
      years: readonly CaseLawCoverageYear[];
    }
  | { type: "not_reconciled"; reason: string };

/**
 * How far a source's listing was compared with the corpus, slice by slice,
 * and what that comparison found missing.
 */
export type SourceReconciliation =
  | { type: "whole"; missing: number }
  | { type: "partial"; missing: number }
  | { type: "none" };

/**
 * A slice that failed, waits for its first walk or a recheck is not compared.
 * A whole publication-month ledger means every closed month from the first
 * was compared. The current month contributes to the publisher total but is
 * still open, so equal totals can hide offsetting discrepancies there.
 * A month never walked counts as not surveyed. A year-prefix ledger holds
 * only the slices walked so far and omits undated ones. It cannot reveal
 * a year nobody walked, so it is at most partial.
 */
export const sourceReconciliationOf = (
  knownGaps: CaseLawKnownGaps,
): SourceReconciliation => {
  if (knownGaps.type === "not_reconciled") {
    return { type: "none" };
  }
  const { basis, summary } = knownGaps;
  const open =
    summary.unlistedSlices +
    (summary.notYetSurveyedSlices ?? 0) +
    (summary.provedWithIncompleteRecheck ?? 0);
  return {
    type:
      basis === PUBLICATION_COVERAGE_BASIS && open === 0 ? "whole" : "partial",
    missing: summary.missing,
  };
};

type CoverageSliceGrammar =
  | {
      readonly type: "year-prefix";
      /**
       * Slices of the source that cover no year: a set the publisher lists
       * whole. They stay in the ledger and its operator reads; the per-year
       * table has no year to place them under, so it leaves them out rather
       * than reading the whole source as off its grammar.
       */
      readonly undated: readonly string[];
    }
  | { readonly type: "not-reconciled"; readonly reason: string };

const YEAR_PREFIX_SLICE = {
  type: "year-prefix",
  undated: [],
} as const satisfies CoverageSliceGrammar;
const NOT_DATE_SLICED = {
  type: "not-reconciled",
  reason: "The source listing is not partitioned into calendar-date slices.",
} as const satisfies CoverageSliceGrammar;

/**
 * The grammar that turns each adapter's durable slice key into a calendar
 * year. This is total so a newly registered adapter cannot have slices
 * silently omitted from public completeness reporting.
 */
const COVERAGE_SLICE_GRAMMAR = {
  [ADAPTER_KEYS.CZ_REGIONAL]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.CZ_NS]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.CZ_NSS]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.CZ_US]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.CZ_UOHS]: NOT_DATE_SLICED,
  [ADAPTER_KEYS.BR_TST]: {
    type: "year-prefix",
    undated: [BR_TST_PRECEDENTS_SLICE],
  },
  [ADAPTER_KEYS.SK_COURTS]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.SK_US]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.PL_COURTS]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.PL_SN]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.PL_KIO]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.ES_TC_BOE]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.PL_TK]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.PL_NSA]: NOT_DATE_SLICED,
  [ADAPTER_KEYS.PL_NCOURT]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.AT_COURTS]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.IT_CONSTITUTIONAL]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.AT_VFGH]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.AT_VWGH]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.AT_BVWG]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.AT_LVWG]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.AT_ASYLGH]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.AT_UBAS]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.AT_UVS]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.AT_VERG]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.AT_UMSE]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.AT_BKS]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.AT_FINDOK]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.EU_ECJ]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.COE_ECHR]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.HU_BHGY]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.UK_FCL]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.PL_KIS]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.PL_UODO]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.PL_UOKIK]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.BR_TJDFT]: YEAR_PREFIX_SLICE,
  [ADAPTER_KEYS.CZ_NS_SBIRKA]: {
    type: "year-prefix",
    undated: [CZ_NS_SBIRKA_VAZNY_SLICE],
  },
  [ADAPTER_KEYS.CZ_ISIR]: {
    type: "not-reconciled",
    reason:
      "The register's feed is partitioned into action-id blocks, not calendar years.",
  },
} as const satisfies Record<AdapterKey, CoverageSliceGrammar>;

const COVERAGE_SLICE_GRAMMAR_BY_KEY: ReadonlyMap<string, CoverageSliceGrammar> =
  new Map(Object.entries(COVERAGE_SLICE_GRAMMAR));

/** Four decimal digits are the entire declared year key space. */
export const CASE_LAW_COVERAGE_YEARS_PER_SOURCE_BOUND = 10_000;
const COVERAGE_YEAR_ROWS_BOUND =
  CASE_LAW_SOURCE_ROWS_BOUND * CASE_LAW_COVERAGE_YEARS_PER_SOURCE_BOUND;

type CoverageYearAggregate = PublicationProofSummary & {
  year: number;
  missing: number;
  shortSlices: number;
  unlistedSlices: number;
  cannotFitSlices?: number;
  notYetSurveyedSlices?: number;
  incompleteRechecks?: PublicationRecheck[];
};

const oldestProof = (
  left: string | undefined,
  right: string | undefined,
): string | undefined =>
  left === undefined || (right !== undefined && right < left) ? right : left;

export const summarizeCaseLawCoverageYears = (
  rows: readonly CoverageYearAggregate[],
): Extract<CaseLawKnownGaps, { type: "reconciled" }> => {
  let missing = 0;
  let shortSlices = 0;
  let unlistedSlices = 0;
  let notYetSurveyedSlices = 0;
  let proofObservedAt: string | undefined;
  let provedWithIncompleteRecheck = 0;
  let needsWiderBudgetSlices = 0;
  const years: CaseLawCoverageYear[] = [];

  for (const row of rows) {
    missing += row.missing;
    shortSlices += row.shortSlices;
    unlistedSlices += row.unlistedSlices;
    const unsurveyed = row.notYetSurveyedSlices ?? 0;
    const incomplete = row.provedWithIncompleteRecheck ?? 0;
    const needsWiderBudget = row.needsWiderBudgetSlices ?? 0;
    const cannotFit = row.cannotFitSlices ?? 0;
    notYetSurveyedSlices += unsurveyed;
    proofObservedAt = oldestProof(proofObservedAt, row.proofObservedAt);
    provedWithIncompleteRecheck += incomplete;
    needsWiderBudgetSlices += needsWiderBudget;
    const proof = {
      ...(row.proofObservedAt === undefined
        ? {}
        : { proofObservedAt: row.proofObservedAt }),
      ...(incomplete > 0 ? { provedWithIncompleteRecheck: incomplete } : {}),
      ...(needsWiderBudget > 0
        ? { needsWiderBudgetSlices: needsWiderBudget }
        : {}),
      ...(row.incompleteRechecks === undefined
        ? {}
        : { incompleteRechecks: row.incompleteRechecks }),
    };
    // A slice with no reported count is one whose listing walk failed (the
    // ledger's counted-or-failed check). Why it failed is operator state:
    // the walk error text never leaves the ledger.
    if (row.unlistedSlices > 0) {
      years.push({
        ...proof,
        year: row.year,
        type: "unlisted",
        missing: row.missing,
        shortSlices: row.shortSlices,
        unlistedSlices: row.unlistedSlices,
        ...(unsurveyed > 0 ? { notYetSurveyedSlices: unsurveyed } : {}),
        ...(cannotFit > 0 ? { cannotFitSlices: cannotFit } : {}),
      });
      continue;
    }
    if (unsurveyed > 0) {
      years.push({
        ...proof,
        year: row.year,
        type: "not_yet_surveyed",
        missing: row.missing,
        shortSlices: row.shortSlices,
        notYetSurveyedSlices: unsurveyed,
      });
      continue;
    }
    if (row.missing > 0) {
      years.push({
        ...proof,
        year: row.year,
        type: "gaps",
        missing: row.missing,
        shortSlices: row.shortSlices,
      });
      continue;
    }
    years.push({
      ...proof,
      year: row.year,
      type: incomplete > 0 ? "rechecks_incomplete" : "complete",
    });
  }

  return {
    type: "reconciled",
    summary: {
      missing,
      shortSlices,
      unlistedSlices,
      ...(notYetSurveyedSlices > 0 ? { notYetSurveyedSlices } : {}),
      ...(proofObservedAt === undefined ? {} : { proofObservedAt }),
      ...(provedWithIncompleteRecheck > 0
        ? { provedWithIncompleteRecheck }
        : {}),
      ...(needsWiderBudgetSlices > 0 ? { needsWiderBudgetSlices } : {}),
    },
    years,
  };
};

type CoverageSource = {
  id: SafeId<"caseLawSource">;
  adapterKey: string;
};

export const summarizePublicationCoverage = (
  rows: readonly PublicationCoverageRow[],
  now: Date,
): CaseLawKnownGaps => {
  const years = new Map<number, CoverageYearAggregate>();
  const roots = publicationMonths(
    CZ_US_FIRST_PUBLICATION_SLICE,
    publicationMonthKey(latestClosedPublicationMonth(now)),
  );
  const ledger = new Map<string, PublicationCoverageRow>();
  for (const row of rows) {
    ledger.set(row.slice, row);
  }
  for (const {
    slice,
    row,
    cannotFit,
    recheck,
    needsWiderBudget,
  } of publicationCoverageLeaves(roots, ledger)) {
    const start = PUBLICATION_RANGE_PREFIX.length;
    const year = Temporal.PlainYearMonth.from(
      slice.slice(start, start + 7),
    ).year;
    const counts: CoverageYearAggregate = years.get(year) ?? {
      year,
      missing: 0,
      shortSlices: 0,
      unlistedSlices: 0,
    };
    const proofObservedAt =
      typeof row?.reported === "number" && row.collected !== null
        ? row.checkedAt.toISOString()
        : null;
    if (recheck !== undefined && proofObservedAt !== null) {
      counts.incompleteRechecks ??= [];
      counts.incompleteRechecks.push({
        slice: publicationRangeLabel(slice),
        type: needsWiderBudget ? "needs-wider-budget" : "recheck-incomplete",
        proofObservedAt,
        incompleteSince: recheck.checkedAt.toISOString(),
      });
    }
    if (needsWiderBudget) {
      counts.needsWiderBudgetSlices = (counts.needsWiderBudgetSlices ?? 0) + 1;
    }
    if (proofObservedAt !== null) {
      counts.proofObservedAt = oldestProof(
        counts.proofObservedAt,
        proofObservedAt,
      );
      if (recheck !== undefined) {
        counts.provedWithIncompleteRecheck =
          (counts.provedWithIncompleteRecheck ?? 0) + 1;
      }
    }
    if (row === undefined) {
      counts.notYetSurveyedSlices = (counts.notYetSurveyedSlices ?? 0) + 1;
    } else if (cannotFit || row.reported === null || row.collected === null) {
      counts.unlistedSlices += 1;
      if (cannotFit) {
        counts.cannotFitSlices = (counts.cannotFitSlices ?? 0) + 1;
      }
    } else if (row.reported > row.collected) {
      counts.missing += row.reported - row.collected;
      counts.shortSlices += 1;
    }
    years.set(year, counts);
  }
  return {
    ...summarizeCaseLawCoverageYears([...years.values()].toReversed()),
    basis: PUBLICATION_COVERAGE_BASIS,
  };
};

/** One grouped, bounded ledger read for all requested sources. */
export const readCaseLawCoverageYearsQuery = async (
  tx: CaseLawPublicReadTransaction,
  sources: readonly CoverageSource[],
  now: Date = new Date(),
): Promise<ReadonlyMap<string, CaseLawKnownGaps>> => {
  const result = new Map<string, CaseLawKnownGaps>();
  const reconciledSourceIds: SafeId<"caseLawSource">[] = [];
  const undatedSlices: SQL[] = [];

  const publicationSource = sources.find(
    ({ adapterKey }) => adapterKey === ADAPTER_KEYS.CZ_US,
  );
  if (publicationSource !== undefined) {
    const read = await readPublicationCoverageRows(tx, publicationSource.id);
    result.set(
      String(publicationSource.id),
      read.type === "overflow"
        ? {
            type: "not_reconciled",
            reason:
              "The publication range ledger exceeds the coverage read bound.",
          }
        : summarizePublicationCoverage(read.rows, now),
    );
  }

  for (const source of sources) {
    if (source.adapterKey === ADAPTER_KEYS.CZ_US) {
      continue;
    }
    const grammar = COVERAGE_SLICE_GRAMMAR_BY_KEY.get(source.adapterKey);
    if (grammar === undefined) {
      result.set(String(source.id), {
        type: "not_reconciled",
        reason: "The source adapter has no declared slice grammar.",
      });
      continue;
    }
    if (grammar.type === "not-reconciled") {
      result.set(String(source.id), {
        type: "not_reconciled",
        reason: grammar.reason,
      });
      continue;
    }
    reconciledSourceIds.push(source.id);
    if (grammar.undated.length > 0) {
      undatedSlices.push(
        and(
          eq(caseLawCoverageSlices.sourceId, source.id),
          inArray(caseLawCoverageSlices.slice, [...grammar.undated]),
        ) ?? sql`false`,
      );
    }
  }

  if (reconciledSourceIds.length === 0) {
    return result;
  }

  const sliceYear = sql<number | null>`CASE
    WHEN ${caseLawCoverageSlices.slice} ~ '^[0-9]{4}($|[-])'
      THEN left(${caseLawCoverageSlices.slice}, 4)::integer
    ELSE NULL
  END`;
  const read = await readBounded(
    tx
      .select({
        sourceId: caseLawCoverageSlices.sourceId,
        year: sliceYear,
        missing: sql<number>`coalesce(sum(greatest(${caseLawCoverageSlices.reported} - ${caseLawCoverageSlices.collected}, 0)), 0)::integer`,
        shortSlices: sql<number>`count(*) FILTER (WHERE ${caseLawCoverageSlices.collected} < ${caseLawCoverageSlices.reported})::integer`,
        unlistedSlices: sql<number>`count(*) FILTER (WHERE ${caseLawCoverageSlices.reported} IS NULL)::integer`,
      })
      .from(caseLawCoverageSlices)
      .where(
        and(
          inArray(caseLawCoverageSlices.sourceId, reconciledSourceIds),
          undatedSlices.length === 0
            ? undefined
            : not(anyOf(undatedSlices) ?? sql`false`),
        ),
      )
      .groupBy(caseLawCoverageSlices.sourceId, sliceYear)
      .orderBy(caseLawCoverageSlices.sourceId, sliceYear),
    COVERAGE_YEAR_ROWS_BOUND,
  );
  if (read.type === "overflow") {
    // A truncated ledger cannot be summarized: no source claims a count.
    for (const sourceId of reconciledSourceIds) {
      result.set(String(sourceId), {
        type: "not_reconciled",
        reason: "The slice ledger exceeds the coverage read bound.",
      });
    }
    return result;
  }
  const rows = read.rows;
  const bySource = new Map<string, CoverageYearAggregate[]>();
  for (const row of rows) {
    if (row.year === null) {
      result.set(row.sourceId, {
        type: "not_reconciled",
        reason:
          "A recorded slice does not match the adapter's declared grammar.",
      });
      continue;
    }
    const aggregate = {
      year: row.year,
      missing: row.missing,
      shortSlices: row.shortSlices,
      unlistedSlices: row.unlistedSlices,
    };
    const aggregates = bySource.get(row.sourceId);
    if (aggregates === undefined) {
      bySource.set(row.sourceId, [aggregate]);
      continue;
    }
    aggregates.push(aggregate);
  }
  for (const sourceId of reconciledSourceIds) {
    if (result.has(String(sourceId))) {
      continue;
    }
    const aggregates = bySource.get(String(sourceId));
    result.set(
      String(sourceId),
      aggregates === undefined
        ? {
            type: "not_reconciled",
            reason: "The source has not recorded any coverage slices.",
          }
        : summarizeCaseLawCoverageYears(aggregates),
    );
  }
  return result;
};
