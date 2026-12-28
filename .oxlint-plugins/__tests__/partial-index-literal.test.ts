import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE_OPTIONS = {
  owner: "the literal comparisons in apps/api/src/db/literal-comparison.ts",
  columns: {
    corpusIndexProjectionIntents: [
      "status",
      "appendDelivery",
      "cleanupAttempts",
    ],
    corpusIndexProjectionStates: [
      "workStatus",
      "desiredAction",
      "appliedAction",
    ],
  },
} as const;

const lint = async (source: string) =>
  lintSingleRule("partial-index-literal", source, {
    sourcePath: "apps/api/src/lib/legal-search/query.ts",
    ruleOptions: RULE_OPTIONS,
  });

const DECLARATIONS = `declare const eq: (column: unknown, value: unknown) => unknown;
declare const ne: (column: unknown, value: unknown) => unknown;
declare const inArray: (column: unknown, values: unknown) => unknown;
declare const notInArray: (column: unknown, values: unknown) => unknown;
declare const lifecycleIs: (column: unknown, value: unknown) => unknown;
declare const corpusIndexProjectionIntents: {
  status: unknown;
  indexId: unknown;
};
declare const corpusIndexProjectionStates: { workStatus: unknown };
`;

test("reports bound comparisons on configured partial-index columns", async () => {
  expect(
    await lint(
      `${DECLARATIONS}export const a = eq(corpusIndexProjectionIntents.status, "settled");`,
    ),
  ).toEqual([11]);
  expect(
    await lint(
      `${DECLARATIONS}export const a = ne(corpusIndexProjectionIntents.status, "reserved");`,
    ),
  ).toEqual([11]);
  expect(
    await lint(
      `${DECLARATIONS}export const a = inArray(corpusIndexProjectionIntents.status, ["append_started"]);`,
    ),
  ).toEqual([11]);
  expect(
    await lint(
      `${DECLARATIONS}export const a = notInArray(corpusIndexProjectionStates.workStatus, ["blocked"]);`,
    ),
  ).toEqual([11]);
  expect(
    await lint(
      `${DECLARATIONS}const states = corpusIndexProjectionStates;
export const a = eq(states.workStatus, "eligible");`,
    ),
  ).toEqual([12]);
});

test("allows literal helpers, unconfigured columns, and shadowed bindings", async () => {
  expect(
    await lint(
      `${DECLARATIONS}export const a = lifecycleIs(corpusIndexProjectionIntents.status, "settled");`,
    ),
  ).toEqual([]);
  expect(
    await lint(
      `${DECLARATIONS}export const a = eq(corpusIndexProjectionIntents.indexId, "case_law_v5");`,
    ),
  ).toEqual([]);
  expect(
    await lint(
      `${DECLARATIONS}export const a = (states: { workStatus: string }) => eq(states.workStatus, "eligible");`,
    ),
  ).toEqual([]);
});

const RELATIONAL = `${DECLARATIONS}declare const tx: { query: Record<string, Record<string, (config: unknown) => unknown>> };
`;

test("reports a configured column in a relational filter, also in its groups", async () => {
  expect(
    await lint(
      `${RELATIONAL}export const a = tx.query.corpusIndexProjectionIntents.findFirst({ where: { status: { eq: "settled" } } });`,
    ),
  ).toEqual([12]);
  expect(
    await lint(
      `${RELATIONAL}export const a = tx.query.corpusIndexProjectionStates.findMany({
  where: { AND: [{ indexId: "a" }, { OR: [{ NOT: { workStatus: "eligible" } }] }] },
});`,
    ),
  ).toEqual([13]);
});

test("reports a bound comparison on the row of a RAW callback", async () => {
  expect(
    await lint(
      `${RELATIONAL}export const a = tx.query.corpusIndexProjectionIntents.findFirst({
  where: { RAW: (row: { status: unknown }) => eq(row.status, "settled") },
});`,
    ),
  ).toEqual([13]);
  expect(
    await lint(
      `${RELATIONAL}export const a = tx.query.corpusIndexProjectionStates.findMany({
  where: { OR: [{ RAW: (row: { workStatus: unknown }) => and(eq(row.workStatus, "eligible")) }] },
});`,
    ),
  ).toEqual([13]);
});

test("a callback's row is its table only as the first parameter of that table's RAW", async () => {
  expect(
    await lint(
      `${RELATIONAL}export const a = tx.query.organizations.findFirst({
  where: { RAW: (row: { status: unknown }) => eq(row.status, "settled") },
});
export const b = tx.query.corpusIndexProjectionIntents.findFirst({
  where: { RAW: (_: unknown, operators: { status: unknown }) => eq(operators.status, "settled") },
  extras: { RAW: (row: { status: unknown }) => eq(row.status, "settled") },
});
export const c = [1].map((row) => eq(row.status, "settled"));`,
    ),
  ).toEqual([]);
});

test("allows a literal in a relational filter, selected columns and other tables", async () => {
  expect(
    await lint(
      `${RELATIONAL}export const a = tx.query.corpusIndexProjectionIntents.findFirst({
  columns: { status: true },
  where: { indexId: { eq: "a" }, RAW: (row: { status: unknown }) => lifecycleIs(row.status, "settled") },
});`,
    ),
  ).toEqual([]);
  expect(
    await lint(
      `${RELATIONAL}export const a = tx.query.organizations.findFirst({ where: { status: { eq: "settled" } } });`,
    ),
  ).toEqual([]);
});
