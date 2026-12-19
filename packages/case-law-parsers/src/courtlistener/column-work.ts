/**
 * What comparing the columns of one cluster may cost, over all its opinions.
 *
 * A unit is one token read, indexed, compared or held, one pair of positions
 * of an alignment, one DOM node of a column read for comparison, or one mark
 * of its structure. A count, not a time, so one record always reads the same.
 *
 * Work is charged before it is done. The first charge that does not fit ends
 * the comparison of the whole cluster: no later one fits either, however
 * small, and the column at hand and all after it are named `unaligned`.
 *
 * The largest of 5,507 sampled clusters costs 5.2 million units and the next
 * 2.6 million.
 */
export const COLUMN_WORK_LIMIT = 10_000_000;

export type ColumnWork = { left: number; status: "open" | "spent" };

export const createColumnWork = (limit = COLUMN_WORK_LIMIT): ColumnWork => ({
  left: limit,
  status: "open",
});

/** Charges `units`, or ends the work where they do not fit. */
export const spendWork = (work: ColumnWork, units: number): boolean => {
  if (work.status === "spent" || units > work.left) {
    work.status = "spent";
    return false;
  }
  work.left -= units;
  return true;
};
