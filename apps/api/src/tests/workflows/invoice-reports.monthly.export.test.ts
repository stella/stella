import { eq } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";
import * as v from "valibot";

import {
  INVOICE_REPORT_FORMATS,
  INVOICE_REPORT_SCHEMA,
  INVOICE_XML_REVIEW_ACCEPT,
  type InvoiceReportFormat,
} from "@stll/api-contract/invoice-report";
import { ZipArchive } from "@stll/docx-core/zip";
import { cents } from "@stll/money";

import { member } from "@/api/db/auth-schema";
import {
  INVOICE_PAYMENT_ORIGIN,
  INVOICE_STATUS,
  invoicePayments,
  invoices,
  sellerProfiles,
} from "@/api/db/schema";
import exportMonthly from "@/api/handlers/invoice-reports/monthly/export";
import previewMonthly from "@/api/handlers/invoice-reports/monthly/get";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  expectUndeliveredExports,
  invoiceExportFixture,
} from "@/api/tests/helpers/invoice-export-fixture";
import { ISSUABLE_BUYER_PARTICULARS } from "@/api/tests/helpers/issuing-seller";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testWriteWorkflow(
  exportMonthly,
  "a refreshed monthly preview delivers exactly its authorized documents and cash movements",
  async (verify) => {
    const {
      seed,
      cleanup,
      store,
      organizationId,
      workspaceId,
      userId,
      target,
      older,
      sellerProfileId,
      testDb,
      ids,
    } = await invoiceExportFixture();
    const creditId = createSafeId<"invoice">();
    try {
      const { context, events } = await seed();
      const month = "2026-02";
      const preview = async (basis: "issue" | "supply", period = month) =>
        v.parse(
          INVOICE_REPORT_SCHEMA,
          await previewMonthly.handler(
            createTestHandlerContext<
              Parameters<typeof previewMonthly.handler>[0]
            >({
              ...context,
              query: { month: period, basis },
              route: "/v1/invoice-reports/monthly",
              request: new Request(
                "https://example.test/v1/invoice-reports/monthly",
              ),
            }),
          ),
        );
      const beforeBank = await preview("issue");
      const iban = "DE89370400440532013000";
      await context.scopedDb(async (tx) => {
        await tx
          .update(sellerProfiles)
          .set({ iban })
          .where(eq(sellerProfiles.id, sellerProfileId));
      });
      const initial = await preview("issue");
      deepStrictEqual(initial.groups, beforeBank.groups);
      ok(initial.revision !== beforeBank.revision);
      ok(!JSON.stringify(initial).includes(iban));
      deepStrictEqual(
        initial.groups.map(({ received, outstanding }) => ({
          received,
          outstanding,
        })),
        [{ received: 0, outstanding: 10_000 }],
      );
      await testDb
        .update(invoices)
        .set({
          status: INVOICE_STATUS.PAID,
          paidAt: new Date("2026-02-28T10:00:00Z"),
        })
        .where(eq(invoices.id, target));
      const markerId = createSafeId<"invoicePayment">();
      await testDb.insert(invoicePayments).values({
        id: markerId,
        organizationId,
        invoiceId: target,
        paidOn: "2026-02-28",
        method: "other",
        origin: INVOICE_PAYMENT_ORIGIN.LEGACY,
        amount: cents(10_000),
        recordedBy: null,
      });
      await testDb.insert(invoicePayments).values({
        id: createSafeId<"invoicePayment">(),
        organizationId,
        invoiceId: older,
        paidOn: "2026-02-26",
        method: "other",
        origin: INVOICE_PAYMENT_ORIGIN.LEGACY,
        amount: cents(10_000),
        recordedBy: null,
        voidedBy: userId,
        voidedAt: new Date("2026-02-27T10:00:00Z"),
      });
      // Both supply dates are in January. Only the active legacy marker
      // identifies the seller and currency in the February supply report.
      const legacy = await preview("supply");
      const marker = {
        id: markerId,
        invoiceId: target,
        number: "RE-2026-01",
        recordDate: "2026-02-28",
        amount: 10_000,
      };
      const legacyGroup = legacy.groups.at(0);
      ok(legacyGroup && legacy.groups.length === 1);
      deepStrictEqual(legacyGroup.currency, "USD");
      deepStrictEqual(legacyGroup.received, 0);
      deepStrictEqual(legacyGroup.refunded, 0);
      deepStrictEqual(legacyGroup.documents, []);
      deepStrictEqual(legacyGroup.payments, []);
      deepStrictEqual(legacyGroup.legacySettlements, [marker]);
      await testDb.insert(invoicePayments).values({
        id: createSafeId<"invoicePayment">(),
        organizationId,
        invoiceId: older,
        paidOn: "2026-02-28",
        method: "other",
        origin: INVOICE_PAYMENT_ORIGIN.RECORDED,
        amount: cents(2500),
        recordedBy: userId,
      });
      const beforeRegistration = await preview("issue");
      deepStrictEqual(
        beforeRegistration.groups.map((group) => group.legacySettlements),
        [[marker]],
      );
      deepStrictEqual(
        beforeRegistration.groups.map(
          ({ issued, outstanding, received, documents, payments }) => ({
            issued,
            outstanding,
            received,
            documents: documents.map(({ id }) => ({ id })),
            payments: payments.map(({ invoiceId, amount }) => ({
              invoiceId,
              amount,
            })),
          }),
        ),
        [
          {
            issued: 10_000,
            outstanding: 0,
            received: 2500,
            documents: [{ id: target }],
            payments: [{ invoiceId: older, amount: 2500 }],
          },
        ],
      );
      const cashOnly = await preview("supply");
      deepStrictEqual(
        cashOnly.groups.map(({ documents, received }) => ({
          documents,
          received,
        })),
        [{ documents: [], received: 2500 }],
      );
      const request = (
        revision: string,
        format: InvoiceReportFormat = "none",
        period = month,
      ) =>
        createTestHandlerContext<Parameters<typeof exportMonthly.handler>[0]>({
          ...context,
          route: "/v1/invoice-reports/monthly/export",
          request: new Request(
            "https://example.test/v1/invoice-reports/monthly/export",
            { method: "POST", headers: { Accept: INVOICE_XML_REVIEW_ACCEPT } },
          ),
          body: { month: period, basis: "issue", format, revision },
        });
      const stale = await exportMonthly.handler(request(initial.revision));
      ok("code" in stale && stale.code === 409);
      await context.scopedDb(async (tx) => {
        await tx
          .update(sellerProfiles)
          .set({ registrationId: "87654321" })
          .where(eq(sellerProfiles.id, sellerProfileId));
      });
      deepStrictEqual(await preview("supply"), cashOnly);
      const registered = await preview("issue");
      deepStrictEqual(registered.groups, beforeRegistration.groups);
      // A later credit and refund change the current position of February's
      // invoice without adding a movement to February or reopening its debt.
      await testDb.insert(invoices).values({
        id: creditId,
        organizationId,
        workspaceId,
        sellerProfileId,
        documentType: "credit_note",
        originalInvoiceId: target,
        invoiceDate: "2026-03-02",
        invoiceNumber: "CN-03",
        status: INVOICE_STATUS.FINALIZED,
        finalizedAt: new Date("2026-03-02T10:00:00Z"),
        ...ISSUABLE_BUYER_PARTICULARS,
        currency: "USD",
        netAmount: cents(-2500),
        vatAmount: cents(0),
        totalAmount: cents(-2500),
      });
      const credited = await preview("issue");
      ok(credited.revision !== registered.revision);
      deepStrictEqual(
        credited.groups.map((group) => group.currentExcess),
        [2500],
      );
      await testDb.insert(invoicePayments).values({
        id: createSafeId<"invoicePayment">(),
        organizationId,
        invoiceId: creditId,
        paidOn: "2026-03-05",
        method: "bank_transfer",
        origin: INVOICE_PAYMENT_ORIGIN.RECORDED,
        amount: cents(1000),
        recordedBy: userId,
      });
      const refreshed = await preview("issue");
      ok(refreshed.revision !== credited.revision);
      deepStrictEqual(
        refreshed.groups,
        registered.groups.map((group) => ({
          ...group,
          currentExcess: 1500,
          documents: group.documents.map((doc) => ({
            ...doc,
            currentExcess: 1500,
          })),
        })),
      );
      deepStrictEqual(await preview("supply"), cashOnly);
      const downloadState = () => ({
        actions: events.map((event) => event.action),
        files: store.objects.size,
      });
      const oneDownload = { files: 1, actions: [AUDIT_ACTION.DOWNLOAD] };
      await verify({
        read: async () => downloadState(),
        before: { actions: [], files: 0 },
        refused: request(credited.revision),
        refusal: {
          code: 409,
          response: {
            code: "invoice_total_changed",
            message: "The monthly report has changed.",
            hint: "Refresh the monthly preview and use its new revision.",
          },
        },
        retry: request(refreshed.revision),
        delivery: {
          metadata: {
            userId,
            organizationId,
            fileName: "invoices-2026-02-issue.zip",
            contentType: "application/zip",
            source: {
              type: "stored",
              workspaceId: null,
              requiredWorkspaceIds: [workspaceId],
              keyspace: "exports",
              keyPrefix: `exports/${organizationId}/invoice-reports/`,
            },
          },
          readContents: async (bytes) => {
            const zip = await ZipArchive.read(bytes);
            const summary = await zip.entry("summary.csv")?.text();
            const row = summary?.trim().split("\n").at(1)?.split(",");
            const folder = row?.at(2);
            ok(folder);
            const pdf = await zip.entry(`${folder}/1-RE-2026-01.pdf`)?.text();
            const receipts = await zip.entry(`${folder}/payments.csv`)?.text();
            const settlements = await zip
              .entry(`${folder}/legacy-settlements.csv`)
              ?.text();
            return {
              excess: await zip.entry(`${folder}/current-excess.csv`)?.text(),
              receipts: receipts
                ?.trim()
                .split("\n")
                .slice(1)
                .map((line) => line.split(",").slice(1)),
              settlements: settlements?.trim().split("\n").slice(1),
              amounts: row?.slice(5),
              pdf: pdf?.slice(0, 5),
            };
          },
          expectedContents: {
            excess:
              "file,number,currency,excess_current\r\n1-RE-2026-01.pdf,RE-2026-01,USD,15.00\r\n",
            receipts: [
              ["RE-2026-02", "2026-02-28", "USD", "25.00", "other", ""],
            ],
            settlements: [`${markerId},RE-2026-01,2026-02-28,USD,100.00`],
            amounts: [
              "100.00",
              "0.00",
              "0.00",
              "0.00",
              "25.00",
              "0.00",
              "0.00",
            ],
            pdf: "%PDF-",
          },
        },
        after: oneDownload,
      });
      // A regular invoice and a card request share a seller and the first
      // 32 code points. Only the longer document would lose its identity.
      const prefix = `${"7".repeat(31)}𐐀`;
      const longer = `${prefix}1`;
      await testDb
        .update(invoices)
        .set({
          invoiceNumber: prefix,
          paymentInstruction: "card",
        })
        .where(eq(invoices.id, target));
      await testDb
        .update(invoices)
        .set({
          invoiceNumber: longer,
          invoiceDate: "2026-02-02",
        })
        .where(eq(invoices.id, older));
      const mixed = await preview("issue");
      deepStrictEqual(
        mixed.groups.map((group) => group.documents.length),
        [2],
      );
      const refused = await exportMonthly.handler(
        request(mixed.revision, "pohoda"),
      );
      ok("code" in refused && refused.code === 409);
      deepStrictEqual(refused.response.blockedInvoiceNumbers, [longer]);
      deepStrictEqual(refused.response.blockedInvoiceDocuments, [
        {
          invoiceId: older,
          workspaceId,
          reason: "number",
          documentType: "invoice",
          number: longer,
          sellerName: mixed.groups.at(0)?.sellerName,
        },
      ]);
      // The original is outside the credit note's month. Review the selected
      // credit note without disclosing the other document's number.
      const original = "7".repeat(51);
      await testDb
        .update(invoices)
        .set({
          invoiceNumber: original,
          paymentInstruction: null,
        })
        .where(eq(invoices.id, target));
      const march = "2026-03";
      const creditMonth = await preview("issue", march);
      for (const format of ["pohoda", "money_s3"] as const) {
        const response = await exportMonthly.handler(
          request(creditMonth.revision, format, march),
        );
        ok("code" in response && response.code === 409);
        deepStrictEqual(response.response.blockedInvoiceNumbers, ["CN-03"]);
        deepStrictEqual(response.response.blockedInvoiceDocuments, [
          {
            invoiceId: creditId,
            workspaceId,
            reason: "number",
            documentType: "credit_note",
            number: "CN-03",
            sellerName: creditMonth.groups.at(0)?.sellerName,
          },
        ]);
        ok(!JSON.stringify(response).includes(original));
      }
      deepStrictEqual(downloadState(), oneDownload);
      // Movement-only invoices from another period are not XML documents in this batch.
      await testDb
        .update(invoices)
        .set({
          invoiceNumber: "RE-2026-02",
          invoiceDate: "2026-01-31",
          paymentInstruction: "card",
        })
        .where(eq(invoices.id, older));
      await testDb
        .update(invoices)
        .set({
          invoiceNumber: "RE-2026-01",
          paymentInstruction: "cash",
          reference: "ORDER-23",
        })
        .where(eq(invoices.id, target));
      const instructed = await preview("issue");
      const previous = request(instructed.revision, "pohoda");
      previous.request.headers.set("Accept", "application/json");
      const numbers = await exportMonthly.handler(previous);
      ok("code" in numbers && numbers.code === 409);
      deepStrictEqual(numbers.response.blockedInvoiceNumbers, ["RE-2026-01"]);
      ok(!("blockedInvoiceDocuments" in numbers.response));
      const xmlFormats = INVOICE_REPORT_FORMATS.filter(
        (format) => format !== "none",
      );
      for (const format of xmlFormats) {
        const blocked = await exportMonthly.handler(
          request(instructed.revision, format),
        );
        ok("code" in blocked && blocked.code === 409);
        ok(blocked.response.code === "invoice_report_import_unsupported");
        deepStrictEqual(blocked.response.blockedInvoiceNumbers, ["RE-2026-01"]);
        deepStrictEqual(blocked.response.blockedInvoiceDocuments, [
          {
            invoiceId: target,
            workspaceId,
            reason: format === "flexibee" ? "company_method" : "reference",
            documentType: "invoice",
            number: "RE-2026-01",
            sellerName: instructed.groups.at(0)?.sellerName,
          },
        ]);
      }
      // The request still has its original role, but the live membership changed.
      await testDb
        .update(member)
        .set({ billingAccess: false })
        .where(eq(member.id, ids.memberA1org));
      for (const format of xmlFormats) {
        const deniedXml = await exportMonthly.handler(
          request(instructed.revision, format),
        );
        ok("code" in deniedXml && deniedXml.code === 404);
        ok(!JSON.stringify(deniedXml).includes("blockedInvoiceDocuments"));
        ok(!JSON.stringify(deniedXml).includes("RE-2026-01"));
      }
      deepStrictEqual(downloadState(), oneDownload);
      const denied = await expectUndeliveredExports(
        0,
        async () => await exportMonthly.handler(request(instructed.revision)),
      );
      ok("code" in denied && denied.code === 404);
      ok(!("downloadUrl" in denied));
      deepStrictEqual(downloadState(), oneDownload);

      await testDb
        .update(member)
        .set({ billingAccess: true })
        .where(eq(member.id, ids.memberA1org));
      const hold = store.holdNext({
        method: "PUT",
        keyIncludes: "/invoice-reports/",
      });
      const revoked = await expectUndeliveredExports(1, async () => {
        const pending = exportMonthly.handler(request(instructed.revision));
        try {
          await Promise.race([hold.reached, pending]);
          ok(hold.isReached);
          await testDb
            .update(member)
            .set({ billingAccess: false })
            .where(eq(member.id, ids.memberA1org));
        } finally {
          hold.release();
        }
        return await pending;
      });
      ok("code" in revoked && revoked.code === 404);
      ok(!("downloadUrl" in revoked));
      deepStrictEqual(downloadState(), {
        files: 2,
        actions: oneDownload.actions,
      });
    } finally {
      await testDb
        .delete(invoicePayments)
        .where(eq(invoicePayments.invoiceId, creditId));
      await testDb.delete(invoices).where(eq(invoices.id, creditId));
      await cleanup();
    }
  },
);
