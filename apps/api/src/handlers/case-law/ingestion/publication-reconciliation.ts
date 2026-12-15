import { panic } from "better-result";

import type { SourceSliceWalk } from "@stll/case-law-ingestion-core/ingestion-types";

import type { ScopedDb } from "@/api/db/safe-db-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  isPublicationMonth,
  PUBLICATION_WIDE_LISTING_FAILED,
  publicationCoverageLeaves,
  publicationMonthKey,
  publicationMonths,
} from "@/api/lib/case-law/publication-ranges";
import { countTerminalReconciliationItemsBySlice } from "@/api/lib/legal-search/reconciliation-store";
import { isRecord } from "@/api/lib/type-guards";

import { readPublicationCoverageRows } from "./coverage-ledger";
import {
  RECONCILIATION_FAILED_SLICE_RETRY_MS,
  RECONCILIATION_SETTLED_RECHECK_MS,
  RECONCILIATION_SLICE_STALE_MS,
  selectReconciliationWorkUnit,
  tipWindowSlices,
} from "./reconciliation-plan";

/** An existing year floor requires an explicit translation by the operator. */
export const publicationFloorConfig = (config: unknown): unknown => {
  if (!isRecord(config) || !isRecord(config["reconciliation"])) {
    return config;
  }
  const reconciliation = config["reconciliation"];
  const month = reconciliation["publicationFirstMonth"];
  return month === undefined
    ? config
    : {
        ...config,
        reconciliation: {
          ...reconciliation,
          firstSlice:
            typeof month === "string" && isPublicationMonth(month)
              ? publicationMonthKey(month)
              : "invalid publication month",
        },
      };
};

type CountedPublicationRange = {
  slice: string;
  checkedAt: Date;
  reported: number;
  collected: number;
};

type PublicationLeaf = ReturnType<typeof publicationCoverageLeaves>[number];

const classifyPublicationRange = (
  {
    slice,
    row,
    cannotFit,
    cannotFitAt,
    wideDay,
    recheck,
    needsWiderBudget,
  }: PublicationLeaf,
  terminal: number,
  now: Date,
  { isTip, held }: { isTip: boolean; held: boolean },
) => {
  const checkedAt = recheck?.proofObservedAt ?? row?.checkedAt;
  if (held) {
    return { type: "waiting" } as const;
  }
  if (
    cannotFitAt !== undefined &&
    row?.slice === slice &&
    typeof row.walkError === "string" &&
    checkedAt !== undefined
  ) {
    return {
      type: "failed",
      slice,
      checkedAt: new Date(
        Math.max(
          row.checkedAt.getTime(),
          checkedAt.getTime(),
          cannotFitAt.getTime(),
        ),
      ),
      wideDay,
    } as const;
  }
  if (needsWiderBudget && checkedAt !== undefined) {
    return row?.walkError === PUBLICATION_WIDE_LISTING_FAILED &&
      now.getTime() - checkedAt.getTime() < RECONCILIATION_FAILED_SLICE_RETRY_MS
      ? ({ type: "waiting" } as const)
      : ({ type: "wide-retry", slice, checkedAt } as const);
  }
  const staleBefore = now.getTime() - RECONCILIATION_SLICE_STALE_MS;
  if (isTip && (checkedAt === undefined || checkedAt.getTime() < staleBefore)) {
    return { type: "tip", slice, checkedAt, wideDay } as const;
  }
  if (cannotFit || row === undefined || checkedAt === undefined) {
    return { type: "sweep", slice, wideDay } as const;
  }
  if (
    typeof row.walkError === "string" ||
    row.reported === null ||
    row.collected === null
  ) {
    return { type: "failed", slice, checkedAt, wideDay } as const;
  }
  if (isTip) {
    return { type: "waiting" } as const;
  }
  const counted = {
    slice,
    checkedAt,
    reported: row.reported,
    collected: row.collected,
  };
  if (row.collected + terminal < row.reported) {
    return checkedAt.getTime() < staleBefore
      ? ({ type: "short", row: { ...counted, terminal }, wideDay } as const)
      : ({ type: "waiting" } as const);
  }
  return { type: "settled-recheck", row: counted, wideDay } as const;
};

const earlier = <T extends { checkedAt: Date }>(
  current: T | null,
  candidate: T,
): T =>
  current === null || candidate.checkedAt < current.checkedAt
    ? candidate
    : current;

export const planPublicationUnit = async ({
  scopedDb,
  sourceId,
  walk,
  now,
  heldSlices,
  hasDueParkedItems,
}: {
  scopedDb: ScopedDb;
  sourceId: SafeId<"caseLawSource">;
  walk: SourceSliceWalk;
  now: Date;
  heldSlices: ReadonlySet<string>;
  hasDueParkedItems: boolean;
}) => {
  if (hasDueParkedItems) {
    return { type: "parked-retries" } as const;
  }
  const read = await scopedDb(
    async (tx) => await readPublicationCoverageRows(tx, sourceId, true),
  );
  if (read.type === "overflow") {
    return panic("Publication range ledger exceeds its bound");
  }
  const rows = new Map(read.rows.map((row) => [row.slice, row]));
  const months = publicationMonths(walk.firstSlice, walk.sliceOf(now));
  const leaves = publicationCoverageLeaves(months, rows);
  const tipSlices = new Set(
    publicationCoverageLeaves(tipWindowSlices(walk, now), rows).map(
      ({ slice }) => slice,
    ),
  );
  const terminal = await countTerminalReconciliationItemsBySlice(scopedDb, {
    sourceId,
    slices: leaves.flatMap(({ row, slice }) =>
      row?.collected !== undefined &&
      row.collected !== null &&
      row.reported !== null &&
      row.collected < row.reported
        ? [slice]
        : [],
    ),
  });
  const tipCheckedAt = new Map<string, Date>();
  const dueTips: string[] = [];
  const wideSlices = new Set<string>();
  const unsettledShortSlices: (CountedPublicationRange & {
    terminal: number;
  })[] = [];
  let wideRetry: { slice: string; checkedAt: Date } | null = null;
  let failedCandidate: { slice: string; checkedAt: Date } | null = null;
  let recheckCandidate: CountedPublicationRange | null = null;
  let sweepSlice: string | null = null;
  for (const leaf of leaves) {
    const classified = classifyPublicationRange(
      leaf,
      terminal.get(leaf.slice) ?? 0,
      now,
      { isTip: tipSlices.has(leaf.slice), held: heldSlices.has(leaf.slice) },
    );
    if ("wideDay" in classified && classified.wideDay) {
      wideSlices.add(leaf.slice);
    }
    switch (classified.type) {
      case "tip":
        dueTips.push(classified.slice);
        if (classified.checkedAt !== undefined) {
          tipCheckedAt.set(classified.slice, classified.checkedAt);
        }
        break;
      case "wide-retry":
        wideRetry = earlier(wideRetry, classified);
        break;
      case "sweep":
        sweepSlice ??= classified.slice;
        break;
      case "failed":
        failedCandidate = earlier(failedCandidate, classified);
        break;
      case "short":
        unsettledShortSlices.push(classified.row);
        break;
      case "settled-recheck":
        recheckCandidate = earlier(recheckCandidate, classified.row);
        break;
      case "waiting":
        break;
      default:
        classified satisfies never;
        panic("Unknown publication range classification");
    }
  }
  const unit = selectReconciliationWorkUnit({
    now,
    hasDueParkedItems: false,
    parkedRetriesReadListing: false,
    tipSlices: dueTips,
    tipCheckedAt,
    wideRetrySlice: wideRetry?.slice,
    unsettledShortSlices: unsettledShortSlices.toSorted(
      (left, right) => left.checkedAt.getTime() - right.checkedAt.getTime(),
    ),
    failedCandidate,
    sweepSlice,
    recheckCandidate,
    slicesHeldForRetry: heldSlices,
    staleAfterMs: RECONCILIATION_SLICE_STALE_MS,
    failedRetryAfterMs: RECONCILIATION_FAILED_SLICE_RETRY_MS,
    recheckAfterMs: RECONCILIATION_SETTLED_RECHECK_MS,
  });
  if (unit.type !== "slice" || unit.publicationWideListing === true) {
    return unit;
  }
  return {
    ...unit,
    publicationWideListing: wideSlices.has(unit.slice),
  };
};
