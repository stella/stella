import { describe, expect, spyOn, test } from "bun:test";

import { rejectionOf } from "@stll/property-testing/rejection";

import { createSafeId } from "@/api/lib/branded-types";
import type { CaseLawPublicReadDb } from "@/api/lib/case-law-public-read-db";
import { getPublicReadStatementTimeoutMs } from "@/api/lib/legal-search/public-read-timeout-context";
import { LIMITS } from "@/api/lib/limits";
import { logger } from "@/api/lib/observability/logger";
import {
  openRequestContext,
  runWithRequestIdScope,
} from "@/api/lib/observability/request-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";

import { isUnavailableTextMarker, isWithdrawnMarker } from "./withdrawn-copies";
import {
  readWithdrawnCopyProjection,
  readWithdrawnCopyProjectionForList,
} from "./withdrawn-copy-read";
import labels from "./withdrawn-decision-labels.gen.json";

const decisionId = createSafeId<"caseLawDecision">();
const laterDecisionId = createSafeId<"caseLawDecision">();
const uncited = { title: "A title that names no decision" };

const failingReader = () => {
  const budgets: (number | undefined)[] = [];
  return {
    budgets,
    caseLawDb: asTestRaw<CaseLawPublicReadDb>(async () => {
      budgets.push(getPublicReadStatementTimeoutMs());
      return await Promise.reject(new TypeError("Fixture read failure"));
    }),
  };
};

const request = async <T>(read: () => Promise<T>) =>
  await runWithRequestIdScope(async () => {
    openRequestContext();
    return await read();
  }, "cs");

describe("withdrawal status that could not be read", () => {
  test("a list hides every decision copy and keeps the rest", async () => {
    const { budgets, caseLawDb } = failingReader();
    await request(async () => {
      const projection = await readWithdrawnCopyProjectionForList({
        values: [{ decisionId }],
        caseLawDb,
      });
      expect(projection.marker({ decisionId })).toBe(labels.textUnavailable.cs);
      expect(projection.marker(null, decisionId)).toBe(
        labels.textUnavailable.cs,
      );
      // The batch did not name it, so no verdict covers it either.
      expect(projection.marker({ decisionId: laterDecisionId })).toBe(
        labels.textUnavailable.cs,
      );
      expect(projection.marker(uncited, null)).toBeNull();
    });
    expect(budgets).toEqual([LIMITS.caseLawWithdrawalStatusListBudgetMs]);
  });

  test("one request waits out one failed read, the next one reads again", async () => {
    const { budgets, caseLawDb } = failingReader();
    const readTwoBatches = async () => {
      for (const id of [decisionId, laterDecisionId]) {
        const projection = await readWithdrawnCopyProjectionForList({
          values: [{ decisionId: id }],
          caseLawDb,
        });
        expect(projection.marker({ decisionId: id })).not.toBeNull();
      }
    };
    await request(readTwoBatches);
    expect(budgets).toHaveLength(1);
    await request(readTwoBatches);
    expect(budgets).toHaveLength(2);
  });

  test("a list that loaded still records the failed read as an error", async () => {
    const errors = spyOn(logger, "error").mockImplementation(() => {});
    try {
      const { caseLawDb } = failingReader();
      await request(
        async () =>
          await readWithdrawnCopyProjectionForList({
            values: [{ decisionId }],
            caseLawDb,
          }),
      );
      expect(errors.mock.calls.map(([event]) => event)).toContain(
        "case_law.withdrawal_status.unread",
      );
    } finally {
      errors.mockRestore();
    }
  });

  test("every other read still fails, also after a list in the same request", async () => {
    const { budgets, caseLawDb } = failingReader();
    await request(async () => {
      await readWithdrawnCopyProjectionForList({
        values: [{ decisionId: laterDecisionId }],
        caseLawDb,
      });
      // The list's own batch and one it did not read.
      for (const id of [laterDecisionId, decisionId]) {
        expect(
          await rejectionOf(
            readWithdrawnCopyProjection({
              values: [{ decisionId: id }],
              caseLawDb,
            }),
          ),
        ).toMatchObject({ _tag: "CaseLawWithdrawalReadError" });
      }
    });
    expect(budgets).toEqual([
      LIMITS.caseLawWithdrawalStatusListBudgetMs,
      undefined,
    ]);
  });
});

test("the two markers are never taken for each other in any language", () => {
  for (const label of Object.values(labels.textUnavailable)) {
    expect(isUnavailableTextMarker(label)).toBe(true);
    expect(isWithdrawnMarker(label)).toBe(false);
  }
  for (const label of Object.values(labels.withdrawn)) {
    expect(isUnavailableTextMarker(label)).toBe(false);
    expect(isWithdrawnMarker(label)).toBe(true);
  }
});
