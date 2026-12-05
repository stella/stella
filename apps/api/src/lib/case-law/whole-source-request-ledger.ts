import { and, eq, type SQL, sql } from "drizzle-orm";

import type { ScopedDb } from "@/api/db/safe-db-types";
import { caseLawCoverageSlices } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";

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
  const written = await scopedDb(
    async (tx) =>
      // audit: skip — crawl bookkeeping, not a user action
      await tx
        .update(caseLawCoverageSlices)
        .set({ documentRequestDay: day, documentRequests: requests })
        .where(
          and(
            eq(caseLawCoverageSlices.sourceId, sourceId),
            eq(caseLawCoverageSlices.slice, slice),
            guard,
          ),
        )
        .returning({ slice: caseLawCoverageSlices.slice }),
  );
  return written.length === 1;
};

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
  { ceiling, cost, ...request }: WholeSourceRequestDay & { cost: number },
): Promise<boolean> => {
  const charge = Math.min(cost, ceiling);
  const spentToday = spentOn(request.day);
  return await writeDayRequests(scopedDb, {
    ...request,
    requests: sql`${spentToday} + ${charge}`,
    guard: sql`${spentToday} + ${charge} <= ${ceiling}`,
  });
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
    ...request
  }: Omit<WholeSourceRequestDay, "ceiling"> & { cost: number },
): Promise<void> => {
  await writeDayRequests(scopedDb, {
    ...request,
    requests: sql`${spentOn(request.day)} + ${cost}`,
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
