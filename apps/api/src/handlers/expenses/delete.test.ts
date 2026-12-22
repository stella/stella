import { describe, expect, test } from "bun:test";

import { BILLING_STATUS } from "@/api/db/schema";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  type AuditEvent,
} from "@/api/lib/audit-log";
import { toSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { auditRecorderDouble } from "@/api/tests/helpers/audit-recorder-double";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { withTimeBillingEnrolment } from "@/api/tests/helpers/time-billing-enrolment";
import {
  createScopedDbMock,
  createSelectQueryMock,
} from "@/api/tests/scoped-db-mock";

import deleteExpense from "./delete";

type DeleteExpenseCtx = Parameters<typeof deleteExpense.handler>[0];

const createContext = ({
  safeDb,
  scopedDb,
}: {
  safeDb: DeleteExpenseCtx["safeDb"];
  scopedDb: DeleteExpenseCtx["scopedDb"];
}): DeleteExpenseCtx =>
  withTimeBillingEnrolment(
    asTestRaw<DeleteExpenseCtx>({
      body: { id: toSafeId<"expense">("expense_test") },
      request: new Request("https://example.test/v1/expenses/workspace_test", {
        method: "DELETE",
      }),
      route: "/v1/expenses/:workspaceId" satisfies ApiRoutePath,
      safeDb,
      scopedDb,
      workspaceId: toSafeId<"workspace">("workspace_test"),
      memberRole: sessionMemberRole("owner"),
      session: {
        activeOrganizationId: toSafeId<"organization">("org_test"),
      },
      user: { id: toSafeId<"user">("user_test") },
      recordAuditEvent: async () => {},
    }),
  );

describe("deleteExpense", () => {
  test.each([BILLING_STATUS.DRAFT, BILLING_STATUS.APPROVED])(
    "aborts without auditing when the locked %s write affects no expense",
    async (status) => {
      let audited = false;
      let attempted = false;
      const where = () => ({
        returning: async () => {
          attempted = true;
          return [];
        },
      });
      const { safeDb, scopedDb } = createScopedDbMock({
        select: () => createSelectQueryMock([{ status }]),
        delete: () => ({ where }),
        update: () => ({ set: () => ({ where }) }),
      });
      const result = await deleteExpense.handler({
        ...createContext({ safeDb, scopedDb }),
        recordAuditEvent: auditRecorderDouble(() => {
          audited = true;
        }),
      });

      expect(result).toMatchObject({ code: 500 });
      expect(attempted).toBe(true);
      expect(audited).toBe(false);
    },
  );

  test.each([BILLING_STATUS.DRAFT, BILLING_STATUS.APPROVED])(
    "records the returned %s expense after the locked status check",
    async (status) => {
      const id = toSafeId<"expense">("expense_test");
      const old = {
        amount: 10_000,
        currency: "USD",
        category: "filing_fee",
        matterId: toSafeId<"entity">("matter_test"),
        dateIncurred: "2026-06-14",
      };
      const writtenOff = BILLING_STATUS.WRITTEN_OFF;
      const events: AuditEvent[] = [];
      const { safeDb, scopedDb } = createScopedDbMock({
        select: () => createSelectQueryMock([{ status }]),
        delete: () => ({
          where: () => ({ returning: async () => [{ id, ...old }] }),
        }),
        update: () => ({
          set: () => ({
            where: () => ({
              returning: async () => [{ id, status: writtenOff }],
            }),
          }),
        }),
      });
      const result = await deleteExpense.handler({
        ...createContext({ safeDb, scopedDb }),
        recordAuditEvent: auditRecorderDouble((batch) => {
          events.push(...batch);
        }),
      });
      const deleted = status === BILLING_STATUS.DRAFT;
      expect(result).toEqual({ deleted });
      expect(events).toEqual([
        {
          resourceId: id,
          resourceType: AUDIT_RESOURCE_TYPE.EXPENSE,
          action: deleted ? AUDIT_ACTION.DELETE : AUDIT_ACTION.UPDATE,
          changes: deleted
            ? { deleted: { old, new: null } }
            : { status: { old: status, new: writtenOff } },
        },
      ]);
    },
  );

  test("rejects deleting a billed expense", async () => {
    const { getCallCount, safeDb, scopedDb } = createScopedDbMock({
      select: () =>
        createSelectQueryMock([
          {
            status: BILLING_STATUS.BILLED,
            amount: 10_000,
            currency: "USD",
            category: "filing",
            matterId: toSafeId<"entity">("matter_test"),
            dateIncurred: "2026-06-14",
          },
        ]),
      delete: () => {
        throw new Error("delete should not be called for billed expenses");
      },
      update: () => {
        throw new Error("update should not be called for billed expenses");
      },
    });

    const result = await deleteExpense.handler(
      createContext({ safeDb, scopedDb }),
    );

    expect(result).toEqual({
      code: 400,
      response: {
        message: "Cannot delete a billed expense; revert the invoice first",
      },
    });
    expect(getCallCount()).toBe(1);
  });
});
