// Number series counters use PostgreSQL's signed four-byte integer.
export const MAX_NUMBER_SEQUENCE = 2_147_483_647;

/** Zero represents an unused period. Never preview an unallocatable value. */
export const nextNumberSequence = (lastValue: number): number | null =>
  Number.isInteger(lastValue) &&
  lastValue >= 0 &&
  lastValue < MAX_NUMBER_SEQUENCE
    ? lastValue + 1
    : null;
