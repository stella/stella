import { eq, inArray } from "drizzle-orm";
import { deepStrictEqual, ok } from "node:assert";
import * as v from "valibot";

import { INVOICE_LINE_SOURCE } from "@stll/api-contract";
import { INVOICE_REPORT_SCHEMA } from "@stll/api-contract/invoice-report";
import { ZipArchive } from "@stll/docx-core/zip";
import { cents } from "@stll/money";

import { member, user } from "@/api/db/auth-schema";
import {
  featureEnrolments,
  INVOICE_PAYMENT_ORIGIN,
  INVOICE_STATUS,
  invoiceLines,
  invoicePayments,
  invoices,
} from "@/api/db/schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import exportMonthly from "@/api/handlers/invoice-reports/monthly/export";
import previewMonthly from "@/api/handlers/invoice-reports/monthly/get";
import { AUDIT_ACTION, type AuditEvent } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { startFakeS3 } from "@/api/tests/helpers/fake-s3";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  ISSUABLE_BUYER_PARTICULARS,
  removeIssuingSeller,
  seedIssuingSeller,
} from "@/api/tests/helpers/issuing-seller";
import { testWriteWorkflow } from "@/api/tests/helpers/write-workflow";
import {
  getRlsFixture,
  releaseRlsFixture,
} from "@/api/tests/security/rls-fixture";

testWriteWorkflow(
  exportMonthly,
  "a refreshed monthly preview delivers exactly its authorized documents and cash movements",
  async (verify) => {
    const { testDb, ids } = await getRlsFixture();
    const { orgA: organizationId, userA1: userId, wsA1: workspaceId } = ids;
    const store = startFakeS3();
    const target = createSafeId<"invoice">();
    const older = createSafeId<"invoice">();
    const hidden = createSafeId<"invoice">();
    const sellerProfileId = await seedIssuingSeller(testDb, organizationId);
    const invoiceIds = [target, older, hidden];
    try {
      await testDb
        .update(member)
        .set({ billingAccess: true })
        .where(eq(member.id, ids.memberA1org));
      await testDb
        .update(user)
        .set({ emailVerified: true })
        .where(eq(user.id, userId));
      await testDb
        .insert(featureEnrolments)
        .values({ organizationId, userId, featureId: "time-billing" })
        .onConflictDoNothing();
      const rows = invoiceIds.map((id, index) => ({
        id,
        organizationId,
        workspaceId: id === hidden ? ids.wsA2 : workspaceId,
        sellerProfileId,
        invoiceDate: id === older ? "2026-01-31" : "2026-02-01",
        taxableSupplyDate: id === target ? "2026-01-31" : null,
        invoiceNumber: `RE-2026-0${index + 1}`,
        status: INVOICE_STATUS.FINALIZED,
        finalizedAt: new Date("2026-02-01T10:00:00Z"),
        ...ISSUABLE_BUYER_PARTICULARS,
        currency: "USD",
        netAmount: cents(10_000),
        vatAmount: cents(0),
        totalAmount: cents(10_000),
      }));
      await testDb.insert(invoices).values(rows);
      await testDb.insert(invoiceLines).values(
        rows.map(({ id, workspaceId: matter }) => ({
          organizationId,
          workspaceId: matter,
          invoiceId: id,
          position: 0,
          description: "Vertragsprüfung",
          quantity: "1",
          unitPrice: cents(10_000),
          netAmount: cents(10_000),
          grossAmount: cents(10_000),
          vatAmount: cents(0),
          vatRateBps: 0,
          vatTreatment: "not_vat_payer" as const,
          source: INVOICE_LINE_SOURCE.MANUAL,
        })),
      );
      const events: AuditEvent[] = [];
      const context = {
        safeDb: createSafeDb(testDb, [workspaceId], organizationId, userId),
        scopedDb: createScopedDb(testDb, [workspaceId], organizationId, userId),
        memberRole: sessionMemberRole("member", true),
        session: { activeOrganizationId: organizationId },
        user: { id: userId },
        getActiveWorkspaceIds: async () => [workspaceId],
        audit: async (_tx: unknown, event: AuditEvent | AuditEvent[]) => {
          events.push(...(Array.isArray(event) ? event : [event]));
        },
      };
      const month = "2026-02";
      const preview = async (basis: "issue" | "supply") =>
        v.parse(
          INVOICE_REPORT_SCHEMA,
          await previewMonthly.handler(
            createTestHandlerContext<
              Parameters<typeof previewMonthly.handler>[0]
            >({
              ...context,
              query: { month, basis },
              route: "/v1/invoice-reports/monthly",
              request: new Request(
                "https://example.test/v1/invoice-reports/monthly",
              ),
            }),
          ),
        );
      const initial = await preview("issue");
      deepStrictEqual(
        initial.groups.map((group) => group.received),
        [0],
      );
      await testDb.insert(invoicePayments).values({
        id: createSafeId<"invoicePayment">(),
        organizationId,
        invoiceId: older,
        paidOn: "2026-02-28",
        method: "bank_transfer",
        origin: INVOICE_PAYMENT_ORIGIN.RECORDED,
        amount: cents(2500),
        recordedBy: userId,
      });
      const refreshed = await preview("issue");
      deepStrictEqual(
        refreshed.groups.map(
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
            outstanding: 10_000,
            received: 2500,
            documents: [{ id: target }],
            payments: [{ invoiceId: older, amount: 2500 }],
          },
        ],
      );
      deepStrictEqual(
        (await preview("supply")).groups.map(({ documents, received }) => ({
          documents,
          received,
        })),
        [{ documents: [], received: 2500 }],
      );
      const request = (revision: string) =>
        createTestHandlerContext<Parameters<typeof exportMonthly.handler>[0]>({
          ...context,
          route: "/v1/invoice-reports/monthly/export",
          request: new Request(
            "https://example.test/v1/invoice-reports/monthly/export",
            { method: "POST" },
          ),
          body: { month, basis: "issue", format: "none", revision },
        });
      await verify({
        read: async () => ({
          actions: events.map((event) => event.action),
          files: store.objects.size,
        }),
        before: { actions: [], files: 0 },
        refused: request(initial.revision),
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
            return {
              amounts: row?.slice(5),
              pdf: pdf?.slice(0, 5),
            };
          },
          expectedContents: {
            amounts: [
              "100.00",
              "0.00",
              "0.00",
              "0.00",
              "25.00",
              "0.00",
              "100.00",
            ],
            pdf: "%PDF-",
          },
        },
        after: { files: 1, actions: [AUDIT_ACTION.DOWNLOAD] },
      });
      // The request still has its original role, but the live membership changed.
      await testDb
        .update(member)
        .set({ billingAccess: false })
        .where(eq(member.id, ids.memberA1org));
      const denied = await exportMonthly.handler(request(refreshed.revision));
      ok("code" in denied && denied.code === 404);
      deepStrictEqual(
        events.map((event) => event.action),
        [AUDIT_ACTION.DOWNLOAD],
      );
    } finally {
      store.stop();
      await testDb
        .update(member)
        .set({ billingAccess: false })
        .where(eq(member.id, ids.memberA1org));
      await testDb
        .delete(invoicePayments)
        .where(inArray(invoicePayments.invoiceId, invoiceIds));
      await testDb
        .delete(invoiceLines)
        .where(inArray(invoiceLines.invoiceId, invoiceIds));
      await testDb.delete(invoices).where(inArray(invoices.id, invoiceIds));
      await removeIssuingSeller(testDb, sellerProfileId);
      await releaseRlsFixture();
    }
  },
);
