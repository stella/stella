import { panic, Result } from "better-result";
import { expect } from "bun:test";
import { eq, isNotNull } from "drizzle-orm";

import { INVOICE_STATUS, invoices, sellerProfiles } from "@/api/db/schema";
import transitionInvoice from "@/api/handlers/invoices/transition";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { redecideDraftLineVat } from "@/api/lib/billing/invoice-line-vat";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { withInvoiceWorkflow } from "@/api/tests/helpers/invoice-workflow";
import { ISSUABLE_SELLER_PARTICULARS } from "@/api/tests/helpers/issuing-seller";
import { readTransitionBody } from "@/api/tests/helpers/read-invoice-transition";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  transitionInvoice,
  "only an authorized owner finalizes the selected draft once and preserves its manual number",
  async (verify, databaseUrl) => {
    await withInvoiceWorkflow(
      databaseUrl,
      async ({
        context,
        workspaceId,
        userId,
        read,
        before,
        target,
        sibling,
      }) => {
        const invoiceId = target.invoice.id;
        const invoiceNumber = "MANUAL-001";
        const sellerProfileId = createSafeId<"sellerProfile">();
        const request = (role: "intern" | "owner") =>
          context("POST", role, {
            invoiceId,
            child: { path: "/transition", route: "/transition" },
          });
        const { safeDb, scopedDb, session } = request("owner");
        await scopedDb(async (tx) => {
          await tx.insert(sellerProfiles).values({
            id: sellerProfileId,
            organizationId: session.activeOrganizationId,
            legalName: "Kanzlei Rhein",
            ...ISSUABLE_SELLER_PARTICULARS,
            country: "DE",
            defaultCurrency: target.invoice.currency,
          });
          await tx
            .update(invoices)
            .set({ invoiceNumber, sellerProfileId })
            .where(eq(invoices.id, invoiceId));
          // Choosing the seller decides the VAT of the lines, as in an update.
          const [draft = panic("The draft was seeded")] = await tx
            .select()
            .from(invoices)
            .where(eq(invoices.id, invoiceId))
            .limit(1);
          expect(
            await redecideDraftLineVat(tx, {
              invoiceId,
              organizationId: session.activeOrganizationId,
              draft,
              now: target.seededAt,
              // Preparation: only the issue below is audited.
              recordAuditEvent: async () => undefined,
            }),
          ).toEqual(Result.ok("changed"));
        });
        const body = await readTransitionBody({
          safeDb,
          scope: {
            organizationId: session.activeOrganizationId,
            workspaceId,
            invoiceId,
          },
          action: "finalize",
        });
        const input = (role: "intern" | "owner") =>
          createTestHandlerContext<
            Parameters<typeof transitionInvoice.handler>[0]
          >({
            ...request(role),
            params: { workspaceId, invoiceId },
            body,
          });
        const issue = { invoiceId, invoiceNumber, sellerProfileId };
        await verify({
          read: async () => ({
            ...(await read()),
            issue: await scopedDb(async (tx) =>
              (
                await tx
                  .select({
                    invoiceId: invoices.id,
                    invoiceNumber: invoices.invoiceNumber,
                    sellerProfileId: invoices.sellerProfileId,
                    issued: isNotNull(invoices.finalizedAt),
                  })
                  .from(invoices)
                  .where(eq(invoices.id, invoiceId))
                  .limit(1)
              ).at(0),
            ),
          }),
          before: { ...before, issue: { ...issue, issued: false } },
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: () => input("owner"),
          success: { id: invoiceId },
          replay: {
            code: 409,
            response: {
              code: "invoice_transition_unavailable",
              message: "Cannot finalize invoice from its current status",
            },
          },
          after: {
            ...before,
            invoices: new Set([
              sibling.invoice,
              { ...target.invoice, status: INVOICE_STATUS.FINALIZED },
            ]),
            issue: { ...issue, issued: true },
            events: new Set([
              { action: AUDIT_ACTION.UPDATE, resourceId: invoiceId, userId },
            ]),
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
