import { eq } from "drizzle-orm";
import * as v from "valibot";

import { withTestConfig } from "@stll/test-state";

import { contacts, INVOICE_STATUS, invoices } from "@/api/db/schema";
import { env } from "@/api/env";
import createInstructedInvoice from "@/api/handlers/invoices/payment-instructions/create";
import { AUDIT_ACTION, AUDIT_RESOURCE_TYPE } from "@/api/lib/audit-log";
import { cents } from "@/api/lib/money";
import {
  ISSUABLE_SELLER_PARTICULARS,
  seedSellerProfile,
} from "@/api/tests/helpers/issuing-seller";
import { billingActors } from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  createInstructedInvoice,
  "paused instructions leave no draft, then a reviewed cash request saves one unpaid draft across retries",
  async (verify, fixture) => {
    const { request, eventsAbout, testDb, ids } = await billingActors(fixture);
    const sellerProfileId = await seedSellerProfile(testDb, ids.orgA, {
      legalName: "Example Legal s.r.o.",
      ...ISSUABLE_SELLER_PARTICULARS,
      country: "CZ",
      defaultCurrency: "CZK",
      vatPayer: false,
      isDefault: true,
    });
    await testDb
      .update(contacts)
      .set({
        billingAddress: {
          line1: "Masarykova 12",
          city: "Brno",
          postalCode: "602 00",
          country: "CZ",
        },
      })
      .where(eq(contacts.id, ids.contactA));
    const invoiceNumber = "DRAFT-17";
    const totalAmount = cents(0);
    const input = () =>
      request(createInstructedInvoice, {
        by: "owner",
        method: "PUT",
        route: "/v1/invoices/:workspaceId/payment-instructions",
        matter: ids.wsA1,
        params: { workspaceId: ids.wsA1 },
        body: v.parse(createInstructedInvoice.config.body, {
          invoiceNumber,
          invoiceDate: "2026-01-05",
          currency: "CZK",
          sellerProfileId,
          paymentInstruction: { method: "cash", xml: "unavailable" },
          timeEntryIds: [],
          expectedTotalAmount: totalAmount,
        }),
      });
    const resourceType = AUDIT_RESOURCE_TYPE.INVOICE;
    const read = async () => ({
      drafts: await testDb
        .select({
          id: invoices.id,
          status: invoices.status,
          instruction: invoices.paymentInstruction,
          paidAt: invoices.paidAt,
          workspaceId: invoices.workspaceId,
        })
        .from(invoices)
        .where(eq(invoices.invoiceNumber, invoiceNumber)),
      events: await eventsAbout(resourceType),
    });
    await withTestConfig(env, async ({ setConfig }) => {
      setConfig("FEATURE_INVOICE_PAYMENT_INSTRUCTIONS", false);
      await verify({
        read,
        before: { drafts: [], events: new Set() },
        refused: input(),
        refusal: {
          code: 409,
          response: {
            code: "invoice_payment_instruction_paused",
            message: "Writing invoices with payment instructions is paused.",
            hint: "Ask an administrator before creating another draft.",
          },
        },
        recover: async () => {
          setConfig("FEATURE_INVOICE_PAYMENT_INSTRUCTIONS", true);
        },
        retry: input,
        replay: "stored-response",
        seededIds: [ids.invoiceA1, ids.invoiceB1],
        createdResponse: {
          idKey: "id",
          expected: (id) => ({
            id,
            invoiceNumber,
            totalAmount,
            entryCount: 0,
            expenseCount: 0,
          }),
        },
        created: (id) => ({
          drafts: [
            {
              id,
              status: INVOICE_STATUS.DRAFT,
              instruction: "cash",
              paidAt: null,
              workspaceId: ids.wsA1,
            },
          ],
          events: new Set([
            {
              action: AUDIT_ACTION.CREATE,
              resourceType,
              resourceId: id,
              userId: ids.userA1,
            },
            {
              action: AUDIT_ACTION.UPDATE,
              resourceType,
              resourceId: id,
              userId: ids.userA1,
            },
          ]),
        }),
      });
    });
  },
);
