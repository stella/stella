import { panic } from "better-result";

import type { SourceReconciliation } from "@stll/case-law-ingestion-core/ingestion-types";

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

export const classifyCountedPublicationRange = (
  row: CountedPublicationRange,
  terminal: number,
  staleBefore: number,
  isTip: boolean,
) => {
  if (row.collected + terminal < row.reported) {
    return row.checkedAt.getTime() < staleBefore
      ? ({ type: "short", row: { ...row, terminal } } as const)
      : ({ type: "waiting" } as const);
  }
  return isTip
    ? ({ type: "settled-tip" } as const)
    : ({ type: "settled-recheck", row } as const);
};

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
  walk: SourceReconciliation;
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
  const unavailable = new Set(heldSlices);
  let wideRetry: { slice: string; attemptedAt: number } | undefined;
  for (const { slice, needsWiderBudget, recheck, row } of leaves) {
    if (needsWiderBudget) {
      unavailable.add(slice);
      if (heldSlices.has(slice) || recheck === undefined) {
        continue;
      }
      const attemptedAt = (
        recheck.proofObservedAt ?? recheck.checkedAt
      ).getTime();
      if (
        row?.walkError === PUBLICATION_WIDE_LISTING_FAILED &&
        now.getTime() - attemptedAt < RECONCILIATION_FAILED_SLICE_RETRY_MS
      ) {
        continue;
      }
      if (wideRetry === undefined || attemptedAt < wideRetry.attemptedAt) {
        wideRetry = { slice, attemptedAt };
      }
    }
  }
  const tips = publicationCoverageLeaves(tipWindowSlices(walk, now), rows);
  const tipSlices = new Set(tips.map(({ slice }) => slice));
  const attempted = leaves.flatMap(({ row, slice, recheck }) =>
    row === undefined
      ? []
      : [
          {
            ...row,
            slice,
            checkedAt: recheck?.proofObservedAt ?? row.checkedAt,
          },
        ],
  );
  const oldest = attempted
    .filter(({ slice }) => !unavailable.has(slice))
    .toSorted(
      (left, right) => left.checkedAt.getTime() - right.checkedAt.getTime(),
    );
  const failed = oldest.find(({ walkError }) => typeof walkError === "string");
  const counted = oldest.flatMap(
    ({ slice, checkedAt, reported, collected, walkError }) =>
      reported === null || collected === null || typeof walkError === "string"
        ? []
        : [{ slice, checkedAt, reported, collected }],
  );
  const staleBefore = now.getTime() - RECONCILIATION_SLICE_STALE_MS;
  const terminal = await countTerminalReconciliationItemsBySlice(scopedDb, {
    sourceId,
    slices: counted.flatMap(({ slice, collected, reported }) =>
      collected < reported ? [slice] : [],
    ),
  });
  const unsettledShortSlices = [];
  let recheckCandidate: CountedPublicationRange | null = null;
  for (const row of counted) {
    const classified = classifyCountedPublicationRange(
      row,
      terminal.get(row.slice) ?? 0,
      staleBefore,
      tipSlices.has(row.slice),
    );
    switch (classified.type) {
      case "short":
        unsettledShortSlices.push(classified.row);
        break;
      case "settled-recheck":
        recheckCandidate ??= classified.row;
        break;
      case "waiting":
      case "settled-tip":
        break;
      default:
        classified satisfies never;
        panic("Unknown counted publication range classification");
    }
  }
  const unit = selectReconciliationWorkUnit({
    now,
    hasDueParkedItems: false,
    tipSlices: [...tipSlices],
    tipCheckedAt: new Map(
      attempted.map(({ slice, checkedAt }) => [slice, checkedAt]),
    ),
    wideRetrySlice: wideRetry?.slice,
    unsettledShortSlices,
    failedCandidate: failed ?? null,
    sweepSlice:
      leaves.find(
        ({ row, slice, wideDay }) =>
          (row === undefined || (wideDay && row.slice !== slice)) &&
          !unavailable.has(slice),
      )?.slice ?? null,
    recheckCandidate,
    slicesHeldForRetry: unavailable,
    staleAfterMs: RECONCILIATION_SLICE_STALE_MS,
    failedRetryAfterMs: RECONCILIATION_FAILED_SLICE_RETRY_MS,
    recheckAfterMs: RECONCILIATION_SETTLED_RECHECK_MS,
  });
  if (unit.type !== "slice" || unit.publicationWideListing === true) {
    return unit;
  }
  return {
    ...unit,
    publicationWideListing: leaves.some(
      ({ slice, wideDay }) => slice === unit.slice && wideDay,
    ),
  };
};
