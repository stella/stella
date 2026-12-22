import { count, eq } from "drizzle-orm";
import * as v from "valibot";

import {
  auditLogs,
  BILLING_STATUS,
  INVOICE_STATUS,
  invoiceLines,
  invoices,
  timeEntries,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
  markRlsDatabase,
} from "@/api/db/scoped";
import createClientInvoice from "@/api/handlers/client-invoices/create";
import { AUDIT_ACTION, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withClientBilling } from "@/api/tests/helpers/billing-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { insertOwnerContacts } from "@/api/tests/helpers/owner-contacts";
import { enrolledTimeBillingSnapshot } from "@/api/tests/helpers/time-billing-enrolment";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  createClientInvoice,
  "a changed total releases both matters before a corrected client draft bills each entry once",
  async (verify, databaseUrl) => {
    await withClientBilling(
      databaseUrl,
      async ({ db, organizationId, userId, workspaceId }) => {
        const clientId = createSafeId<"contact">();
        const secondId = createSafeId<"workspace">();
        await insertOwnerContacts(db, [
          {
            id: clientId,
            organizationId,
            type: "organization",
            displayName: "Client services",
          },
        ]);
        await db
          .update(workspaces)
          .set({ clientId })
          .where(eq(workspaces.id, workspaceId));
        await db.insert(workspaces).values({
          id: secondId,
          organizationId,
          clientId,
          name: "Lease renewal",
          reference: secondId,
        });
        await db
          .insert(workspaceMembers)
          .values({ workspaceId: secondId, userId });
        const sources = [
          {
            id: createSafeId<"timeEntry">(),
            workspaceId,
            dateWorked: "2026-01-03",
            rateAtEntry: cents(12_000),
          },
          {
            id: createSafeId<"timeEntry">(),
            workspaceId: secondId,
            dateWorked: "2026-01-05",
            rateAtEntry: cents(8000),
          },
        ];
        const currency = "USD";
        await db.insert(timeEntries).values(
          sources.map((source) => ({
            ...source,
            organizationId,
            userId,
            timezoneId: "UTC",
            durationMinutes: 60,
            billedMinutes: 60,
            currency,
            status: BILLING_STATUS.APPROVED,
            narrative: "Review lease",
          })),
        );
        const database = markRlsDatabase(db);
        const scope = {
          organizationId,
          userId,
          serverValidatedWorkspaceIds: [],
        };
        const scopedDb = createMembershipScopedDb(database, scope);
        const input = (expectedTotalAmount: number) => {
          const request = new Request(
            `https://example.test/v1/client-invoices/${clientId}`,
            {
              method: "PUT",
            },
          );
          return createTestHandlerContext<
            Parameters<typeof createClientInvoice.handler>[0]
          >({
            request,
            route: "/v1/client-invoices/:clientId",
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            memberRole: sessionMemberRole("owner"),
            featureAccessSnapshot: enrolledTimeBillingSnapshot({
              organizationId,
              userId,
            }),
            scopedDb,
            safeDb: createMembershipSafeDb(database, scope),
            audit: createAuditRecorder({
              organizationId,
              userId,
              workspaceId: null,
              request,
              server: null,
            }),
            query: {},
            params: v.parse(createClientInvoice.config.params, { clientId }),
            body: v.parse(createClientInvoice.config.body, {
              invoiceDate: "2026-01-06",
              currency,
              expectedTotalAmount,
              matters: sources.map(({ workspaceId: matter, id }) => ({
                workspaceId: matter,
                timeEntryIds: [id],
                expenseIds: [],
              })),
            }),
          });
        };
        const totalAmount = cents(20_000);
        const entries = sources.map(({ id, workspaceId: matter }) => ({
          id,
          workspaceId: matter,
        }));
        await verify({
          read: async () =>
            await scopedDb(async (tx) => ({
              drafts: await tx
                .select({
                  id: invoices.id,
                  workspaceId: invoices.workspaceId,
                  clientId: invoices.clientId,
                  status: invoices.status,
                  currency: invoices.currency,
                  totalAmount: invoices.totalAmount,
                  taxableSupplyDate: invoices.taxableSupplyDate,
                })
                .from(invoices)
                .where(eq(invoices.organizationId, organizationId)),
              entries: new Set(
                await tx
                  .select({
                    id: timeEntries.id,
                    workspaceId: timeEntries.workspaceId,
                    invoiceId: timeEntries.invoiceId,
                    status: timeEntries.status,
                  })
                  .from(timeEntries)
                  .where(eq(timeEntries.organizationId, organizationId)),
              ),
              lines: new Set(
                await tx
                  .select({
                    invoiceId: invoiceLines.invoiceId,
                    workspaceId: invoiceLines.workspaceId,
                    timeEntryId: invoiceLines.timeEntryId,
                    grossAmount: invoiceLines.grossAmount,
                  })
                  .from(invoiceLines)
                  .where(eq(invoiceLines.organizationId, organizationId)),
              ),
              events: new Set(
                await tx
                  .select({
                    userId: auditLogs.userId,
                    action: auditLogs.action,
                    resourceId: auditLogs.resourceId,
                    count: count(),
                  })
                  .from(auditLogs)
                  .where(eq(auditLogs.organizationId, organizationId))
                  .groupBy(
                    auditLogs.userId,
                    auditLogs.action,
                    auditLogs.resourceId,
                  ),
              ),
            })),
          before: {
            drafts: [],
            entries: new Set(
              entries.map((entry) => ({
                ...entry,
                status: BILLING_STATUS.APPROVED,
                invoiceId: null,
              })),
            ),
            lines: new Set(),
            events: new Set(),
          },
          refused: input(totalAmount - 1),
          refusal: {
            code: 409,
            response: {
              message: "Invoice total changed; review the selected work again",
            },
          },
          retry: () => input(totalAmount),
          replay: "stored-response",
          seededIds: [],
          createdResponse: {
            idKey: "id",
            expected: (id) => ({
              id,
              invoiceNumber: null,
              totalAmount,
              entryCount: 2,
              expenseCount: 0,
              workspaceId,
            }),
          },
          created: (id) => ({
            drafts: [
              {
                id,
                workspaceId: null,
                clientId,
                status: INVOICE_STATUS.DRAFT,
                currency,
                totalAmount,
                taxableSupplyDate: "2026-01-05",
              },
            ],
            entries: new Set(
              entries.map((entry) => ({
                ...entry,
                status: BILLING_STATUS.BILLED,
                invoiceId: id,
              })),
            ),
            lines: new Set(
              sources.map((source) => ({
                invoiceId: id,
                workspaceId: source.workspaceId,
                timeEntryId: source.id,
                grossAmount: source.rateAtEntry,
              })),
            ),
            events: new Set([
              { userId, action: AUDIT_ACTION.CREATE, resourceId: id, count: 1 },
              { userId, action: AUDIT_ACTION.UPDATE, resourceId: id, count: 6 },
              ...entries.map((entry) => ({
                userId,
                action: AUDIT_ACTION.UPDATE,
                resourceId: entry.id,
                count: 1,
              })),
            ]),
          }),
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
