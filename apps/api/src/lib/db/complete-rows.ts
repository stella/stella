declare const completeRowsProof: unique symbol;

/**
 * Every row of a set. Only `readAllPages` and `boundedAll` make one, so a file
 * built from it cannot be missing rows a limited read left behind. A filtered
 * or mapped copy is a plain array again.
 */
export type CompleteRows<TRow> = TRow[] & {
  readonly [completeRowsProof]: true;
};

/** Whether the read stayed within its bound, which proves nothing was cut. */
export const isCompleteWithin = <TRow>(
  rows: TRow[],
  max: number,
): rows is CompleteRows<TRow> => rows.length <= max;
