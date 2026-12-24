import { describe, expect, mock, test } from "bun:test";

import {
  BILLING_STATUS,
  INVOICE_STATUS,
  invoices,
  sellerProfiles,
} from "@/api/db/schema";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { withTimeBillingEnrolment } from "@/api/tests/helpers/time-billing-enrolment";
import {
  createScopedDbMock,
  createSelectQueryMock,
} from "@/api/tests/scoped-db-mock";

import addEntries from "./add";

type AddEntriesCtx = Parameters<typeof addEntries.handler>[0];

const createContext = (
  body: AddEntriesCtx["body"],
  safeDb: AddEntriesCtx["safeDb"],
): AddEntriesCtx => {
  const { scopedDb } = createScopedDbMock({});
  return withTimeBillingEnrolment(
    asTestRaw<AddEntriesCtx>({
      body,
      request: new Request(
        "https://example.test/v1/invoices/ws_test/inv_test/entries",
        { method: "POST" },
      ),
      route:
        "/v1/invoices/:workspaceId/:invoiceId/entries" satisfies ApiRoutePath,
      safeDb,
      scopedDb,
      params: {
        workspaceId: toSafeId<"workspace">("ws_test"),
        invoiceId: toSafeId<"invoice">("inv_test"),
      },
      workspaceId: toSafeId<"workspace">("ws_test"),
      memberRole: sessionMemberRole("owner"),
      session: { activeOrganizationId: toSafeId<"organization">("org_test") },
      user: { id: toSafeId<"user">("user_test") },
      recordAuditEvent: async () => {},
    }),
  );
};

describe("addEntries currency enforcement", () => {
  test("rejects a time entry whose currency differs from the invoice", async () => {
    const { safeDb } = createScopedDbMock({
      query: {
        invoices: {
          findFirst: async () => ({
            id: toSafeId<"invoice">("inv_test"),
            status: INVOICE_STATUS.DRAFT,
            currency: "USD",
          }),
        },
      },
      select: () =>
        createSelectQueryMock([
          {
            id: toSafeId<"timeEntry">("te_1"),
            status: BILLING_STATUS.APPROVED,
            billable: true,
            invoiceId: null,
            currency: "EUR",
          },
        ]),
    });

    const result = await addEntries.handler(
      createContext(
        asTestRaw<AddEntriesCtx["body"]>({
          timeEntryIds: [toSafeId<"timeEntry">("te_1")],
        }),
        safeDb,
      ),
    );

    expect(result).toEqual({
      code: 400,
      response: {
        message: "All time entries must match the invoice currency",
      },
    });
  });

  test.each(["time entries", "expenses"])(
    "returns a retryable conflict when a claim count changes: %s",
    async (source) => {
      let auditCalls = 0;
      const lockInvoiceForUpdate = mock(async () => [
        {
          id: toSafeId<"invoice">("inv_test"),
          totalAmount: 0,
          currency: "USD",
          finalizedAt: null,
          sellerProfileId: toSafeId<"sellerProfile">("seller_test"),
          buyerCountry: null,
          buyerVatId: null,
          invoiceDate: "2026-01-02",
          taxableSupplyDate: null,
        },
      ]);
      const { safeDb } = createScopedDbMock({
        execute: async () => [{ id: toSafeId<"workspace">("ws_test") }],
        selectDistinct: () => createSelectQueryMock([]),
        // The invoice holds no lines yet, so the line limit leaves room.
        $count: async () => 0,
        query: {
          invoices: {
            findFirst: async () => ({
              id: toSafeId<"invoice">("inv_test"),
              status: INVOICE_STATUS.DRAFT,
              currency: "USD",
              totalAmount: 0,
            }),
          },
        },
        select: (fields?: object) => ({
          from: (table: unknown) => {
            if (table === invoices) {
              return {
                where: () => ({
                  limit: () => ({
                    for: lockInvoiceForUpdate,
                  }),
                }),
              };
            }

            if (table === sellerProfiles) {
              return createSelectQueryMock([
                { country: "DE", vatId: null, vatPayer: false },
              ]).from();
            }

            return createSelectQueryMock(
              fields && "status" in fields
                ? [
                    {
                      id: toSafeId<"timeEntry">("te_1"),
                      status: BILLING_STATUS.APPROVED,
                      billable: true,
                      invoiceId: null,
                      currency: "USD",
                    },
                  ]
                : [],
            ).from();
          },
        }),
        update: () => ({
          set: () => ({
            where: () => ({
              returning: async () => [],
            }),
          }),
        }),
      });

      const body =
        source === "time entries"
          ? { timeEntryIds: [toSafeId<"timeEntry">("te_1")] }
          : { expenseIds: [toSafeId<"expense">("exp_1")] };
      const ctx = createContext(body, safeDb);

      const result = await addEntries.handler(
        withTimeBillingEnrolment(
          asTestRaw<AddEntriesCtx>({
            ...ctx,
            recordAuditEvent: async () => {
              auditCalls += 1;
            },
          }),
        ),
      );

      expect(result).toEqual({
        code: 409,
        response: {
          message: "Some entries were modified concurrently; please retry",
        },
      });
      expect(auditCalls).toBe(0);
      expect(lockInvoiceForUpdate).toHaveBeenCalledWith("update");
    },
  );
});
