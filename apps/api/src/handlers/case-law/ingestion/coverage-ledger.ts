import { panic } from "better-result";
import { and, eq, inArray, like, sql } from "drizzle-orm";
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

/**
 * A row as this module writes it. `checkedAt` is required: the column's
 * database default is another clock than the engine's, which every staleness
 * read compares against, so no write here may fall back to it.
 */
type CoverageSliceRow = typeof caseLawCoverageSlices.$inferInsert & {
  checkedAt: Date;
};

/** The one insert of this module's rows. */
const insertCoverageRows = (
  tx: Pick<Transaction, "insert">,
  rows: readonly [CoverageSliceRow, ...CoverageSliceRow[]],
) =>
  // audit: skip — crawl bookkeeping, not a user action
  tx.insert(caseLawCoverageSlices).values([...rows]);

/**
 * The stamp of a slice that is owed but has not been read: older than every
 * staleness and retry rest, this code's and the code before it, which reads
 * `checkedAt` alone. Such a slice is due at once; only a failed read rests.
 */
export const SLICE_NEVER_READ_AT = new Date(0);

export type RecordSliceCoverageInput = {
  sourceId: SafeId<"caseLawSource">;
  coverage: SliceCoverage;
  proofObservedAt?: Date | undefined;
  /** On the engine's clock, the one its staleness reads compare against. */
  checkedAt: Date;
};

export const recordSliceCoverage = async (
  scopedDb: ScopedDb,
  { sourceId, coverage, proofObservedAt, checkedAt }: RecordSliceCoverageInput,
): Promise<void> => {
  await scopedDb(async (tx) => {
    const write = replayWrite(caseLawCoverageSlices, {
      reported: coverage.reported,
      collected: coverage.collected,
      // An earlier listing's time never stands beside this one's counts; an
      // undefined value would leave it there.
      proofObservedAt: proofObservedAt ?? null,
      checkedAt: proofObservedAt ?? checkedAt,
      // A slice that lists again is no longer failed, whatever it was.
      walkError: null,
    });
    await insertCoverageRows(tx, [
      {
        id: createSafeId<"caseLawCoverageSlice">(),
        sourceId,
        slice: coverage.slice,
        reported: coverage.reported,
        collected: coverage.collected,
        proofObservedAt,
        checkedAt: proofObservedAt ?? checkedAt,
      },
    ]).onConflictDoUpdate({
      target: [caseLawCoverageSlices.sourceId, caseLawCoverageSlices.slice],
      ...write,
    });
  });
};

export type RecordSliceWalkFailureInput = {
  sourceId: SafeId<"caseLawSource">;
  slice: string;
  /** Why the walk failed, as the retry arm and an operator will read it. */
  walkError: string;
  /** When the walk failed, on the engine's clock; the retry rest counts from it. */
  checkedAt: Date;
  /** A stopped owner's cleanup must not replace a newer owner's observation. */
  protectNewerThan?: Date | undefined;
  publicationAttempt?: {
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
    checkedAt: failedAt,
    protectNewerThan,
    publicationAttempt,
  }: RecordSliceWalkFailureInput,
): Promise<boolean> =>
  await scopedDb(async (tx) => {
    // The marker keeps the first failure time, last attempt and timeout
    // streak. A newer successful proof supersedes it.
    const markerSlice = publicationRecheckKey(slice);
    const read =
      publicationAttempt === undefined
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
    const write = replayWrite(caseLawCoverageSlices, {
      walkError: sql`excluded.walk_error`,
      checkedAt: sql`excluded.checked_at`,
      reported: sql`coalesce(excluded.reported, ${caseLawCoverageSlices.reported})`,
      collected: sql`coalesce(excluded.collected, ${caseLawCoverageSlices.collected})`,
      proofObservedAt: sql`coalesce(excluded.proof_observed_at, ${caseLawCoverageSlices.proofObservedAt})`,
    });
    await insertCoverageRows(tx, [
      {
        id: createSafeId<"caseLawCoverageSlice">(),
        sourceId,
        slice,
        reported: null,
        collected: null,
        walkError: needsWiderBudget ? widerBudgetReason : walkError,
        checkedAt: proofAt ?? failedAt,
      },
      ...(publicationAttempt === undefined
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
    ]).onConflictDoUpdate({
      target: [caseLawCoverageSlices.sourceId, caseLawCoverageSlices.slice],
      set: write.set,
      // A newer read than `protectNewerThan` is kept; drizzle's `and` drops
      // the undefined guard.
      setWhere:
        and(
          write.setWhere,
          protectNewerThan === undefined
            ? undefined
            : sql`${caseLawCoverageSlices.checkedAt} <= ${protectNewerThan.toISOString()}::timestamptz`,
        ) ?? panic("Expected the replay predicate"),
    });
    return needsWiderBudget;
  });

/** The walk error of a slice whose last walk stopped before it finished. */
export const SLICE_LISTING_UNFINISHED = "listing unfinished";

/**
 * Record that a slice's walk stopped before it finished. The marker keeps the
 * slice owed after its staged walk expires and after it leaves the tip window,
 * where the retry arm owns it like a failed slice. The slice has not been read
 * to its end, so it takes {@link SLICE_NEVER_READ_AT} and is due at once;
 * counts stay as an earlier walk left them, `proofObservedAt` keeps when that
 * walk read the slice, and a walk that lists the slice clears the marker.
 */
export const recordSliceUnfinished = async (
  scopedDb: ScopedDb,
  {
    sourceId,
    slices,
  }: {
    sourceId: SafeId<"caseLawSource">;
    slices: readonly [string, ...string[]];
  },
): Promise<void> => {
  const [first, ...rest] = slices.map((slice) => ({
    id: createSafeId<"caseLawCoverageSlice">(),
    sourceId,
    slice,
    reported: null,
    collected: null,
    walkError: SLICE_LISTING_UNFINISHED,
    checkedAt: SLICE_NEVER_READ_AT,
  }));
  if (first === undefined) {
    return;
  }
  await scopedDb(async (tx) => {
    const write = replayWrite(caseLawCoverageSlices, {
      walkError: SLICE_LISTING_UNFINISHED,
      // The read the stamp replaces; a row already stamped keeps its own.
      proofObservedAt: sql`case when ${caseLawCoverageSlices.checkedAt} > ${SLICE_NEVER_READ_AT.toISOString()}::timestamptz then ${caseLawCoverageSlices.checkedAt} else ${caseLawCoverageSlices.proofObservedAt} end`,
      checkedAt: SLICE_NEVER_READ_AT,
    });
    await insertCoverageRows(tx, [first, ...rest]).onConflictDoUpdate({
      target: [caseLawCoverageSlices.sourceId, caseLawCoverageSlices.slice],
      ...write,
    });
  });
};

/**
 * Give each owed slice without a row one marked unfinished: a tip the first
 * time it is owed, or a slice that passed through the tip window while no turn
 * ran. One that is below the window before a walk finishes is then owed by the
 * retry arm rather than lost above the sweep's frontier. Nothing has read
 * these slices, so they take {@link SLICE_NEVER_READ_AT}. Slices that already
 * have a row keep it untouched. The caller passes them oldest first and
 * writes no other row of the source before all of them, so a write cut short
 * leaves no slice without a row below one that has it.
 */
export const recordSlicesOwed = async (
  scopedDb: ScopedDb,
  {
    sourceId,
    slices,
  }: {
    sourceId: SafeId<"caseLawSource">;
    slices: readonly string[];
  },
): Promise<void> => {
  const [first, ...rest] = slices.map((slice) => ({
    id: createSafeId<"caseLawCoverageSlice">(),
    sourceId,
    slice,
    reported: null,
    collected: null,
    walkError: SLICE_LISTING_UNFINISHED,
    checkedAt: SLICE_NEVER_READ_AT,
  }));
  if (first === undefined) {
    return;
  }
  await scopedDb(async (tx) => {
    await insertCoverageRows(tx, [first, ...rest]).onConflictDoNothing({
      target: [caseLawCoverageSlices.sourceId, caseLawCoverageSlices.slice],
    });
  });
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
