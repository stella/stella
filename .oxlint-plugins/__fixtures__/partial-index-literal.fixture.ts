// A suppression becoming unused proves the bound-comparison detector stopped firing.

import { corpusIndexProjectionIntents as revisionsTable } from "../../apps/api/src/db/schema/corpus-index-projections.ts";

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

// oxlint-disable-next-line partial-index-literal/partial-index-literal -- A bound status on a renamed import of the table.
export const viaImport = eq(revisionsTable.status, "settled");

const intents = corpusIndexProjectionIntents;

export const viaAlias = (() => {
  const states = corpusIndexProjectionStates;
  // oxlint-disable-next-line partial-index-literal/partial-index-literal -- A bound status through a table alias.
  return eq(states.workStatus, "eligible");
})();

export const viaChain = (() => {
  const revisions = intents;
  // oxlint-disable-next-line partial-index-literal/partial-index-literal -- A bound status through an alias of an alias.
  return eq(revisions.status, "applied");
})();

declare const alias: (table: unknown, name: string) => typeof corpusIndexProjectionIntents;
const reopened = alias(corpusIndexProjectionIntents, "reopened");
// oxlint-disable-next-line partial-index-literal/partial-index-literal -- A bound status on a drizzle alias.
export const viaDrizzleAlias = eq(reopened.status, "settled");

export const shadowedThenAliased = (() => {
  // oxlint-disable-next-line no-shadow -- The case is the shadow.
  const shadow = (intents: { status: string }) => intents.status;
  // oxlint-disable-next-line partial-index-literal/partial-index-literal -- A shadow in a sibling scope leaves the outer alias.
  return [shadow, eq(intents.status, "reserved")];
})();

declare const tx: {
  query: Record<
    "corpusIndexProjectionIntents",
    Record<"findFirst" | "findMany", (config: unknown) => unknown>
  >;
};
export const viaRelationalFilter = tx.query.corpusIndexProjectionIntents.findFirst({
  where: {
    indexId: { eq: "case_law_v5" },
    // oxlint-disable-next-line partial-index-literal/partial-index-literal -- A bound status in a relational filter.
    status: { eq: "settled" },
  },
});
export const viaRelationalGroup = tx.query.corpusIndexProjectionIntents.findMany({
  where: {
    // oxlint-disable-next-line partial-index-literal/partial-index-literal -- A bound status inside a filter group.
    OR: [{ indexId: "case_law_v5" }, { NOT: { status: "settled" } }],
  },
});
export const viaRawCallback = tx.query.corpusIndexProjectionIntents.findFirst({
  where: {
    // oxlint-disable-next-line partial-index-literal/partial-index-literal -- A bound status on the row of a RAW callback.
    RAW: (row: typeof corpusIndexProjectionIntents) => eq(row.status, "settled"),
  },
});

// expect-clean: partial-index-literal/partial-index-literal
export const rebound = (() => {
  // The same name bound to a row, not the table.
  const states = { workStatus: "eligible" };
  return eq(states.workStatus, "eligible");
})();
export const parameter = (states: { workStatus: string }) =>
  eq(states.workStatus, "eligible");
// oxlint-disable-next-line no-shadow -- The case is the shadow.
export const shadowedTable = (corpusIndexProjectionIntents: { status: string }) =>
  eq(corpusIndexProjectionIntents.status, "settled");
export const reassignable = (() => {
  let revisions = corpusIndexProjectionIntents;
  revisions = { ...revisions };
  return eq(revisions.status, "settled");
})();
export const literal = lifecycleIs(corpusIndexProjectionIntents.status, "settled");
export const otherColumn = eq(corpusIndexProjectionIntents.indexId, "case_law_v5");
export const relationalLiteral = tx.query.corpusIndexProjectionIntents.findFirst({
  columns: { status: true },
  where: {
    indexId: { eq: "case_law_v5" },
    RAW: (row: { status: unknown }) => lifecycleIs(row.status, "settled"),
  },
});
