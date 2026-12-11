import { expect, test } from "bun:test";

import { lintSingleRule } from "./lint-single-rule.ts";

const RULE_OPTIONS = {
  owner:
    "the literal comparisons in apps/api/src/lib/legal-search/corpus-index-projection-sql.ts",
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
