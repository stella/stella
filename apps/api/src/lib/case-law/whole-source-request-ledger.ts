import { and, eq, lt, type SQL, sql } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db-types";
import {
  caseLawCoverageSlices,
  caseLawWholeSourceRolloverCharges as rollovers,
} from "@/api/db/schema";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { replayWrite } from "@/api/lib/case-law/replay-write";
import { recordSystemAudit } from "@/api/lib/system-audit/record";

type WholeSourceRequestDay = {
  sourceId: SafeId<"caseLawSource">;
  slice: string;
  /** The UTC day, `YYYY-MM-DD`. */
  day: string;
  /** The source's declared daily ceiling. */
  ceiling: number;
};

const spentOn = (day: string) =>
  sql`(CASE WHEN ${caseLawCoverageSlices.documentRequestDay} = ${day}::date THEN coalesce(${caseLawCoverageSlices.documentRequests}, 0) ELSE 0 END)`;

export const outstandingRolloverCharge = (day: string) => sql<number>`coalesce((
  SELECT ${rollovers.cost} FROM ${rollovers}
  WHERE ${rollovers.sourceId} = ${caseLawCoverageSlices.sourceId}
    AND ${rollovers.day} = ${day}::date
), 0)`;

type RolloverReservation = {
  id: SafeId<"caseLawWholeSourceRolloverCharge">;
  day: string;
};

/**
 * The one write of a slice's daily request count: `requests` for `day`, on
 * the slice's ledger row, where `guard` holds. True when the row was written.
 */
const writeDayRequests = async (
  scopedDb: ScopedDb,
  {
    day,
    guard,
    requests,
    slice,
    sourceId,
  }: Omit<WholeSourceRequestDay, "ceiling"> & {
    requests: SQL;
    guard?: SQL | undefined;
  },
): Promise<boolean> => {
  const write = replayWrite(caseLawCoverageSlices, {
    documentRequestDay: day,
    documentRequests: requests,
  });
  const written = await scopedDb(
    async (tx) =>
      // audit: skip — crawl bookkeeping, not a user action
      await tx
        .update(caseLawCoverageSlices)
        .set(write.set)
        .where(
          and(
            eq(caseLawCoverageSlices.sourceId, sourceId),
            eq(caseLawCoverageSlices.slice, slice),
            guard,
            write.setWhere,
          ),
        )
        .returning({ slice: caseLawCoverageSlices.slice }),
  );
  return written.length === 1;
};

/**
 * Reserve `cost` document requests on the slice's ledger row for `day`,
 * before they are made. One statement, so two walks can never both take the
 * last of the allowance. False when the day's remainder cannot cover it.
 *
 * An item that alone needs more than the ceiling is charged the whole of an
 * untouched day: refused for good, it would keep its slice owed forever.
 */
export const reserveWholeSourceDocumentRequests = async (
  scopedDb: ScopedDb,
  {
    ceiling,
    cost,
    rollover,
    ...request
  }: WholeSourceRequestDay & {
    cost: number;
    rollover?: RolloverReservation | undefined;
  },
): Promise<boolean> => {
  const charge = Math.min(cost, ceiling);
  const spentToday = spentOn(request.day);
  return await scopedDb(async (tx) => {
    if (rollover !== undefined) {
      // One outstanding rollover across all attempts on the source's lease.
      // A replacement may not dispatch a second request into the same slot.
      const reserved = await tx
        .insert(rollovers)
        .values({
          ...rollover,
          sourceId: request.sourceId,
          cost: charge,
        })
        .onConflictDoNothing({ target: [rollovers.sourceId, rollovers.day] })
        .returning({ id: rollovers.id });
      if (reserved.length === 0) {
        return false;
      }
    }
    const chargeDay = async () =>
      await writeDayRequests(async (write) => await write(tx), {
        ...request,
        requests: sql`${spentToday} + ${charge}`,
        guard: sql`${spentToday} + ${outstandingRolloverCharge(request.day)} + ${charge} <= ${ceiling}
        AND (${caseLawCoverageSlices.documentRequestDay} IS NULL OR ${caseLawCoverageSlices.documentRequestDay} <= ${request.day}::date)`,
      });
    let recorded = await chargeDay();
    if (!recorded) {
      // The first drain needs a reservation before it can establish coverage.
      // An interrupted first survey remains immediately eligible for retry.
      const created = await tx
        .insert(caseLawCoverageSlices)
        .values({
          id: createSafeId<"caseLawCoverageSlice">(),
          sourceId: request.sourceId,
          slice: request.slice,
          checkedAt: new Date(0),
          walkError: "initial listing pending",
        })
        .onConflictDoNothing()
        .returning({ id: caseLawCoverageSlices.id });
      if (created.length > 0) {
        recorded = await chargeDay();
      }
    }
    if (!recorded && rollover !== undefined) {
      await tx.delete(rollovers).where(eq(rollovers.id, rollover.id));
    }
    await recordSystemAudit(tx, "system:case-law-reconciliation-rollover", {
      subject: createSafeId<"systemScriptRun">(),
      counts: {
        reserved: rollover !== undefined && recorded ? 1 : 0,
        removed: 0,
      },
    });
    return recorded;
  });
};

/**
 * Release a next-day charge only if that specific request finished today.
 */
export const releaseWholeSourceRollover = async (
  scopedDb: ScopedDb,
  reservation: RolloverReservation,
): Promise<void> => {
  // Release only an identified request proved complete before midnight.
  // This is safe even if an old lease owner returns after a replacement.
  await scopedDb(async (tx) => {
    const removed = await tx
      .delete(rollovers)
      .where(
        and(
          eq(rollovers.id, reservation.id),
          eq(rollovers.day, reservation.day),
        ),
      )
      .returning({ id: rollovers.id });
    await recordSystemAudit(tx, "system:case-law-reconciliation-rollover", {
      subject: createSafeId<"systemScriptRun">(),
      counts: { reserved: 0, removed: removed.length },
    });
  });
};

/** Old rollover charges no longer affect any request day, including for disabled sources. */
export const discardOldWholeSourceRollover = async (
  scopedDb: ScopedDb,
  day: string,
): Promise<void> => {
  await scopedDb(async (tx) => {
    const old = tx
      .select({ id: rollovers.id })
      .from(rollovers)
      .where(lt(rollovers.day, day))
      .orderBy(rollovers.day)
      .limit(1);
    const removed = await tx
      .delete(rollovers)
      .where(eq(rollovers.id, sql`(${old})`))
      .returning({ id: rollovers.id });
    await recordSystemAudit(tx, "system:case-law-reconciliation-rollover", {
      subject: createSafeId<"systemScriptRun">(),
      counts: { reserved: 0, removed: removed.length },
    });
  });
};

/**
 * Spend the rest of the day's allowance. Once the day cannot cover the next
 * item, or a backlog walk stored nothing, the slice asks for no document and
 * takes no turn to ask before the next UTC day.
 */
export const closeWholeSourceRequestDay = async (
  scopedDb: ScopedDb,
  { ceiling, ...request }: WholeSourceRequestDay,
): Promise<void> => {
  await writeDayRequests(scopedDb, {
    ...request,
    requests: sql`greatest(${spentOn(request.day)}, ${ceiling})`,
  });
};
