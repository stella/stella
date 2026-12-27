import { describe, expect, test } from "bun:test";

import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { withTimeBillingEnrolment } from "@/api/tests/helpers/time-billing-enrolment";
import {
  createScopedDbMock,
  createSelectQueryMock,
} from "@/api/tests/scoped-db-mock";

import updateExpense from "./update";

type UpdateExpenseCtx = Parameters<typeof updateExpense.handler>[0];

/**
 * A currency change with no amount restates the expense, because the stored
 * integer means nothing without its code. Restating can land outside what the
 * new currency's column can carry, and that has to be refused rather than
 * written: three decimals from none multiplies by a thousand.
 */

const SEEN_AT = "2026-07-01T09:00:00.000Z";

const existingExpense = (amountCents: number) => ({
  status: "draft",
  dateIncurred: "2026-07-01",
  amount: cents(amountCents),
  currency: "JPY",
  category: "filing_fee",
  description: "test",
  invoiceDescription: null,
  billable: true,
  markup: 0,
  matterId: toSafeId<"entity">("matter_test"),
  updatedAt: new Date(SEEN_AT),
});

const runUpdate = async (
  amountCents: number,
  change?: Partial<UpdateExpenseCtx["body"]>,
) => {
  const written: Record<string, unknown>[] = [];
  let audited = 0;
  const { getCallCount, safeDb } = createScopedDbMock({
    select: () => createSelectQueryMock([existingExpense(amountCents)]),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        written.push(values);
        return {
          where: () => ({ returning: async () => await Promise.resolve([{}]) }),
        };
      },
    }),
  });
  const result = await updateExpense.handler(
    withTimeBillingEnrolment(
      asTestRaw<UpdateExpenseCtx>({
        body: {
          id: toSafeId<"expense">("expense_test"),
          ...(change ?? { currency: "KWD" }),
        },
        request: new Request(
          "https://example.test/v1/expenses/workspace_test",
          {
            method: "PATCH",
          },
        ),
        route: "/v1/expenses/:workspaceId" satisfies ApiRoutePath,
        safeDb,
        workspaceId: toSafeId<"workspace">("workspace_test"),
        memberRole: sessionMemberRole("owner"),
        session: {
          activeOrganizationId: toSafeId<"organization">("org_test"),
        },
        user: { id: toSafeId<"user">("user_test") },
        recordAuditEvent: async () => {
          audited += 1;
        },
      }),
    ),
  );
  return { audited, getCallCount, result, written };
};

describe("updateExpense currency restatement range", () => {
  test("refuses a restated amount past the safe integer range", async () => {
    // Fine as a yen amount; a thousand times it is not a number that still
    // names itself once it crosses the API as JSON.
    const { getCallCount, result } = await runUpdate(
      Math.floor(Number.MAX_SAFE_INTEGER / 1000) + 1,
    );

    expect(result).toEqual({
      code: 400,
      response: {
        message:
          "This expense cannot be restated in the new currency; " +
          "send the amount in that currency instead",
      },
    });
    // Refusal completes without opening another transaction.
    expect(getCallCount()).toBe(1);
  });

  test("refuses a restated amount the new currency rounds to nothing", async () => {
    // 1 dinar-thousandth cannot come from a currency with a coarser unit
    // going the other way; here 0 yen restated is below the positivity check.
    const { result } = await runUpdate(0);

    expect(result).toMatchObject({ code: 400 });
  });

  test("accepts a restatement that stays inside the range", async () => {
    // 7 yen is 7.000 dinars, so the write carries 7000 rather than the 7 it
    // would keep if the currency changed on its own.
    const { result, written } = await runUpdate(7);

    expect(result).toEqual({ id: toSafeId<"expense">("expense_test") });
    expect(written.at(0)).toMatchObject({ amount: 7000, currency: "KWD" });
  });
});

describe("an edit that names only the expense", () => {
  test("changes nothing and succeeds", async () => {
    const { audited, result, written } = await runUpdate(700, {
      expectedUpdatedAt: SEEN_AT,
    });

    expect(result).toEqual({ id: toSafeId<"expense">("expense_test") });
    expect(written).toEqual([]);
    expect(audited).toBe(0);
  });

  test("is refused when the expense changed", async () => {
    const { result, written } = await runUpdate(700, {
      expectedUpdatedAt: "2026-07-01T08:00:00.000Z",
    });

    expect(result).toMatchObject({ code: 409 });
    expect(written).toEqual([]);
  });
});
