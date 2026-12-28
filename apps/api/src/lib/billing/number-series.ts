import { panic, Result } from "better-result";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";

import { renderMatterReference } from "@stll/api-contract";
import type { InvoiceNumberRelease } from "@stll/api-contract";
import { MAX_NUMBER_SEQUENCE } from "@stll/api-contract/number-sequence";
import type { InvoiceDocumentType } from "@stll/invoicing";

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
  nextInvoiceNumbersTaken,
  readTakenInvoiceNumbers,
} from "@/api/lib/billing/invoice-number";
import { toNumberPatternScopeKey } from "@/api/lib/billing/number-pattern";
import type { SafeId } from "@/api/lib/branded-types";
import { lockNumberSeriesCounter } from "@/api/lib/db/aggregate-lock";
import type { AuditRecorder } from "@/api/lib/db/audit-recording";
import { readBounded } from "@/api/lib/db/read-bounded";
import { HandlerError } from "@/api/lib/errors/tagged-errors";

export const numberSeriesExhausted = () =>
  new HandlerError({
    status: 409,
    code: "conflict",
    message: "Number series exhausted",
  });

/** An issue looks through at most this many blocks of numbers: 1000 in all. */
const STEP_OVER_ROUNDS = 10;
const STEP_OVER_BLOCK = 100;

type NumberedSeries = Pick<
  typeof numberSeries.$inferSelect,
  "id" | "organizationId" | "documentType" | "pattern" | "padding"
>;

type FirstFreeNumberOptions = {
  series: NumberedSeries;
  issuedAt: Date;
  lastValue: number;
  sellerProfileId: SafeId<"sellerProfile"> | null;
};

/**
 * The first number after `lastValue` that neither an issued invoice of the
 * seller nor this series holds. The series counts as well: a counter set back,
 * or a series two sellers share, reaches numbers it already gave.
 */
const firstFreeNumber = async (
  tx: Transaction,
  { series, issuedAt, lastValue, sellerProfileId }: FirstFreeNumberOptions,
) => {
  for (let round = 0; round < STEP_OVER_ROUNDS; round += 1) {
    const block = Array.from(
      { length: STEP_OVER_BLOCK },
      (_, index) => lastValue + round * STEP_OVER_BLOCK + index + 1,
    )
      .filter((seq) => seq <= MAX_NUMBER_SEQUENCE)
      .map((seq) => ({
        seq,
        number: renderMatterReference({
          now: issuedAt,
          pattern: series.pattern,
          padding: series.padding,
          seq,
          timeZone: "UTC",
        }),
      }));
    if (block.length === 0) {
      return Result.err(numberSeriesExhausted());
    }
    const numbers = block.map(({ number }) => number);
    const onInvoices =
      sellerProfileId === null
        ? new Set<string>()
        : await readTakenInvoiceNumbers(tx, {
            sellerProfileId,
            documentType: series.documentType,
            numbers,
          });
    const given = await readBounded(
      tx
        .select({ number: numberSeriesAllocations.number })
        .from(numberSeriesAllocations)
        .where(
          and(
            eq(numberSeriesAllocations.organizationId, series.organizationId),
            eq(numberSeriesAllocations.documentType, series.documentType),
            eq(numberSeriesAllocations.seriesId, series.id),
            inArray(numberSeriesAllocations.number, numbers),
          ),
        ),
      STEP_OVER_BLOCK,
    );
    if (given.type === "overflow") {
      return panic("A series gave one number twice");
    }
    const bySeries = new Set(given.rows.map(({ number }) => number));
    const free = block.find(
      ({ number }) => !onInvoices.has(number) && !bySeries.has(number),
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
  const rows = await tx
    .select({
      id: numberSeries.id,
      organizationId: numberSeries.organizationId,
      documentType: numberSeries.documentType,
      pattern: numberSeries.pattern,
      padding: numberSeries.padding,
    })
    .from(numberSeries)
    .where(
      and(
        eq(numberSeries.id, seriesId),
        isNull(numberSeries.archivedAt),
        sql`${numberSeries.organizationId} = current_setting('app.organization_id', true)`,
      ),
    )
    .for("update");
  const series = rows.at(0);
  if (!series) {
    return Result.err(
      new HandlerError({ status: 404, message: "Number series not found" }),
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
    sellerProfileId: holder?.sellerProfileId ?? null,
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
    .select({ id: numberSeries.id })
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

type NumberReleaseSubject = {
  organizationId: SafeId<"organization">;
  invoiceId: SafeId<"invoice">;
  documentType: InvoiceDocumentType;
  invoiceNumber: string;
};

/**
 * The series allocation of a number, with the counter that allocated it.
 * A number typed by hand has none. `owned` says the series gave the number
 * to this invoice; an allocation held by another invoice (this one typed
 * the same number by hand) or by an owner that could not be told apart is
 * never released. Nothing is locked: the release writes only on the rows it
 * read, conditionally, so a concurrent finalize either sees the release or
 * makes it keep a gap.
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
  const allocation = (
    await tx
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
      .limit(1)
  ).at(0);
  if (allocation === undefined) {
    return undefined;
  }
  const series =
    (
      await tx
        .select({
          pattern: numberSeries.pattern,
          padding: numberSeries.padding,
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
  const owned = allocation.invoiceId === invoiceId;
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
  return { seriesId: allocation.seriesId, owned, periodKey, counter, isLast };
};

/** What releasing a number would do, read without writing. */
export const previewNumberRelease = async (
  tx: Transaction,
  subject: NumberReleaseSubject,
): Promise<InvoiceNumberRelease> => {
  const allocation = await readNumberAllocation(tx, subject);
  if (allocation === undefined) {
    return "manual";
  }
  return allocation.isLast ? "next_reuses" : "gap";
};

export type ReleasedNumber =
  | { type: "manual" }
  | { type: "gap"; seriesId: SafeId<"numberSeries">; periodKey: string }
  | {
      type: "next_reuses";
      seriesId: SafeId<"numberSeries">;
      periodKey: string;
      lastValue: { old: number; new: number };
    };

/**
 * Frees an issued number when its invoice is deleted: the reservation goes,
 * and when it was the last number its series and period allocated, the
 * counter steps back so the next finalize allocates it again. A number with
 * later ones after it stays a gap. Only the invoice removal owner calls this,
 * in the transaction that deletes the invoice.
 */
export const releaseInvoiceNumber = async (
  tx: Transaction,
  subject: NumberReleaseSubject,
  recordAuditEvent: AuditRecorder,
): Promise<ReleasedNumber> => {
  const allocation = await readNumberAllocation(tx, subject);
  if (allocation === undefined) {
    return { type: "manual" };
  }
  const { seriesId, periodKey, counter } = allocation;
  if (!allocation.owned) {
    return { type: "gap", seriesId, periodKey };
  }
  await tx
    .delete(numberSeriesAllocations)
    .where(
      and(
        eq(numberSeriesAllocations.organizationId, subject.organizationId),
        eq(numberSeriesAllocations.documentType, subject.documentType),
        eq(numberSeriesAllocations.number, subject.invoiceNumber),
        eq(numberSeriesAllocations.invoiceId, subject.invoiceId),
      ),
    );
  let released: ReleasedNumber = { type: "gap", seriesId, periodKey };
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
        type: "next_reuses",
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
      ...(released.type === "next_reuses"
        ? { lastValue: released.lastValue }
        : {}),
    },
    metadata: {
      invoiceId: subject.invoiceId,
      periodKey,
      numberRelease: released.type,
    },
  });
  return released;
};
