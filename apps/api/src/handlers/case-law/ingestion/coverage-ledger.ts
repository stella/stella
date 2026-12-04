import { panic } from "better-result";
import { and, eq, inArray, isNull, like, sql } from "drizzle-orm";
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
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  PUBLICATION_LISTING_TIMEOUT_LIMIT,
  PUBLICATION_RANGE_PREFIX,
  PUBLICATION_WIDE_LISTING_FAILED,
  publicationRecheckKey,
} from "@/api/lib/case-law/publication-ranges";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { readBounded } from "@/api/lib/db/read-bounded";
import { escapeLike } from "@/api/lib/escape-like";

/** Includes range markers. The scheduler alone reads errors and retry times. */
export const readPublicationCoverageRows = async (
  tx: Pick<Transaction, "select">,
  sourceId: SafeId<"caseLawSource">,
  includeWalkError = false,
) =>
  await readBounded(
    tx
      .select({
        slice: caseLawCoverageSlices.slice,
        reported: caseLawCoverageSlices.reported,
        collected: caseLawCoverageSlices.collected,
        checkedAt: caseLawCoverageSlices.checkedAt,
        ...(includeWalkError
          ? {
              walkError: caseLawCoverageSlices.walkError,
              proofObservedAt: caseLawCoverageSlices.proofObservedAt,
            }
          : {}),
      })
      .from(caseLawCoverageSlices)
      .where(
        and(
          eq(caseLawCoverageSlices.sourceId, sourceId),
          like(
            caseLawCoverageSlices.slice,
            `${escapeLike(PUBLICATION_RANGE_PREFIX)}%`,
          ),
        ),
      ),
    50_000,
  );

export type RecordSliceCoverageInput = {
  sourceId: SafeId<"caseLawSource">;
  coverage: SliceCoverage;
  proofObservedAt?: Date | undefined;
};

export const recordSliceCoverage = async (
  scopedDb: ScopedDb,
  { sourceId, coverage, proofObservedAt }: RecordSliceCoverageInput,
): Promise<void> => {
  await scopedDb(async (tx) => {
    // audit: skip — crawl bookkeeping, not a user action
    const write = replayWrite(caseLawCoverageSlices, {
      reported: coverage.reported,
      collected: coverage.collected,
      proofObservedAt,
      checkedAt: proofObservedAt ?? sql`now()`,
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
        proofObservedAt,
        checkedAt: proofObservedAt,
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
  publicationAttempt?: {
    failedAt: Date;
    listingTimedOut: boolean;
    wideListing: boolean;
  };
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
  {
    slice,
    sourceId,
    walkError,
    publicationAttempt,
  }: RecordSliceWalkFailureInput,
): Promise<boolean> =>
  await scopedDb(async (tx) => {
    // The marker keeps the first failure time, last attempt and timeout
    // streak. A newer successful proof supersedes it.
    const markerSlice = publicationRecheckKey(slice);
    const failedAt = publicationAttempt?.failedAt;
    const read =
      failedAt === undefined
        ? undefined
        : await readBounded(
            tx
              .select({
                slice: caseLawCoverageSlices.slice,
                checkedAt: caseLawCoverageSlices.checkedAt,
                reported: caseLawCoverageSlices.reported,
              })
              .from(caseLawCoverageSlices)
              .where(
                and(
                  eq(caseLawCoverageSlices.sourceId, sourceId),
                  inArray(caseLawCoverageSlices.slice, [slice, markerSlice]),
                ),
              ),
            2,
          );
    if (read?.type === "overflow") {
      panic("Publication coverage and its recheck marker exceed two rows");
    }
    const proof = read?.rows.find((row) => row.slice === slice);
    const marker = read?.rows.find((row) => row.slice === markerSlice);
    const proofAt = proof?.reported === null ? undefined : proof?.checkedAt;
    const active =
      marker !== undefined &&
      (proofAt === undefined || marker.checkedAt >= proofAt)
        ? marker
        : undefined;
    let timeouts = active?.reported ?? 0;
    if (timeouts < PUBLICATION_LISTING_TIMEOUT_LIMIT) {
      timeouts =
        publicationAttempt?.listingTimedOut === true ? timeouts + 1 : 0;
    }
    const needsWiderBudget = timeouts >= PUBLICATION_LISTING_TIMEOUT_LIMIT;
    const widerBudgetReason =
      publicationAttempt?.wideListing === true
        ? PUBLICATION_WIDE_LISTING_FAILED
        : "needs-wider-budget";
    // audit: skip — crawl bookkeeping, not a user action
    const write = replayWrite(caseLawCoverageSlices, {
      walkError: sql`excluded.walk_error`,
      checkedAt: sql`excluded.checked_at`,
      reported: sql`coalesce(excluded.reported, ${caseLawCoverageSlices.reported})`,
      collected: sql`coalesce(excluded.collected, ${caseLawCoverageSlices.collected})`,
      proofObservedAt: sql`coalesce(excluded.proof_observed_at, ${caseLawCoverageSlices.proofObservedAt})`,
    });
    await tx
      .insert(caseLawCoverageSlices)
      .values([
        {
          id: createSafeId<"caseLawCoverageSlice">(),
          sourceId,
          slice,
          reported: null,
          collected: null,
          walkError: needsWiderBudget ? widerBudgetReason : walkError,
          checkedAt: proofAt ?? failedAt,
        },
        ...(failedAt === undefined
          ? []
          : [
              {
                id: createSafeId<"caseLawCoverageSlice">(),
                sourceId,
                slice: markerSlice,
                reported: timeouts,
                collected: timeouts,
                checkedAt: active?.checkedAt ?? failedAt,
                proofObservedAt: failedAt,
              },
            ]),
      ])
      .onConflictDoUpdate({
        target: [caseLawCoverageSlices.sourceId, caseLawCoverageSlices.slice],
        ...write,
      });
    return needsWiderBudget;
  });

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
