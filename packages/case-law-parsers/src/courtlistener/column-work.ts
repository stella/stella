/**
 * What comparing the columns of one cluster may cost, over all its opinions.
 *
 * A unit is one token read, compared or held, or one DOM node of a column
 * read for comparison. A count, not a time, so one record always reads the
 * same. Past the limit the remaining columns are named `unaligned`.
 *
 * The largest of 5,507 sampled clusters costs 2.7 million units; the limit
 * leaves room for one almost four times as large.
 */
export const COLUMN_WORK_LIMIT = 10_000_000;

export type ColumnWork = { spent: number };

export const createColumnWork = (): ColumnWork => ({ spent: 0 });

export const workLeft = ({ spent }: ColumnWork): number =>
  Math.max(0, COLUMN_WORK_LIMIT - spent);

/** Charges `units` and says whether the cluster is still within its limit. */
export const spendWork = (work: ColumnWork, units: number): boolean => {
  work.spent += units;
  return work.spent <= COLUMN_WORK_LIMIT;
};
