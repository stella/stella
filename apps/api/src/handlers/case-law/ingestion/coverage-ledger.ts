import { and, eq, inArray, isNull, sql } from "drizzle-orm";
/**
 * Crawl-coverage ledger.
 *
 * A crawl that stops early is indistinguishable from a slice that simply
 * held fewer decisions, and a forward-only cursor never revisits, so the
 * shortfall is invisible and permanent. Recording the source's own count
 * for a slice next to what the crawl produced turns that into a row the
 * reconciliation pass can select on.
 *
 * The write is an upsert keyed on (source, slice): re-crawling a slice
 * replaces its counts rather than accumulating, so the ledger always
 * describes the latest attempt.
 */

import type { SliceCoverage } from "@stll/case-law-ingestion-core/ingestion-types";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawCoverageSlices } from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";

export type RecordSliceCoverageInput = {
  sourceId: SafeId<"caseLawSource">;
  coverage: SliceCoverage;
};

export const recordSliceCoverage = async (
  scopedDb: ScopedDb,
  { sourceId, coverage }: RecordSliceCoverageInput,
): Promise<void> => {
  await scopedDb(async (tx) => {
    // audit: skip — crawl bookkeeping, not a user action
    const write = replayWrite(caseLawCoverageSlices, {
      reported: coverage.reported,
      collected: coverage.collected,
      checkedAt: sql`now()`,
      // A slice that lists again is no longer failed, whatever it was.
      walkError: null,
    });
    await tx
      .insert(caseLawCoverageSlices)
      .values({
        id: createSafeId<"caseLawCoverageSlice">(),
        sourceId,
        slice: coverage.slice,
        reported: coverage.reported,
        collected: coverage.collected,
      })
      .onConflictDoUpdate({
        target: [caseLawCoverageSlices.sourceId, caseLawCoverageSlices.slice],
        ...write,
      });
  });
};

export type TouchSliceCoveragesInput = {
  sourceId: SafeId<"caseLawSource">;
  slices: readonly string[];
};

/**
 * Re-stamp counted rows' `checkedAt` without touching what they say.
 *
 * Bookkeeping outside the source lease, so it must not overwrite what a
 * leased walk on another replica may have recorded since the rows were read:
 * the counts stay, and a row that has meanwhile failed is left to the retry
 * arm rather than quietly restored to counted.
 */
export const touchSliceCoverages = async (
  scopedDb: ScopedDb,
  { slices, sourceId }: TouchSliceCoveragesInput,
): Promise<void> => {
  if (slices.length === 0) {
    return;
  }
  await scopedDb(async (tx) => {
    // audit: skip — crawl bookkeeping, not a user action
    const write = replayWrite(caseLawCoverageSlices, {
      checkedAt: sql`now()`,
    });
    await tx
      .update(caseLawCoverageSlices)
      .set(write.set)
      .where(
        and(
          write.setWhere,
          and(
            eq(caseLawCoverageSlices.sourceId, sourceId),
            inArray(caseLawCoverageSlices.slice, [...slices]),
            isNull(caseLawCoverageSlices.walkError),
          ),
        ),
      );
  });
};

export type RecordSliceWalkFailureInput = {
  sourceId: SafeId<"caseLawSource">;
  slice: string;
  /** Why the walk failed, as the retry arm and an operator will read it. */
  walkError: string;
};

/**
 * Record that a slice's listing walk failed.
 *
 * Without a row a failed slice is indistinguishable from one never surveyed,
 * and the historical sweep, which fills downward from the newest surveyed
 * slice, would hand it back on every turn and never move past it. The row
 * keeps whatever counts an earlier walk recorded and stamps `checkedAt`, so
 * the failed slice leaves the sweep's frontier and the short backlog's stale
 * window alike and is owned by the retry arm until a walk lists it again.
 */
export const recordSliceWalkFailure = async (
  scopedDb: ScopedDb,
  { slice, sourceId, walkError }: RecordSliceWalkFailureInput,
): Promise<void> => {
  await scopedDb(async (tx) => {
    // audit: skip — crawl bookkeeping, not a user action
    const write = replayWrite(caseLawCoverageSlices, {
      walkError,
      checkedAt: sql`now()`,
    });
    await tx
      .insert(caseLawCoverageSlices)
      .values({
        id: createSafeId<"caseLawCoverageSlice">(),
        sourceId,
        slice,
        reported: null,
        collected: null,
        walkError,
      })
      .onConflictDoUpdate({
        target: [caseLawCoverageSlices.sourceId, caseLawCoverageSlices.slice],
        ...write,
      });
  });
};

type WholeSourceRequestDay = {
  sourceId: SafeId<"caseLawSource">;
  slice: string;
  /** The UTC day, `YYYY-MM-DD`. */
  day: string;
  /** The source's declared daily ceiling. */
  ceiling: number;
};

/** What is left of the day's document requests for a whole-source slice. */
export const documentRequestsLeft = ({
  ceiling,
  day,
  spentDay,
  spent,
}: {
  ceiling: number;
  day: string;
  spentDay: string | null;
  spent: number | null;
}): number => Math.max(0, ceiling - (spentDay === day ? (spent ?? 0) : 0));

const spentOn = (day: string) =>
  sql`(CASE WHEN ${caseLawCoverageSlices.documentRequestDay} = ${day}::date THEN coalesce(${caseLawCoverageSlices.documentRequests}, 0) ELSE 0 END)`;

/**
 * Reserve `cost` document requests on the slice's ledger row for `day`,
 * before they are made. One statement, so two walks can never both take the
 * last of the allowance. False when the day's remainder cannot cover it, or
 * when the slice has no ledger row yet: its first walk records the row, and
 * the next one spends.
 *
 * An item that alone needs more than the ceiling is charged the whole of an
 * untouched day: refused for good, it would keep its slice owed forever.
 */
export const reserveWholeSourceDocumentRequests = async (
  scopedDb: ScopedDb,
  {
    ceiling,
    cost,
    day,
    slice,
    sourceId,
  }: WholeSourceRequestDay & { cost: number },
): Promise<boolean> => {
  const charge = Math.min(cost, ceiling);
  const spentToday = spentOn(day);
  const reserved = await scopedDb(
    async (tx) =>
      // audit: skip — crawl bookkeeping, not a user action
      await tx
        .update(caseLawCoverageSlices)
        .set({
          documentRequestDay: day,
          documentRequests: sql`${spentToday} + ${charge}`,
        })
        .where(
          and(
            eq(caseLawCoverageSlices.sourceId, sourceId),
            eq(caseLawCoverageSlices.slice, slice),
            sql`${spentToday} + ${charge} <= ${ceiling}`,
          ),
        )
        .returning({ slice: caseLawCoverageSlices.slice }),
  );
  return reserved.length === 1;
};

/**
 * Charge requests already made to `day`, whatever is left of it. A build that
 * started before UTC midnight and asked across it counts on both days, so
 * neither day is under-counted.
 */
export const chargeWholeSourceDocumentRequests = async (
  scopedDb: ScopedDb,
  {
    cost,
    day,
    slice,
    sourceId,
  }: Omit<WholeSourceRequestDay, "ceiling"> & { cost: number },
): Promise<void> => {
  await scopedDb(async (tx) => {
    // audit: skip — crawl bookkeeping, not a user action
    await tx
      .update(caseLawCoverageSlices)
      .set({
        documentRequestDay: day,
        documentRequests: sql`${spentOn(day)} + ${cost}`,
      })
      .where(
        and(
          eq(caseLawCoverageSlices.sourceId, sourceId),
          eq(caseLawCoverageSlices.slice, slice),
        ),
      );
  });
};

/**
 * Spend the rest of the day's allowance. Once the day cannot cover the next
 * item, or a backlog walk stored nothing, the slice asks for no document and
 * takes no turn to ask before the next UTC day.
 */
export const closeWholeSourceRequestDay = async (
  scopedDb: ScopedDb,
  { ceiling, day, slice, sourceId }: WholeSourceRequestDay,
): Promise<void> => {
  await scopedDb(async (tx) => {
    // audit: skip — crawl bookkeeping, not a user action
    await tx
      .update(caseLawCoverageSlices)
      .set({
        documentRequestDay: day,
        documentRequests: sql`greatest(${spentOn(day)}, ${ceiling})`,
      })
      .where(
        and(
          eq(caseLawCoverageSlices.sourceId, sourceId),
          eq(caseLawCoverageSlices.slice, slice),
        ),
      );
  });
};
