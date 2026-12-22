/**
 * What comparing the columns of one cluster may cost, over all its opinions.
 *
 * A unit is one token read, indexed, compared or held, one text or block
 * visited, one place read by an alignment, one DOM node built for a column read
 * for comparison, or one mark of its structure. A count, not a time, so one
 * record always reads the same.
 *
 * Work is charged before it is done. The first charge that does not fit ends
 * the comparison of the whole cluster: no later one fits either, however
 * small, and the column at hand and all after it are named `unaligned`.
 *
 * Of 5,507 sampled clusters, 3 cost more than the limit, up to 60 million
 * units. The next costs 9.4 million, and all but one in a hundred under 1
 * million.
 */
export const COLUMN_WORK_LIMIT = 10_000_000;

export type ColumnWork = { left: number; status: "open" | "spent" };

export const createColumnWork = (limit = COLUMN_WORK_LIMIT): ColumnWork => ({
  left: limit,
  status: "open",
});

/** A call, so that a later one is not read as settled by the one before. */
export const hasEnded = ({ status }: ColumnWork): boolean => status === "spent";

export const endWork = (work: ColumnWork): void => {
  work.status = "spent";
};

/** Charges `units`, or ends the work where they do not fit. */
export const spendWork = (work: ColumnWork, units: number): boolean => {
  if (work.status === "spent" || units > work.left) {
    endWork(work);
    return false;
  }
  work.left -= units;
  return true;
};
