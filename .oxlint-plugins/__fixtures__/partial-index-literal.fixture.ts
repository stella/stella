// A suppression becoming unused proves the bound-comparison detector stopped firing.

declare const eq: (column: unknown, value: unknown) => unknown;
declare const ne: (column: unknown, value: unknown) => unknown;
declare const inArray: (column: unknown, values: unknown) => unknown;
declare const notInArray: (column: unknown, values: unknown) => unknown;
declare const lifecycleIs: (column: unknown, value: unknown) => unknown;
declare const corpusIndexProjectionIntents: {
  status: unknown;
  indexId: unknown;
};
declare const corpusIndexProjectionStates: { workStatus: unknown };

// oxlint-disable-next-line partial-index-literal/partial-index-literal -- A bound status cannot match the census index.
export const settled = eq(corpusIndexProjectionIntents.status, "settled");

// oxlint-disable-next-line partial-index-literal/partial-index-literal -- A bound negation.
export const notReserved = ne(corpusIndexProjectionIntents.status, "reserved");

// oxlint-disable-next-line partial-index-literal/partial-index-literal -- A bound list, its column on the next line.
export const inFlight = inArray(
  corpusIndexProjectionIntents.status,
  ["append_started", "append_committed"],
);

// oxlint-disable-next-line partial-index-literal/partial-index-literal -- A bound exclusion on a states column.
export const unblocked = notInArray(corpusIndexProjectionStates.workStatus, [
  "blocked",
]);

export const viaAlias = (() => {
  const states = corpusIndexProjectionStates;
  // oxlint-disable-next-line partial-index-literal/partial-index-literal -- A bound status through a table alias.
  return eq(states.workStatus, "eligible");
})();

// expect-clean: partial-index-literal/partial-index-literal
export const rebound = (() => {
  // The same name bound to a row, not the table, later in the file.
  const states = { workStatus: "eligible" };
  return eq(states.workStatus, "eligible");
})();
export const literal = lifecycleIs(corpusIndexProjectionIntents.status, "settled");
export const otherColumn = eq(corpusIndexProjectionIntents.indexId, "case_law_v5");
