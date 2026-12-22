/** An act whose publisher relations were not read: no amendment is known. */
export const amendmentsNotTracked = () => ({
  items: [],
  observedAt: null,
  coverage: { type: "not-tracked" as const },
  truncated: false,
});
