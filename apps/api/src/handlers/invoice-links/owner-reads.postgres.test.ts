import { panic, Result } from "better-result";
import { describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { createTestState } from "@stll/test-state";

import {
  INVOICE_PAYMENT_ORIGIN,
  INVOICE_STATUS,
  invoiceAdvanceDeductions,
  invoiceLines,
  invoicePayments,
  invoices,
} from "@/api/db/schema";
import {
  createScopedDb,
  createTenantlessDb,
  markRlsDatabase,
} from "@/api/db/scoped";
import { env } from "@/api/env";
import { loadLinkedInvoiceData } from "@/api/handlers/invoice-links/document";
import { createSendInvoice } from "@/api/handlers/invoices/sends/create";
import { resolveInvoiceLink } from "@/api/lib/billing/invoice-links";
import {
  layOutInvoiceDocument,
  loadedInvoiceLedger,
  loadInvoiceDocument,
} from "@/api/lib/billing/invoice-pdf/document";
import { createSafeId } from "@/api/lib/branded-types";
import { executedRows } from "@/api/lib/db/executed-rows";
import { cents } from "@/api/lib/money";
import type { TokenScopedDatabase } from "@/api/lib/root-scoped-db";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { seedSellerProfile } from "@/api/tests/helpers/issuing-seller";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import { seedInvoiceSendScaling } from "@/api/tests/read-scaling/invoice-sends";

const state = createTestState({ file: import.meta.path, config: env });

const LINE = {
  description: "Contract review",
  quantity: "1",
  unitPrice: cents(1000),
  vatRateBps: 2100,
  vatTreatment: "domestic_vat",
  netAmount: cents(1000),
  vatAmount: cents(210),
  grossAmount: cents(1210),
  source: "manual",
} as const;

const TOTALS = {
  netAmount: cents(1000),
  vatAmount: cents(210),
  totalAmount: cents(1210),
};

/**
 * The link's functions run as the table owner. Only an owner that is an
 * ordinary role shows what they can read: row security never binds a superuser.
 */
describe.skipIf(process.env["STELLA_RUN_POSTGRES_TESTS"] !== "true")(
  "an invoice link where the table owner is an ordinary role",
  () => {
    test("states the seller and the deducted advances the firm's own document does", async () => {
      state.setConfig("FEATURE_TIME_BILLING", true);
      state.setConfig("FEATURE_INVOICE_LINKS", true);
      const url = process.env["DATABASE_URL"] ?? panic("DATABASE_URL required");
      await withGatedTestClients(url, async ({ openClient }) => {
        const db = markRlsDatabase(openClient({ max: 1 }).db);
        const owners = v.parse(
          v.array(
            v.object({
              forced: v.boolean(),
              rolbypassrls: v.boolean(),
              rolsuper: v.boolean(),
            }),
          ),
          executedRows(
            await db.execute(sql`
              SELECT relation.relforcerowsecurity AS forced, owner.rolsuper, owner.rolbypassrls
              FROM pg_catalog.pg_class AS relation
              JOIN pg_catalog.pg_roles AS owner ON owner.oid = relation.relowner
              WHERE relation.oid IN ('public.seller_profiles'::regclass, 'public.invoice_advance_deductions'::regclass)
            `),
          ),
        );
        expect(owners).toEqual([
          { forced: true, rolbypassrls: false, rolsuper: false },
          { forced: true, rolbypassrls: false, rolsuper: false },
        ]);

        const { cleanup, context } = await seedInvoiceSendScaling(db, 1);
        const organizationId = context.session.activeOrganizationId;
        const { workspaceId } = context;
        state.setConfig("API_FEATURE_ACCESS_GRANTS", {
          "invoice-links": [{ type: "organization", organizationId }],
        });
        const advanceId = createSafeId<"invoice">();
        const invoiceId = createSafeId<"invoice">();
        try {
          const sellerProfileId = await seedSellerProfile(db, organizationId, {
            legalName: "Kanzlei Rhein",
            country: "DE",
            defaultCurrency: "USD",
          });
          await db.insert(invoices).values([
            {
              id: advanceId,
              organizationId,
              workspaceId,
              documentType: "advance",
              invoiceNumber: "ADV-001",
              invoiceDate: "2026-10-01",
              currency: "USD",
              status: INVOICE_STATUS.FINALIZED,
              finalizedAt: new Date("2026-10-01T09:00:00Z"),
              sellerProfileId,
              ...TOTALS,
            },
            {
              id: invoiceId,
              organizationId,
              workspaceId,
              invoiceDate: "2026-10-03",
              currency: "USD",
              status: INVOICE_STATUS.DRAFT,
              sellerProfileId,
              ...TOTALS,
            },
          ]);
          (
            await context.safeDb(async (tx) => {
              await tx.insert(invoiceLines).values(
                [advanceId, invoiceId].map((id) => ({
                  ...LINE,
                  organizationId,
                  workspaceId,
                  invoiceId: id,
                  position: 0,
                })),
              );
              await tx.insert(invoicePayments).values({
                organizationId,
                invoiceId: advanceId,
                amount: cents(605),
                paidOn: "2026-10-02",
                method: "bank_transfer",
                origin: INVOICE_PAYMENT_ORIGIN.RECORDED,
                recordedBy: context.user.id,
              });
              await tx.insert(invoiceAdvanceDeductions).values({
                organizationId,
                invoiceId,
                advanceInvoiceId: advanceId,
                advanceNumber: "ADV-001",
                advanceIssueDate: "2026-10-01",
                vatRateBps: 2100,
                vatTreatment: "domestic_vat",
                netAmount: cents(500),
                vatAmount: cents(105),
                grossAmount: cents(605),
              });
            })
          ).unwrap();

          // The advance has paid exactly what is deducted from it.
          const beyondPaid = await context.safeDb(
            async (tx) =>
              await tx
                .update(invoiceAdvanceDeductions)
                .set({ netAmount: cents(501), grossAmount: cents(606) })
                .where(eq(invoiceAdvanceDeductions.invoiceId, invoiceId)),
          );
          expect(Bun.inspect(beyondPaid, { depth: 10 })).toContain(
            "Deductions of an advance cannot exceed its payments",
          );

          await db
            .update(invoices)
            .set({
              invoiceNumber: "INV-001",
              status: INVOICE_STATUS.FINALIZED,
              finalizedAt: new Date("2026-10-03T09:00:00Z"),
            })
            .where(eq(invoices.id, invoiceId));

          const links: string[] = [];
          const send = createSendInvoice({
            isDeliveryConfigured: () => true,
            deliver: async ({ link }) => {
              links.push(link);
            },
            admitEmail: async () =>
              Result.ok({ release: async () => {}, commit: async () => {} }),
          });
          expect(
            await send.handler(
              createTestHandlerContext<Parameters<typeof send.handler>[0]>({
                ...context,
                params: { workspaceId, invoiceId },
                body: { recipients: ["client@example.test"] },
                scopedDb: NO_DB,
                audit: context.audit,
              }),
            ),
          ).toMatchObject({ deliveryStatus: "delivered" });

          const tokenDb = {
            tenantless: driverScopedDb(createTenantlessDb(db)),
            scoped: ({ workspaceIds, ...scope }) =>
              driverScopedDb(
                createScopedDb(
                  db,
                  workspaceIds,
                  scope.organizationId,
                  scope.userId,
                ),
              ),
          } satisfies TokenScopedDatabase;
          const link =
            (await resolveInvoiceLink(
              tokenDb,
              links.at(0)?.split("#").at(1),
            )) ?? panic("The delivered link is live");
          const scopedDb = tokenDb.scoped({
            organizationId: link.organizationId,
            userId: null,
            workspaceIds: [],
          });
          const linked =
            (await scopedDb(
              async (tx) =>
                await loadLinkedInvoiceData(tx, { ...link, scopedDb }),
            )) ?? panic("The delivered link opens its invoice");
          const own =
            (
              await context.safeDb(
                async (tx) =>
                  await loadInvoiceDocument(tx, {
                    organizationId,
                    workspaceId,
                    invoiceId,
                  }),
              )
            ).unwrap() ?? panic("The firm reads its invoice");

          expect(linked.document.seller).toMatchObject({
            id: sellerProfileId,
            legalName: "Kanzlei Rhein",
          });
          expect(linked.document.invoice.advanceDeductions).toMatchObject([
            { advanceNumber: "ADV-001", grossAmount: cents(605) },
          ]);
          expect(
            layOutInvoiceDocument(linked.document, linked.ledger).unwrap(),
          ).toEqual(
            layOutInvoiceDocument(own, loadedInvoiceLedger(own)).unwrap(),
          );
        } finally {
          await cleanup();
        }
      });
    });
  },
);
