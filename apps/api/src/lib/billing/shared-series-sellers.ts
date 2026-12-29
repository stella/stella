import { and, count, eq, isNull, ne, sql } from "drizzle-orm";
import * as v from "valibot";

import { numberSeries, sellerProfiles } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { readBounded } from "@/api/lib/db/read-bounded";

/**
 * The sellers a series for all sellers numbers: those without a default
 * series of their own. A number one of them already used is stepped over for
 * that seller alone.
 */

type SharedSeries = Pick<
  typeof numberSeries.$inferSelect,
  "organizationId" | "documentType"
> & {
  /** Null before the series is saved. */
  id: SafeId<"numberSeries"> | null;
  /** Leaves this seller out. */
  otherThan?: SafeId<"sellerProfile"> | null;
};

const sellersNumberedByShared = (
  tx: Transaction,
  { id, organizationId, documentType, otherThan = null }: SharedSeries,
) =>
  tx
    .select({ id: sellerProfiles.id })
    .from(sellerProfiles)
    .leftJoin(
      numberSeries,
      and(
        eq(numberSeries.organizationId, sellerProfiles.organizationId),
        eq(numberSeries.sellerProfileId, sellerProfiles.id),
        eq(numberSeries.documentType, documentType),
        eq(numberSeries.isDefault, true),
        isNull(numberSeries.archivedAt),
        id === null ? undefined : ne(numberSeries.id, id),
      ),
    )
    .where(
      and(
        eq(sellerProfiles.organizationId, organizationId),
        isNull(sellerProfiles.archivedAt),
        isNull(numberSeries.id),
        otherThan === null ? undefined : ne(sellerProfiles.id, otherThan),
      ),
    );

export type SharedSeriesSellers =
  | { type: "one"; sellerProfileId: SafeId<"sellerProfile"> | null }
  | { type: "several"; total: number };

/** `one` without an id when the series numbers no seller yet. */
export const readSharedSeriesSellers = async (
  tx: Transaction,
  series: SharedSeries,
): Promise<SharedSeriesSellers> => {
  const sellers = await readBounded(sellersNumberedByShared(tx, series), 1);
  if (sellers.type === "complete") {
    return { type: "one", sellerProfileId: sellers.rows.at(0)?.id ?? null };
  }
  const counted = await tx
    .select({ total: count() })
    .from(sellersNumberedByShared(tx, series).as("shared_series_seller"));
  return { type: "several", total: counted[0]?.total ?? 0 };
};

const numberHolderRows = v.array(
  v.object({ number: v.string(), sellers: v.number() }),
);

/** How many sellers of the series already used each number; none is absent. */
export const countSellersWithNumbers = async (
  tx: Transaction,
  series: SharedSeries,
  numbers: readonly string[],
): Promise<ReadonlyMap<string, number>> => {
  const result = await tx.execute(
    sql`SELECT taken.number, count(*)::int AS sellers FROM ${sellersNumberedByShared(tx, series)} AS seller(id) CROSS JOIN LATERAL public.stella_taken_invoice_numbers(seller.id, ${series.documentType}, ARRAY[${sql.join(
      numbers.map((number) => sql`${number}`),
      sql`, `,
    )}]::text[]) AS taken(number) GROUP BY taken.number`,
  );
  return new Map(
    v
      .parse(numberHolderRows, executedRows(result))
      .map(({ number, sellers }) => [number, sellers]),
  );
};
