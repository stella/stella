import { eq, inArray } from "drizzle-orm";

import {
  auditLogs,
  INVOICE_STATUS,
  invoices,
  numberSeries,
  numberSeriesAllocations,
  numberSeriesCounters,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import transitionInvoice from "@/api/handlers/invoices/transition";
import { AUDIT_ACTION, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId, type SafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  ISSUABLE_BUYER_PARTICULARS,
  removeIssuingSeller,
  seedIssuingSeller,
} from "@/api/tests/helpers/issuing-seller";
import { readTransitionBody } from "@/api/tests/helpers/read-invoice-transition";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";
import { enrolTimeBilling } from "@/api/tests/helpers/time-billing-enrolment";

testRlsWriteWorkflow(
  transitionInvoice,
  "an exhausted period preserves its draft and the next period issues once",
  async (verify, { testDb, ids }) => {
    const { orgA: organizationId, wsA1: workspaceId, userA1: userId } = ids;
    const seriesId = createSafeId<"numberSeries">();
    const blocked = createSafeId<"invoice">();
    const next = createSafeId<"invoice">();
    const invoiceIds = [blocked, next];
    const sellerProfileId = await seedIssuingSeller(testDb, organizationId);
    try {
      await enrolTimeBilling(testDb, [{ organizationId, userId }]);
      await testDb.insert(numberSeries).values({
        id: seriesId,
        organizationId,
        sellerProfileId,
        documentType: "invoice",
        name: "Annual invoices",
        pattern: "YEAR-{YYYY}-{SEQ}",
        padding: 3,
        isDefault: true,
      });
      const full = { periodKey: "YEAR-2028-", lastValue: 2_147_483_647 };
      await testDb
        .insert(numberSeriesCounters)
        .values({ organizationId, seriesId, ...full });
      const draft = {
        organizationId,
        workspaceId,
        sellerProfileId,
        currency: "USD",
        // Keep the draft totals current so the only audited change is issuance.
        netAmount: cents(0),
        vatAmount: cents(0),
        status: INVOICE_STATUS.DRAFT,
        invoiceNumber: null,
        ...ISSUABLE_BUYER_PARTICULARS,
      };
      await testDb.insert(invoices).values([
        { ...draft, id: blocked, invoiceDate: "2028-12-31" },
        { ...draft, id: next, invoiceDate: "2029-01-01" },
      ]);
      const safeDb = createSafeDb(
        testDb,
        [workspaceId],
        organizationId,
        userId,
      );
      const read = async (invoiceId: SafeId<"invoice">) => ({
        invoiceId,
        body: await readTransitionBody({
          safeDb,
          scope: { organizationId, workspaceId, invoiceId },
          action: "finalize",
        }),
      });
      const readBlocked = await read(blocked);
      const readNext = await read(next);
      const input = ({ invoiceId, body }: Awaited<ReturnType<typeof read>>) => {
        const request = new Request(
          `https://example.test/v1/invoices/${workspaceId}/${invoiceId}/transition`,
          { method: "POST" },
        );
        return createTestHandlerContext<
          Parameters<typeof transitionInvoice.handler>[0]
        >({
          request,
          route: "/v1/invoices/:workspaceId/:invoiceId/transition",
          params: { workspaceId, invoiceId },
          body,
          workspaceId,
          session: { activeOrganizationId: organizationId },
          user: { id: userId },
          getActiveWorkspaceIds: async () => [workspaceId],
          getAccessibleWorkspaces: async () => [
            { id: workspaceId, status: "active" },
          ],
          getWorkspaceAccess: async () => ({
            id: workspaceId,
            status: "active",
          }),
          safeDb,
          scopedDb: createScopedDb(
            testDb,
            [workspaceId],
            organizationId,
            userId,
          ),
          audit: createAuditRecorder({
            organizationId,
            workspaceId,
            userId,
            request,
            server: null,
          }),
        });
      };
      const unchanged = {
        id: blocked,
        status: INVOICE_STATUS.DRAFT,
        number: null,
      };
      const number = "YEAR-2029-001";
      await verify({
        read: async () => ({
          documents: new Set(
            await testDb
              .select({
                id: invoices.id,
                status: invoices.status,
                number: invoices.invoiceNumber,
              })
              .from(invoices)
              .where(inArray(invoices.id, invoiceIds)),
          ),
          periods: new Set(
            await testDb
              .select({
                periodKey: numberSeriesCounters.periodKey,
                lastValue: numberSeriesCounters.lastValue,
              })
              .from(numberSeriesCounters)
              .where(eq(numberSeriesCounters.seriesId, seriesId)),
          ),
          receipts: await testDb
            .select({
              invoiceId: numberSeriesAllocations.invoiceId,
              number: numberSeriesAllocations.number,
            })
            .from(numberSeriesAllocations)
            .where(eq(numberSeriesAllocations.seriesId, seriesId)),
          events: await testDb
            .select({
              action: auditLogs.action,
              resourceId: auditLogs.resourceId,
              userId: auditLogs.userId,
              changes: auditLogs.changes,
            })
            .from(auditLogs)
            .where(inArray(auditLogs.resourceId, invoiceIds)),
        }),
        before: {
          documents: new Set([unchanged, { ...unchanged, id: next }]),
          periods: new Set([full]),
          receipts: [],
          events: [],
        },
        refused: input(readBlocked),
        refusal: {
          code: 409,
          response: { code: "conflict", message: "Number series exhausted" },
        },
        retry: () => input(readNext),
        replay: {
          code: 409,
          response: {
            code: "invoice_transition_unavailable",
            message: "Cannot finalize invoice from its current status",
          },
        },
        success: { id: next },
        after: {
          documents: new Set([
            unchanged,
            { id: next, status: INVOICE_STATUS.FINALIZED, number },
          ]),
          periods: new Set([full, { periodKey: "YEAR-2029-", lastValue: 1 }]),
          receipts: [{ invoiceId: next, number }],
          events: [
            {
              action: AUDIT_ACTION.UPDATE,
              resourceId: next,
              userId,
              changes: {
                status: {
                  old: INVOICE_STATUS.DRAFT,
                  new: INVOICE_STATUS.FINALIZED,
                },
                action: { old: null, new: "finalize" },
                invoiceNumber: { old: null, new: number },
              },
            },
          ],
        },
      });
    } finally {
      await testDb.delete(numberSeries).where(eq(numberSeries.id, seriesId));
      await testDb.delete(invoices).where(inArray(invoices.id, invoiceIds));
      await removeIssuingSeller(testDb, sellerProfileId);
    }
  },
);
