import { panic } from "better-result";
import { expect } from "bun:test";
import { and, eq, sql } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import { auditLogs, contacts } from "@/api/db/schema";
import { createSafeDb, markRlsDatabase } from "@/api/db/scoped";
import updateContact from "@/api/handlers/contacts/update";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { cents } from "@/api/lib/money";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withGatedTestClients } from "@/api/tests/gated-test-database";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { deleteOrganizationsForTest } from "@/api/tests/helpers/organization-deletion";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateContact,
  "contact currency restatement rounds exactly and refuses unsafe values",
  async (verify, databaseUrl) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const organizationId = mintAuthProviderId<"organization">();
      const userId = mintAuthProviderId<"user">();
      const contactId = createSafeId<"contact">();
      let userInserted = false;
      let organizationInserted = false;
      try {
        await db.insert(user).values({
          id: userId,
          name: "Billing",
          email: `${userId}@billing.test`,
        });
        userInserted = true;
        await db.insert(organization).values({
          id: organizationId,
          name: "Billing",
          slug: organizationId,
          createdAt: new Date("2026-01-01T00:00:00Z"),
        });
        organizationInserted = true;
        await db.insert(member).values({
          id: mintAuthProviderIdValue(),
          organizationId,
          userId,
          role: "owner",
          createdAt: new Date("2026-01-01T00:00:00Z"),
        });
        await db.transaction(async (tx) => {
          await tx.execute(
            sql`SELECT set_config('app.organization_id', ${organizationId}, true)`,
          );
          await tx.insert(contacts).values({
            id: contactId,
            organizationId,
            type: "person",
            displayName: "Billing",
            currency: "USD",
            defaultHourlyRate: cents(15_050),
          });
        });
        const storedVersion = async () =>
          await db.transaction(async (tx) => {
            await tx.execute(
              sql`SELECT set_config('app.organization_id', ${organizationId}, true)`,
            );
            const [row] = await tx
              .select({ updatedAt: contacts.updatedAt })
              .from(contacts)
              .where(eq(contacts.id, contactId));
            return row
              ? row.updatedAt.toISOString()
              : panic("The contact fixture is missing");
          });
        const input = (currency: string, expectedUpdatedAt: string) =>
          createTestHandlerContext<Parameters<typeof updateContact.handler>[0]>(
            {
              scopedDb: NO_DB,
              audit: createAuditRecorder({
                organizationId,
                workspaceId: null,
                userId,
                request: new Request("https://example.test/contact", {
                  method: "PATCH",
                }),
                server: null,
              }),
              memberRole: sessionMemberRole("owner"),
              session: { activeOrganizationId: organizationId },
              user: { id: userId },
              params: { contactId },
              safeDb: createSafeDb(
                markRlsDatabase(db),
                [],
                organizationId,
                userId,
              ),
              body: { currency, expectedUpdatedAt },
            },
          );
        const update = async (currency: string) =>
          await updateContact.handler(input(currency, await storedVersion()));
        const read = async () =>
          await db.transaction(async (tx) => {
            await tx.execute(
              sql`SELECT set_config('app.organization_id', ${organizationId}, true)`,
            );
            return (
              await tx
                .select({
                  currency: contacts.currency,
                  rate: contacts.defaultHourlyRate,
                })
                .from(contacts)
                .where(eq(contacts.id, contactId))
            ).at(0);
          });
        expect(await update("JPY")).toMatchObject({ id: contactId });
        expect(await read()).toEqual({ currency: "JPY", rate: cents(151) });
        expect(await update("KWD")).toMatchObject({ id: contactId });
        expect(await read()).toEqual({ currency: "KWD", rate: cents(151_000) });
        await db.transaction(async (tx) => {
          await tx.execute(
            sql`SELECT set_config('app.organization_id', ${organizationId}, true)`,
          );
          await tx
            .update(contacts)
            .set({
              currency: "JPY",
              defaultHourlyRate: cents(9_007_199_254_740),
            })
            .where(eq(contacts.id, contactId));
        });
        expect(await update("KWD")).toMatchObject({ id: contactId });
        expect(await read()).toEqual({
          currency: "KWD",
          rate: cents(9_007_199_254_740_000),
        });
        await db.transaction(async (tx) => {
          await tx.execute(
            sql`SELECT set_config('app.organization_id', ${organizationId}, true)`,
          );
          await tx
            .update(contacts)
            .set({
              currency: "JPY",
              defaultHourlyRate: cents(9_007_199_254_741),
            })
            .where(eq(contacts.id, contactId));
        });
        const updateEvent = {
          actor: userId,
          action: AUDIT_ACTION.UPDATE,
          target: contactId,
        };
        const setupEvents = Array.from({ length: 3 }, () => updateEvent);
        const version = await storedVersion();
        await verify({
          before: {
            contact: { currency: "JPY", rate: cents(9_007_199_254_741) },
            events: setupEvents,
          },
          read: async () => ({
            contact: await read(),
            events: await db.transaction(async (tx) => {
              await tx.execute(
                sql`SELECT set_config('app.organization_id', ${organizationId}, true)`,
              );
              return await tx
                .select({
                  actor: auditLogs.userId,
                  action: auditLogs.action,
                  target: auditLogs.resourceId,
                })
                .from(auditLogs)
                .where(
                  and(
                    eq(auditLogs.organizationId, organizationId),
                    eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.CONTACT),
                  ),
                );
            }),
          }),
          refused: input("KWD", version),
          refusal: {
            code: 400,
            response: {
              message:
                "Currency change would put the contact rate out of range",
            },
          },
          retry: input("USD", version),
          storedSuccess: async () => ({
            id: contactId,
            updatedAt: await storedVersion(),
          }),
          after: {
            contact: { currency: "USD", rate: cents(900_719_925_474_100) },
            events: [...setupEvents, updateEvent],
          },
        });
      } finally {
        if (organizationInserted) {
          await deleteOrganizationsForTest(db, [organizationId]);
        }
        if (userInserted) {
          await db.delete(user).where(eq(user.id, userId));
        }
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
