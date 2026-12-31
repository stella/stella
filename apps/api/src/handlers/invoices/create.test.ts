import { Result } from "better-result";
import { describe, expect, test } from "bun:test";

import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import { DatabaseError } from "@/api/lib/errors/tagged-errors";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { PG_ERROR } from "@/api/lib/pg-error";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { withTimeBillingEnrolment } from "@/api/tests/helpers/time-billing-enrolment";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import createInvoice from "./create";

type CreateInvoiceCtx = Parameters<typeof createInvoice.handler>[0];

const createContext = ({
  body,
  safeDb,
  scopedDb,
  recordAuditEvent = async () => {},
}: {
  body: CreateInvoiceCtx["body"];
  safeDb: CreateInvoiceCtx["safeDb"];
  scopedDb: CreateInvoiceCtx["scopedDb"];
  recordAuditEvent?: CreateInvoiceCtx["recordAuditEvent"];
}): CreateInvoiceCtx =>
  withTimeBillingEnrolment(
    asTestRaw<CreateInvoiceCtx>({
      body,
      request: new Request("https://example.test/v1/invoices/ws_test", {
        method: "PUT",
      }),
      route: "/v1/invoices/:workspaceId" satisfies ApiRoutePath,
      safeDb,
      scopedDb,
      recordAuditEvent,
      workspaceId: toSafeId<"workspace">("ws_test"),
      memberRole: sessionMemberRole("owner"),
      session: {
        activeOrganizationId: toSafeId<"organization">("org_test"),
      },
      user: { id: toSafeId<"user">("user_test") },
    }),
  );

const baseBody = (currency: string, ids: string[]): CreateInvoiceCtx["body"] =>
  asTestRaw<CreateInvoiceCtx["body"]>({
    invoiceNumber: "INV-001",
    invoiceDate: "2026-06-14",
    currency,
    timeEntryIds: ids.map((id) => toSafeId<"timeEntry">(id)),
  });

describe("createInvoice", () => {
  test("returns 409 when the invoice number already exists", async () => {
    const { scopedDb } = createScopedDbMock({});
    // The guarded creation now validates and inserts in one transaction.
    const safeDb = asTestRaw<CreateInvoiceCtx["safeDb"]>(async () =>
      Result.err(
        new DatabaseError({
          code: PG_ERROR.UNIQUE_VIOLATION,
          message: "duplicate key",
        }),
      ),
    );

    const result = await createInvoice.handler(
      createContext({
        body: baseBody("USD", ["te_1"]),
        safeDb,
        scopedDb,
      }),
    );

    expect(result).toEqual({
      code: 409,
      response: { message: "An invoice with this number already exists" },
    });
  });
});
