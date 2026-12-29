import { Result } from "better-result";
import { and, eq } from "drizzle-orm";

import { renderMatterReference } from "@stll/api-contract";

import type { numberSeries } from "@/api/db/schema";
import { numberSeriesAllocations, numberSeriesCounters } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { toNumberPatternScopeKey } from "@/api/lib/billing/number-pattern";
import {
  firstFreeNumber,
  firstFreeNumberBefore,
} from "@/api/lib/billing/number-series";
import type { NumberedSeries } from "@/api/lib/billing/number-series";
import {
  countSellersWithNumbers,
  readSharedSeriesSellers,
} from "@/api/lib/billing/shared-series-sellers";
import type { SharedSeriesSellers } from "@/api/lib/billing/shared-series-sellers";
import type { SafeId } from "@/api/lib/branded-types";
import { lockNumberSeriesCounter } from "@/api/lib/db/aggregate-lock";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

/**
 * The number a series gives next, and setting it. Both look for it as an
 * issue does (`firstFreeNumber`), so a preview never names a number the next
 * invoice would step over.
 */

type SellerSeries = NumberedSeries & {
  sellerProfileId: SafeId<"sellerProfile"> | null;
};

type ReadNextNumberOptions = {
  series: SellerSeries;
  issuedAt: Date;
  lastValue: number;
};

export type NextNumber = {
  seq: number;
  number: string;
  /** `already_allocated`: another series gave it, so issuing refuses it. */
  availability: "available" | "already_allocated";
  /** A seller this series numbers already used it and gets a later one. */
  variesBySeller: boolean;
};

const nextNumbersUsed = () =>
  new HandlerError({
    status: 409,
    code: "number_series_next_numbers_used",
    message: "The next 1000 numbers from this one on are already used",
    hint: "Pass a higher nextSequence.",
  });

/** One seller is known for certain; of several, nobody can know which is next. */
const sellersOf = async (
  tx: Transaction,
  series: SellerSeries,
): Promise<SharedSeriesSellers> =>
  series.sellerProfileId === null
    ? await readSharedSeriesSellers(tx, series)
    : { type: "one", sellerProfileId: series.sellerProfileId };

/** The number after `lastValue` the series would give, read without writing. */
export const readNextNumber = async (
  tx: Transaction,
  { series, issuedAt, lastValue }: ReadNextNumberOptions,
): Promise<Result<NextNumber, HandlerError>> => {
  const sellers = await sellersOf(tx, series);
  const free = await firstFreeNumber(tx, {
    series,
    issuedAt,
    lastValue,
    sellers,
  });
  if (free.isErr()) {
    return Result.err(
      free.error.code === "invoice_series_numbers_taken"
        ? nextNumbersUsed()
        : free.error,
    );
  }
  const { seq, number } = free.value;
  const variesBySeller =
    sellers.type === "several" &&
    (await countSellersWithNumbers(tx, series, [number])).size > 0;
  const given = await tx
    .select({ number: numberSeriesAllocations.number })
    .from(numberSeriesAllocations)
    .where(
      and(
        eq(numberSeriesAllocations.organizationId, series.organizationId),
        eq(numberSeriesAllocations.documentType, series.documentType),
        eq(numberSeriesAllocations.number, number),
      ),
    )
    .limit(1);
  return Result.ok({
    seq,
    number,
    availability: given.length === 0 ? "available" : "already_allocated",
    variesBySeller,
  });
};

const periodKeyOf = (series: NumberedSeries, issuedAt: Date) =>
  toNumberPatternScopeKey({
    pattern: series.pattern,
    now: issuedAt,
    timeZone: "UTC",
  });

type SeriesPeriod = { series: NumberedSeries; issuedAt: Date };

/** The last number of the period the date falls in; 0 before its first. */
export const readLastSequence = async (
  tx: Transaction,
  { series, issuedAt }: SeriesPeriod,
): Promise<number> => {
  if (series.id === null) {
    return 0;
  }
  const rows = await tx
    .select({ lastValue: numberSeriesCounters.lastValue })
    .from(numberSeriesCounters)
    .where(
      and(
        eq(numberSeriesCounters.organizationId, series.organizationId),
        eq(numberSeriesCounters.seriesId, series.id),
        eq(numberSeriesCounters.periodKey, periodKeyOf(series, issuedAt)),
      ),
    )
    .limit(1);
  return rows.at(0)?.lastValue ?? 0;
};

type SkippedNumbersOptions = ReadNextNumberOptions & { nextSequence: number };

/**
 * The numbers a higher start leaves behind, which the series then never gives:
 * from the one it would give next now. Those used before it are not skipped.
 */
export const readSkippedNumbers = async (
  tx: Transaction,
  { series, issuedAt, lastValue, nextSequence }: SkippedNumbersOptions,
): Promise<{ first: string; last: string } | null> => {
  if (nextSequence <= lastValue + 1) {
    return null;
  }
  const current = await readNextNumber(tx, { series, issuedAt, lastValue });
  // Without a free number in reach of an issue, only those directly before the
  // new start are known to stay unused.
  const first = current.isOk()
    ? current.value.seq
    : await firstFreeNumberBefore(tx, {
        series,
        issuedAt,
        lastValue,
        sellers: await sellersOf(tx, series),
        nextSequence,
      });
  if (first >= nextSequence) {
    return null;
  }
  const render = (seq: number) =>
    renderMatterReference({
      now: issuedAt,
      pattern: series.pattern,
      padding: series.padding,
      seq,
      timeZone: "UTC",
    });
  return { first: render(first), last: render(nextSequence - 1) };
};

type SavedSeries = SellerSeries & { id: SafeId<"numberSeries"> };

type WriteNextSequenceOptions = {
  series: SavedSeries;
  issuedAt: Date;
  nextSequence: number;
};

/**
 * Makes the period count from `nextSequence`: its counter stands one below, and
 * a period that starts with 1 has none. The caller holds the series.
 */
export const writeNextSequence = async (
  tx: Transaction,
  { series, issuedAt, nextSequence }: WriteNextSequenceOptions,
): Promise<void> => {
  const periodKey = periodKeyOf(series, issuedAt);
  if (nextSequence === 1) {
    // audit: skip - the create and update handlers record the change in this transaction
    await tx
      .delete(numberSeriesCounters)
      .where(
        and(
          eq(numberSeriesCounters.organizationId, series.organizationId),
          eq(numberSeriesCounters.seriesId, series.id),
          eq(numberSeriesCounters.periodKey, periodKey),
        ),
      );
    return;
  }
  const lastValue = nextSequence - 1;
  // audit: skip - the create and update handlers record the change in this transaction
  await tx
    .insert(numberSeriesCounters)
    .values({
      organizationId: series.organizationId,
      seriesId: series.id,
      periodKey,
      lastValue,
    })
    .onConflictDoUpdate({
      target: [numberSeriesCounters.seriesId, numberSeriesCounters.periodKey],
      set: { lastValue },
    });
};

/**
 * Whether the series has a number out: its template is then fixed. While the
 * series exists, a row leaves only through `releaseInvoiceNumber`.
 */
export const hasGivenNumbers = async (
  tx: Transaction,
  {
    id,
    organizationId,
  }: Pick<typeof numberSeries.$inferSelect, "id" | "organizationId">,
): Promise<boolean> => {
  const given = await tx
    .select({ number: numberSeriesAllocations.number })
    .from(numberSeriesAllocations)
    .where(
      and(
        eq(numberSeriesAllocations.organizationId, organizationId),
        eq(numberSeriesAllocations.seriesId, id),
      ),
    )
    .limit(1);
  return given.length > 0;
};

type ChangeNextSequenceOptions = {
  before: SavedSeries;
  after: SavedSeries;
  issuedAt: Date;
  /** Undefined keeps the count, also under a changed template. */
  nextSequence: number | undefined;
};

/**
 * The count of an edited series, changed under the series' lock and the
 * counter's, as an issue takes them. Refused before anything is written.
 */
export const changeNextSequence = async (
  tx: Transaction,
  { before, after, issuedAt, nextSequence }: ChangeNextSequenceOptions,
): Promise<Result<{ old: number; new: number } | null, HandlerError>> => {
  const counter = await lockNumberSeriesCounter(tx, {
    seriesId: before.id,
    periodKey: periodKeyOf(before, issuedAt),
  });
  const current = (counter?.lastValue ?? 0) + 1;
  if (nextSequence !== undefined) {
    const next = await readNextNumber(tx, {
      series: after,
      issuedAt,
      lastValue: nextSequence - 1,
    });
    if (next.isErr()) {
      return Result.err(next.error);
    }
  }
  const renamed = before.pattern !== after.pattern;
  if (renamed) {
    // Periods are named by the template. No number is out, so the old
    // periods' counters only keep places nobody took.
    // audit: skip - the update handler records the changed template in this transaction
    await tx
      .delete(numberSeriesCounters)
      .where(
        and(
          eq(numberSeriesCounters.organizationId, before.organizationId),
          eq(numberSeriesCounters.seriesId, before.id),
        ),
      );
  }
  const next = nextSequence ?? current;
  if (renamed || next !== current) {
    await writeNextSequence(tx, {
      series: after,
      issuedAt,
      nextSequence: next,
    });
  }
  return Result.ok(next === current ? null : { old: current, new: next });
};
