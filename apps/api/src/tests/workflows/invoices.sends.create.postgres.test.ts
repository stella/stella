import { panic } from "better-result";
import { spyOn } from "bun:test";
import { eq, sql } from "drizzle-orm";
import { deepStrictEqual } from "node:assert";

import {
  auditLogs,
  INVOICE_STATUS,
  invoices,
  invoiceSends,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  markRlsDatabase,
  type TransactionOf,
} from "@/api/db/scoped";
import sendInvoice from "@/api/handlers/invoices/sends/create";
import { AUDIT_ACTION } from "@/api/lib/audit-log";
import { hashInvoiceLinkToken } from "@/api/lib/billing/invoice-links";
import { createSafeId } from "@/api/lib/branded-types";
import * as email from "@/api/lib/email/email";
import { cents } from "@/api/lib/money";
import { RedisRateLimitContext } from "@/api/lib/rate-limit/redis-context";
import type { GatedTestDb } from "@/api/tests/gated-test-database";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { invoiceLinksSnapshot } from "@/api/tests/helpers/invoice-links-feature-access";
import { withInvoiceSend } from "@/api/tests/helpers/invoice-send-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  sendInvoice,
  "only an authorized sender can issue a working link and mark the finalized invoice sent",
  async (verify, databaseUrl) => {
    await withInvoiceSend(
      databaseUrl,
      async ({ db, tx, organizationId, workspaceId, userId, context }) => {
        const invoiceId = createSafeId<"invoice">();
        const invoiceNumber = `SEND-${invoiceId}`;
        const to = "recipient@example.test";
        const replyTo = `${userId}@example.test`;
        const message = "January services";
        const [seed] = await tx
          .insert(invoices)
          .values({
            id: invoiceId,
            organizationId,
            workspaceId,
            invoiceNumber,
            invoiceDate: "2026-01-03",
            currency: "EUR",
            status: INVOICE_STATUS.FINALIZED,
            finalizedAt: new Date("2026-01-03T11:00:00Z"),
            totalAmount: cents(1000),
          })
          .returning({
            expiresAt: sql`now() + interval '60 days'`.mapWith(
              invoiceSends.expiresAt,
            ),
          });
        const expiresAt = seed?.expiresAt ?? panic("Missing invoice seed");
        const input = (role: "intern" | "owner") => {
          const base = context("POST", role, {
            invoiceId,
            child: { path: "/sends", route: "/sends" },
          });
          const featureAccessSnapshot = invoiceLinksSnapshot({
            organizationId,
            userId: base.user.id,
          });
          return createTestHandlerContext<
            Parameters<typeof sendInvoice.handler>[0]
          >({
            ...base,
            featureAccessSnapshot,
            user: { ...base.user, email: `${base.user.id}@example.test` },
            safeDb: createMembershipSafeDb(markRlsDatabase(tx), {
              organizationId,
              userId: base.user.id,
              serverValidatedWorkspaceIds: [workspaceId],
              featureAccessSnapshot,
            }),
            params: { workspaceId, invoiceId },
            body: { recipients: [to], message },
          });
        };
        const deliveries: {
          to: string;
          replyTo: string;
          invoiceNumber: string;
          tokenHash: string;
        }[] = [];
        const read = async (
          database: GatedTestDb | TransactionOf<GatedTestDb>,
        ) => {
          const documents = await database
            .select({
              id: invoices.id,
              status: invoices.status,
              stamped: sql<boolean>`${invoices.sentAt} is not null`,
            })
            .from(invoices)
            .where(eq(invoices.workspaceId, workspaceId));
          const sends = await database
            .select({
              id: invoiceSends.id,
              invoiceId: invoiceSends.invoiceId,
              sentByUserId: invoiceSends.sentByUserId,
              recipients: invoiceSends.recipients,
              replyTo: invoiceSends.replyTo,
              message: invoiceSends.message,
              deliveryStatus: invoiceSends.deliveryStatus,
              failedRecipients: invoiceSends.failedRecipients,
              expiresAt: invoiceSends.expiresAt,
              revokedAt: invoiceSends.revokedAt,
              tokenHash: invoiceSends.tokenHash,
            })
            .from(invoiceSends)
            .where(eq(invoiceSends.organizationId, organizationId));
          const events = await database
            .select({
              action: auditLogs.action,
              resourceId: auditLogs.resourceId,
              userId: auditLogs.userId,
            })
            .from(auditLogs)
            .where(eq(auditLogs.organizationId, organizationId));
          return {
            documents,
            sends: sends.map(({ tokenHash, ...send }) => ({
              ...send,
              linkMatches: tokenHash === deliveries.at(0)?.tokenHash,
            })),
            events,
            deliveries: deliveries.map((mail) => ({
              to: mail.to,
              replyTo: mail.replyTo,
              invoiceNumber: mail.invoiceNumber,
            })),
          };
        };
        const delivery = spyOn(
          email,
          "sendInvoiceLinkEmail",
        ).mockImplementation(async (mail) => {
          deliveries.push({
            to: mail.to,
            replyTo: mail.replyTo,
            invoiceNumber: mail.invoiceNumber,
            tokenHash: hashInvoiceLinkToken(new URL(mail.link).hash.slice(1)),
          });
        });
        const configured = spyOn(
          email,
          "isTransactionalEmailConfigured",
        ).mockReturnValue(true);
        const quota = spyOn(
          RedisRateLimitContext.prototype,
          "increment",
        ).mockResolvedValue({
          count: 1,
          start: 0,
          nextReset: expiresAt,
        });
        const complete = spyOn(
          RedisRateLimitContext.prototype,
          "complete",
        ).mockResolvedValue(undefined);
        const release = spyOn(
          RedisRateLimitContext.prototype,
          "decrement",
        ).mockResolvedValue(undefined);
        try {
          const event = {
            action: AUDIT_ACTION.UPDATE,
            resourceId: invoiceId,
            userId,
          };
          await verify({
            read: async () => await read(tx),
            before: {
              documents: [
                {
                  id: invoiceId,
                  status: INVOICE_STATUS.FINALIZED,
                  stamped: false,
                },
              ],
              sends: [],
              events: [],
              deliveries: [],
            },
            refused: input("intern"),
            refusal: {
              code: 403,
              response: { code: "forbidden", message: "Forbidden" },
            },
            retry: input("owner"),
            seededIds: [],
            createdResponse: {
              idKey: "id",
              expected: (id) => ({
                id,
                deliveryStatus: "delivered",
                failedRecipients: [],
                replyTo,
                expiresAt: expiresAt.toISOString(),
                invoiceStatus: INVOICE_STATUS.SENT,
              }),
            },
            created: (id) => ({
              documents: [
                { id: invoiceId, status: INVOICE_STATUS.SENT, stamped: true },
              ],
              sends: [
                {
                  id,
                  invoiceId,
                  sentByUserId: userId,
                  recipients: [to],
                  replyTo,
                  message,
                  deliveryStatus: "delivered",
                  failedRecipients: [],
                  expiresAt,
                  revokedAt: null,
                  linkMatches: true,
                },
              ],
              events: [event, event, event],
              deliveries: [{ to, replyTo, invoiceNumber }],
            }),
          });
          const saved = await read(tx);
          return async () => deepStrictEqual(await read(db), saved);
        } finally {
          release.mockRestore();
          complete.mockRestore();
          quota.mockRestore();
          configured.mockRestore();
          delivery.mockRestore();
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
