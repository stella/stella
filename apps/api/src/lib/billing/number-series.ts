import { panic, Result } from "better-result";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";

import { parseIntegerToken } from "@stll/agent-input/numeric-token";
import { renderMatterReference } from "@stll/api-contract";
import type { InvoiceNumberRelease } from "@stll/api-contract";
import { MAX_NUMBER_SEQUENCE } from "@stll/api-contract/number-sequence";
import type { InvoiceDocumentType } from "@stll/invoicing";
import { Temporal, todayFor } from "@stll/time";

import type { invoices } from "@/api/db/schema";
import {
  numberSeries,
  numberSeriesAllocations,
  numberSeriesCounters,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import {
  invoiceNumberInOtherSeries,
  isNumberOnOtherInvoice,
  nextInvoiceNumbersTaken,
  readTakenInvoiceNumbers,
} from "@/api/lib/billing/invoice-number";
import { toNumberPatternScopeKey } from "@/api/lib/billing/number-pattern";
import {
  countSellersWithNumbers,
  readSharedSeriesSellers,
} from "@/api/lib/billing/shared-series-sellers";
import type { SharedSeriesSellers } from "@/api/lib/billing/shared-series-sellers";
import type { SafeId } from "@/api/lib/branded-types";
import {
  lockNumberSeriesCounter,
  lockNumberSeriesForIssue,
  lockNumberSeriesForRelease,
  lockNumberSeriesSettings,
} from "@/api/lib/db/aggregate-lock";
import type { AuditRecorder } from "@/api/lib/db/audit-recording";
import { readBounded, readCapped } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { readOrganizationTimeZone } from "@/api/lib/organization-time-zone";

const numberSeriesExhausted = () =>
  new HandlerError({
    status: 409,
    code: "conflict",
    message: "Number series exhausted",
  });

/** An issue looks through at most this many blocks of numbers: 1000 in all. */
const STEP_OVER_ROUNDS = 10;
const STEP_OVER_BLOCK = 100;

export type NumberedSeries = Pick<
  typeof numberSeries.$inferSelect,
  "organizationId" | "documentType" | "pattern" | "padding"
> & {
  /** Null before the series is saved: it has given no number yet. */
  id: SafeId<"numberSeries"> | null;
};

type ReadNumbersGivenOptions = Pick<
  NumberedSeries,
  "organizationId" | "documentType"
> & { seriesId: SafeId<"numberSeries">; numbers: readonly string[] };

/** Which of these numbers, at most a block of them, the series already gave. */
const readNumbersGiven = async (
  tx: Transaction,
  { organizationId, documentType, seriesId, numbers }: ReadNumbersGivenOptions,
) => {
  const given = await readBounded(
    tx
      .select({ number: numberSeriesAllocations.number })
      .from(numberSeriesAllocations)
      .where(
        and(
          eq(numberSeriesAllocations.organizationId, organizationId),
          eq(numberSeriesAllocations.documentType, documentType),
          eq(numberSeriesAllocations.seriesId, seriesId),
          inArray(numberSeriesAllocations.number, numbers),
        ),
      ),
    STEP_OVER_BLOCK,
  );
  if (given.type === "overflow") {
    return panic("A series gave one number twice");
  }
  return new Set(given.rows.map(({ number }) => number));
};

type FirstFreeNumberOptions = {
  series: NumberedSeries;
  issuedAt: Date;
  lastValue: number;
  /** `several`: the first number at least one of them can still get. */
  sellers: SharedSeriesSellers;
  /** The number of an invoice being deleted, which holds it until then. */
  releasedNumber?: string;
};

const readNumbersNoSellerCanGet = async (
  tx: Transaction,
  { series, sellers }: Pick<FirstFreeNumberOptions, "series" | "sellers">,
  numbers: readonly string[],
): Promise<ReadonlySet<string>> => {
  if (sellers.type === "several") {
    const used = await countSellersWithNumbers(tx, series, numbers);
    return new Set(
      numbers.filter((number) => (used.get(number) ?? 0) >= sellers.total),
    );
  }
  return sellers.sellerProfileId === null
    ? new Set<string>()
    : await readTakenInvoiceNumbers(tx, {
        sellerProfileId: sellers.sellerProfileId,
        documentType: series.documentType,
        numbers,
      });
};

/** Which of these numbers, at most a block of them, the series cannot give. */
const readNumbersInUse = async (
  tx: Transaction,
  { series, sellers }: Pick<FirstFreeNumberOptions, "series" | "sellers">,
  numbers: readonly string[],
): Promise<ReadonlySet<string>> => {
  const onInvoices = await readNumbersNoSellerCanGet(
    tx,
    { series, sellers },
    numbers,
  );
  if (series.id === null) {
    return onInvoices;
  }
  const bySeries = await readNumbersGiven(tx, {
    organizationId: series.organizationId,
    documentType: series.documentType,
    seriesId: series.id,
    numbers,
  });
  return onInvoices.union(bySeries);
};

type BlockOfNumbersOptions = Pick<
  FirstFreeNumberOptions,
  "series" | "issuedAt"
> & { first: number };

const blockOfNumbers = ({ series, issuedAt, first }: BlockOfNumbersOptions) =>
  Array.from({ length: STEP_OVER_BLOCK }, (_, index) => ({
    seq: first + index,
    number: renderMatterReference({
      now: issuedAt,
      pattern: series.pattern,
      padding: series.padding,
      seq: first + index,
      timeZone: "UTC",
    }),
  }));

type FreeNumbersBeforeOptions = Omit<
  FirstFreeNumberOptions,
  "releasedNumber"
> & { nextSequence: number };

/**
 * Where the free numbers directly before `nextSequence` begin, looked for back
 * to `lastValue` and through at most as many numbers as an issue looks through;
 * `nextSequence` itself when the one before it is used.
 */
export const firstFreeNumberBefore = async (
  tx: Transaction,
  {
    series,
    issuedAt,
    lastValue,
    sellers,
    nextSequence,
  }: FreeNumbersBeforeOptions,
): Promise<number> => {
  let first = nextSequence;
  for (let round = 0; round < STEP_OVER_ROUNDS; round += 1) {
    const block = blockOfNumbers({
      series,
      issuedAt,
      first: nextSequence - (round + 1) * STEP_OVER_BLOCK,
    }).filter(({ seq }) => seq > lastValue);
    if (block.length === 0) {
      return first;
    }
    const inUse = await readNumbersInUse(
      tx,
      { series, sellers },
      block.map(({ number }) => number),
    );
    const lastUsed = block.findLast(({ number }) => inUse.has(number));
    if (lastUsed !== undefined) {
      return lastUsed.seq + 1;
    }
    first = block[0]?.seq ?? first;
  }
  return first;
};

/**
 * The first number after `lastValue` that neither an issued invoice of the
 * seller nor this series holds. The series counts as well: a counter set back,
 * or a series two sellers share, reaches numbers it already gave.
 */
export const firstFreeNumber = async (
  tx: Transaction,
  {
    series,
    issuedAt,
    lastValue,
    sellers,
    releasedNumber,
  }: FirstFreeNumberOptions,
) => {
  for (let round = 0; round < STEP_OVER_ROUNDS; round += 1) {
    const block = blockOfNumbers({
      series,
      issuedAt,
      first: lastValue + round * STEP_OVER_BLOCK + 1,
    }).filter(({ seq }) => seq <= MAX_NUMBER_SEQUENCE);
    if (block.length === 0) {
      return Result.err(numberSeriesExhausted());
    }
    const inUse = await readNumbersInUse(
      tx,
      { series, sellers },
      block.map(({ number }) => number),
    );
    const free = block.find(
      ({ number }) => number === releasedNumber || !inUse.has(number),
    );
    if (free !== undefined) {
      return Result.ok(free);
    }
  }
  return Result.err(nextInvoiceNumbersTaken());
};

/** The invoice a number goes to: the only one whose deletion releases it. */
type NumberHolder = Pick<
  typeof invoices.$inferSelect,
  "id" | "sellerProfileId"
>;

/**
 * Gives out the series' next free number. An invoice's number is chosen under
 * its seller's issue lock, which the caller holds.
 */
export const allocateNumber = async (
  tx: Transaction,
  seriesId: SafeId<"numberSeries">,
  issuedAt: Date,
  holder: NumberHolder | null,
) => {
  const series = await lockNumberSeriesForIssue(tx, seriesId);
  if (!series) {
    return Result.err(
      new HandlerError({ status: 404, message: "Number series not found" }),
    );
  }
  if (
    holder !== null &&
    series.sellerProfileId !== null &&
    series.sellerProfileId !== holder.sellerProfileId
  ) {
    // Chosen before its lock; an edit that held it gave it to another seller.
    return Result.err(
      new HandlerError({
        status: 409,
        code: "conflict",
        message: "The number series was assigned to another seller meanwhile",
        hint: "Finalize the invoice again: it then gets a number from its seller's series.",
      }),
    );
  }
  const periodKey = toNumberPatternScopeKey({
    pattern: series.pattern,
    now: issuedAt,
    timeZone: "UTC",
  });
  const counter = await lockNumberSeriesCounter(tx, {
    seriesId: series.id,
    periodKey,
  });
  const free = await firstFreeNumber(tx, {
    series,
    issuedAt,
    lastValue: counter?.lastValue ?? 0,
    sellers: {
      type: "one",
      sellerProfileId: holder?.sellerProfileId ?? null,
    },
  });
  if (free.isErr()) {
    return Result.err(free.error);
  }
  const { seq, number } = free.value;
  await tx
    .insert(numberSeriesCounters)
    .values({
      organizationId: series.organizationId,
      seriesId: series.id,
      periodKey,
      lastValue: seq,
    })
    .onConflictDoUpdate({
      target: [numberSeriesCounters.seriesId, numberSeriesCounters.periodKey],
      set: { lastValue: seq },
    });
  const receipts = await tx
    .insert(numberSeriesAllocations)
    .values({
      organizationId: series.organizationId,
      seriesId: series.id,
      documentType: series.documentType,
      number,
      issuedAt,
      invoiceId: holder?.id ?? null,
    })
    .onConflictDoNothing()
    .returning({ number: numberSeriesAllocations.number });
  if (receipts.length === 0) {
    return Result.err(invoiceNumberInOtherSeries(number));
  }
  return Result.ok({
    seriesId: series.id,
    number,
  });
};

export const findDefaultNumberSeries = async (
  tx: Transaction,
  documentType: InvoiceDocumentType,
  sellerProfileId: SafeId<"sellerProfile"> | null,
) => {
  const rows = await tx
    .select({
      id: numberSeries.id,
      organizationId: numberSeries.organizationId,
      documentType: numberSeries.documentType,
      pattern: numberSeries.pattern,
      padding: numberSeries.padding,
      sellerProfileId: numberSeries.sellerProfileId,
    })
    .from(numberSeries)
    .where(
      and(
        eq(numberSeries.documentType, documentType),
        sellerProfileId === null
          ? isNull(numberSeries.sellerProfileId)
          : or(
              eq(numberSeries.sellerProfileId, sellerProfileId),
              isNull(numberSeries.sellerProfileId),
            ),
        eq(numberSeries.isDefault, true),
        isNull(numberSeries.archivedAt),
        sql`${numberSeries.organizationId} = current_setting('app.organization_id', true)`,
      ),
    )
    .orderBy(desc(sql`${numberSeries.sellerProfileId} IS NOT NULL`))
    .limit(1);
  return rows.at(0);
};

/** The organization's day as an issue reads an invoice date. */
export const readIssueDay = async (
  tx: Transaction,
  organizationId: SafeId<"organization">,
): Promise<Date> => {
  const zone = await readOrganizationTimeZone(tx, organizationId);
  const today = todayFor(zone, Temporal.Now.instant());
  return new Date(`${today.toString()}T00:00:00Z`);
};

type NumberReleaseSubject = {
  organizationId: SafeId<"organization">;
  invoiceId: SafeId<"invoice">;
  documentType: InvoiceDocumentType;
  sellerProfileId: SafeId<"sellerProfile"> | null;
  invoiceNumber: string;
};

/**
 * The series allocation of a number, with the counter that allocated it.
 * A number typed by hand has none. `owned` says the series gave the number
 * to this invoice; an allocation held by another invoice (this one typed
 * the same number by hand) or by an owner that could not be told apart is
 * never released. Without one of its own, only the number's sole allocation
 * counts: which of two series the invoice had it from is not known.
 */
const readNumberAllocation = async (
  tx: Transaction,
  {
    organizationId,
    invoiceId,
    documentType,
    invoiceNumber,
  }: NumberReleaseSubject,
) => {
  const read = await readCapped(
    tx
      .select({
        seriesId: numberSeriesAllocations.seriesId,
        issuedAt: numberSeriesAllocations.issuedAt,
        invoiceId: numberSeriesAllocations.invoiceId,
      })
      .from(numberSeriesAllocations)
      .where(
        and(
          eq(numberSeriesAllocations.organizationId, organizationId),
          eq(numberSeriesAllocations.documentType, documentType),
          eq(numberSeriesAllocations.number, invoiceNumber),
        ),
      )
      .orderBy(
        desc(
          sql`${numberSeriesAllocations.invoiceId} IS NOT DISTINCT FROM ${invoiceId}`,
        ),
      ),
    1,
  );
  const allocation = (read.type === "complete" ? read.rows : read.shown).at(0);
  if (allocation === undefined) {
    return undefined;
  }
  const owned = allocation.invoiceId === invoiceId;
  if (!owned && read.type === "partial") {
    return undefined;
  }
  const series =
    (
      await tx
        .select({
          id: numberSeries.id,
          organizationId: numberSeries.organizationId,
          documentType: numberSeries.documentType,
          pattern: numberSeries.pattern,
          padding: numberSeries.padding,
          archivedAt: numberSeries.archivedAt,
        })
        .from(numberSeries)
        .where(
          and(
            eq(numberSeries.id, allocation.seriesId),
            eq(numberSeries.organizationId, organizationId),
          ),
        )
    ).at(0) ?? panic("A number allocation outlived its series");
  const periodKey = toNumberPatternScopeKey({
    pattern: series.pattern,
    now: allocation.issuedAt,
    timeZone: "UTC",
  });
  const counter = (
    await tx
      .select({ lastValue: numberSeriesCounters.lastValue })
      .from(numberSeriesCounters)
      .where(
        and(
          eq(numberSeriesCounters.organizationId, organizationId),
          eq(numberSeriesCounters.seriesId, allocation.seriesId),
          eq(numberSeriesCounters.periodKey, periodKey),
        ),
      )
  ).at(0);
  // The counter allocated this number last when it renders the same number
  // now; a pattern edited since then renders differently and keeps the gap.
  const isLast =
    owned &&
    counter !== undefined &&
    renderMatterReference({
      now: allocation.issuedAt,
      pattern: series.pattern,
      padding: series.padding,
      seq: counter.lastValue,
      timeZone: "UTC",
    }) === invoiceNumber;
  return {
    series,
    issuedAt: allocation.issuedAt,
    owned,
    periodKey,
    counter,
    isLast,
  };
};

type NumberAllocation = NonNullable<
  Awaited<ReturnType<typeof readNumberAllocation>>
>;

type NumberPlace = {
  series: NumberedSeries & { id: SafeId<"numberSeries"> };
  issuedAt: Date;
};

/**
 * The place of the number in the count of the period the date falls in; null
 * when the series does not render it there.
 */
const sequenceOf = (
  { series, issuedAt }: NumberPlace,
  invoiceNumber: string,
): number | null => {
  const [before = "", after = ""] = series.pattern
    .split("{SEQ}")
    .map((pattern) =>
      toNumberPatternScopeKey({ pattern, now: issuedAt, timeZone: "UTC" }),
    );
  const seq = parseIntegerToken(
    invoiceNumber.slice(before.length, invoiceNumber.length - after.length),
    { sign: "unsigned", max: MAX_NUMBER_SEQUENCE },
  ).unwrapOr(null);
  if (seq === null) {
    return null;
  }
  const rendered = renderMatterReference({
    now: issuedAt,
    pattern: series.pattern,
    padding: series.padding,
    seq,
    timeZone: "UTC",
  });
  return rendered === invoiceNumber ? seq : null;
};

/** The period's counter once the release stepped it back. */
const readCountAfterRelease = async (
  tx: Transaction,
  { series, issuedAt }: NumberPlace,
  released: NumberAllocation,
): Promise<number> => {
  const periodKey = toNumberPatternScopeKey({
    pattern: series.pattern,
    now: issuedAt,
    timeZone: "UTC",
  });
  if (series.id === released.series.id && periodKey === released.periodKey) {
    return (released.counter?.lastValue ?? 0) - (released.isLast ? 1 : 0);
  }
  const rows = await tx
    .select({ lastValue: numberSeriesCounters.lastValue })
    .from(numberSeriesCounters)
    .where(
      and(
        eq(numberSeriesCounters.organizationId, series.organizationId),
        eq(numberSeriesCounters.seriesId, series.id),
        eq(numberSeriesCounters.periodKey, periodKey),
      ),
    )
    .limit(1);
  return rows.at(0)?.lastValue ?? 0;
};

type ReachReleasedNumberOptions = {
  place: NumberPlace;
  released: NumberAllocation;
  sellers: SharedSeriesSellers;
};

/**
 * Whether the first number the series can give one of the sellers is the
 * released one, or it can still come to it.
 */
const reachReleasedNumber = async (
  tx: Transaction,
  subject: NumberReleaseSubject,
  { place, released, sellers }: ReachReleasedNumberOptions,
): Promise<"next" | "later" | "never"> => {
  const lastValue = await readCountAfterRelease(tx, place, released);
  const sequence = sequenceOf(place, subject.invoiceNumber);
  if (sequence === null || sequence <= lastValue) {
    return "never";
  }
  const free = await firstFreeNumber(tx, {
    ...place,
    lastValue,
    sellers,
    releasedNumber: subject.invoiceNumber,
  });
  return free.isOk() && free.value.number === subject.invoiceNumber
    ? "next"
    : "later";
};

/** Whether another seller of a shared series steps over the released number. */
const otherSellerStepsOver = async (
  tx: Transaction,
  series: NumberedSeries & { sellerProfileId: SafeId<"sellerProfile"> | null },
  { invoiceNumber, sellerProfileId }: NumberReleaseSubject,
): Promise<boolean> => {
  if (series.sellerProfileId !== null) {
    return false;
  }
  const used = await countSellersWithNumbers(
    tx,
    { ...series, otherThan: sellerProfileId },
    [invoiceNumber],
  );
  return used.size > 0;
};

/**
 * What becomes of the number once the invoice is gone, by the step-over the
 * next issue takes: from the seller's default series, or from the series that
 * gave it. Read while the invoice still holds it.
 */
const classifyNumberRelease = async (
  tx: Transaction,
  subject: NumberReleaseSubject,
  released: NumberAllocation,
): Promise<Exclude<InvoiceNumberRelease, "manual">> => {
  if (await isNumberOnOtherInvoice(tx, subject.invoiceId)) {
    return "still_used";
  }
  if (!released.owned) {
    return "gap";
  }
  const nextSeries = await findDefaultNumberSeries(
    tx,
    subject.documentType,
    subject.sellerProfileId,
  );
  const ownSeller = {
    type: "one",
    sellerProfileId: subject.sellerProfileId,
  } as const;
  if (nextSeries !== undefined) {
    const reach = await reachReleasedNumber(tx, subject, {
      place: {
        series: nextSeries,
        issuedAt: await readIssueDay(tx, subject.organizationId),
      },
      released,
      // The next invoice of a shared series may be any of its sellers'.
      sellers:
        nextSeries.sellerProfileId === null
          ? await readSharedSeriesSellers(tx, nextSeries)
          : ownSeller,
    });
    if (reach !== "never") {
      const isNext =
        reach === "next" &&
        !(await otherSellerStepsOver(tx, nextSeries, subject));
      return isNext ? "next_reuses" : "later_reuses";
    }
  }
  if (released.series.archivedAt !== null) {
    return "gap";
  }
  const reach = await reachReleasedNumber(tx, subject, {
    place: { series: released.series, issuedAt: released.issuedAt },
    released,
    sellers: ownSeller,
  });
  return reach === "never" ? "gap" : "later_reuses";
};

/** What releasing a number would do, read without writing. */
export const previewNumberRelease = async (
  tx: Transaction,
  subject: NumberReleaseSubject,
): Promise<InvoiceNumberRelease> => {
  const allocation = await readNumberAllocation(tx, subject);
  return allocation === undefined
    ? "manual"
    : await classifyNumberRelease(tx, subject, allocation);
};

export type ReleasedNumber =
  | { type: "manual" }
  | {
      type: Exclude<InvoiceNumberRelease, "manual">;
      seriesId: SafeId<"numberSeries">;
      periodKey: string;
      /** The counter, when it stepped back. */
      lastValue: { old: number; new: number } | null;
    };

/**
 * Frees an issued number when its invoice is deleted: the reservation goes,
 * and when it was the last number its series and period allocated, the
 * counter steps back so the next finalize allocates it again. A number with
 * later ones after it stays a gap. Only the invoice removal owner calls this,
 * in the transaction that deletes the invoice. It holds the series, so no
 * issue passes the number between the promise and the deletion.
 */
export const releaseInvoiceNumber = async (
  tx: Transaction,
  subject: NumberReleaseSubject,
  recordAuditEvent: AuditRecorder,
): Promise<ReleasedNumber> => {
  const found = await readNumberAllocation(tx, subject);
  if (found === undefined) {
    return { type: "manual" };
  }
  // The default series found below stays the default until the end.
  await lockNumberSeriesSettings(tx, {
    organizationId: subject.organizationId,
    documentType: subject.documentType,
  });
  const nextSeries = await findDefaultNumberSeries(
    tx,
    subject.documentType,
    subject.sellerProfileId,
  );
  await lockNumberSeriesForRelease(tx, {
    organizationId: subject.organizationId,
    seriesIds: [
      found.series.id,
      ...(nextSeries === undefined ? [] : [nextSeries.id]),
    ],
  });
  // Read again: an issue that held the series may have moved its counter.
  const allocation = await readNumberAllocation(tx, subject);
  if (allocation === undefined) {
    // It belonged to another seller's invoice, deleted meanwhile.
    return { type: "manual" };
  }
  const { series, periodKey, counter } = allocation;
  const seriesId = series.id;
  const type = await classifyNumberRelease(tx, subject, allocation);
  if (!allocation.owned) {
    return { type, seriesId, periodKey, lastValue: null };
  }
  await tx
    .delete(numberSeriesAllocations)
    .where(
      and(
        eq(numberSeriesAllocations.organizationId, subject.organizationId),
        eq(numberSeriesAllocations.seriesId, seriesId),
        eq(numberSeriesAllocations.number, subject.invoiceNumber),
        eq(numberSeriesAllocations.invoiceId, subject.invoiceId),
      ),
    );
  let released: ReleasedNumber = {
    // The number counts on only from a counter that stepped back below it.
    type: allocation.isLast && type !== "still_used" ? "gap" : type,
    seriesId,
    periodKey,
    lastValue: null,
  };
  if (allocation.isLast && counter !== undefined) {
    // Conditional on the value read: a finalize that moved the counter since
    // holds or held the row, and this write then matches nothing and keeps
    // the gap. One that waits on this write allocates the released number.
    const counterRow = and(
      eq(numberSeriesCounters.organizationId, subject.organizationId),
      eq(numberSeriesCounters.seriesId, seriesId),
      eq(numberSeriesCounters.periodKey, periodKey),
      eq(numberSeriesCounters.lastValue, counter.lastValue),
    );
    const lastValue = counter.lastValue - 1;
    // The counter holds only positive values; a period with nothing left
    // allocated starts again from its first number.
    const stepped =
      lastValue === 0
        ? await tx
            .delete(numberSeriesCounters)
            .where(counterRow)
            .returning({ seriesId: numberSeriesCounters.seriesId })
        : await tx
            .update(numberSeriesCounters)
            .set({ lastValue })
            .where(counterRow)
            .returning({ seriesId: numberSeriesCounters.seriesId });
    if (stepped.length > 0) {
      released = {
        type,
        seriesId,
        periodKey,
        lastValue: { old: counter.lastValue, new: lastValue },
      };
    }
  }
  await recordAuditEvent(tx, {
    action: AUDIT_ACTION.UPDATE,
    resourceType: AUDIT_RESOURCE_TYPE.NUMBER_SERIES,
    resourceId: seriesId,
    workspaceId: null,
    changes: {
      allocatedNumber: { old: subject.invoiceNumber, new: null },
      ...(released.lastValue === null ? {} : { lastValue: released.lastValue }),
    },
    metadata: {
      invoiceId: subject.invoiceId,
      periodKey,
      numberRelease: released.type,
    },
  });
  return released;
};
