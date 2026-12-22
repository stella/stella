import { and, eq, inArray } from "drizzle-orm";

import { member, organization, user } from "@/api/db/auth-schema";
import {
  auditLogs,
  contacts,
  ORGANIZATION_ACCESS_STATE,
  organizationAccessStates,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import {
  createMembershipSafeDb,
  createScopedDb,
  markRlsDatabase,
} from "@/api/db/scoped";
import bulkDeleteContacts from "@/api/handlers/contacts/bulk/delete";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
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
import { insertOwnerContacts } from "@/api/tests/helpers/owner-contacts";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  bulkDeleteContacts,
  "bulk deletion keeps matter clients and other organizations' contacts and audits a repeated ID once",
  async (verify, databaseUrl) => {
    await withGatedTestClients(databaseUrl, async ({ openClient }) => {
      const { db } = openClient();
      const organizationId = mintAuthProviderId<"organization">();
      const otherOrganizationId = mintAuthProviderId<"organization">();
      const organizations = [organizationId, otherOrganizationId];
      const actors = {
        owner: mintAuthProviderId<"user">(),
        intern: mintAuthProviderId<"user">(),
      };
      const otherOwner = mintAuthProviderId<"user">();
      const users = [...Object.values(actors), otherOwner];
      const workspaceId = createSafeId<"workspace">();
      const clientId = createSafeId<"contact">();
      const freeId = createSafeId<"contact">();
      const foreignId = createSafeId<"contact">();
      const createdAt = new Date("2026-01-01T00:00:00Z");
      try {
        await db.insert(user).values(
          users.map((id) => ({
            id,
            name: "Reviewer",
            email: `${id}@address-book.test`,
          })),
        );
        await db.insert(organization).values(
          organizations.map((id) => ({
            id,
            slug: id,
            name: "Address book",
            createdAt,
          })),
        );
        await db.insert(organizationAccessStates).values(
          organizations.map((id) => ({
            organizationId: id,
            state: ORGANIZATION_ACCESS_STATE.selfManagedKeys,
          })),
        );
        await db.insert(member).values([
          ...Object.entries(actors).map(([role, userId]) => ({
            id: mintAuthProviderIdValue(),
            userId,
            organizationId,
            role,
            createdAt,
          })),
          {
            id: mintAuthProviderIdValue(),
            userId: otherOwner,
            organizationId: otherOrganizationId,
            role: "owner",
            createdAt,
          },
        ]);
        await insertOwnerContacts(db, [
          {
            id: clientId,
            organizationId,
            type: "person",
            displayName: "Matter client",
          },
          {
            id: freeId,
            organizationId,
            type: "person",
            displayName: "Contact",
          },
          {
            id: foreignId,
            organizationId: otherOrganizationId,
            type: "person",
            displayName: "Contact",
          },
        ]);
        await db.insert(workspaces).values({
          id: workspaceId,
          organizationId,
          name: "Review",
          reference: workspaceId,
          clientId,
        });
        await db
          .insert(workspaceMembers)
          .values({ workspaceId, userId: actors.owner });

        const database = markRlsDatabase(db);
        const local = createScopedDb(
          database,
          [workspaceId],
          organizationId,
          actors.owner,
        );
        const foreign = createScopedDb(
          database,
          [],
          otherOrganizationId,
          otherOwner,
        );
        const input = (role: keyof typeof actors) => {
          const userId = actors[role];
          const request = new Request("https://example.test/v1/contacts", {
            method: "DELETE",
          });
          return createTestHandlerContext<
            Parameters<typeof bulkDeleteContacts.handler>[0]
          >({
            request,
            route: "/v1/contacts",
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            memberRole: sessionMemberRole(role),
            scopedDb: NO_DB,
            safeDb: createMembershipSafeDb(database, {
              organizationId,
              userId,
              serverValidatedWorkspaceIds: [],
            }),
            audit: createAuditRecorder({
              organizationId,
              workspaceId: null,
              userId,
              request,
              server: null,
            }),
            body: { contactIds: [freeId, freeId, clientId, foreignId] },
          });
        };
        const retained = {
          matters: [{ id: workspaceId, clientId }],
          otherContacts: [{ id: foreignId }],
        };
        await verify({
          read: async () => ({
            ...(await local(async (tx) => ({
              contacts: new Set(
                await tx
                  .select({ id: contacts.id })
                  .from(contacts)
                  .where(eq(contacts.organizationId, organizationId)),
              ),
              matters: await tx
                .select({ id: workspaces.id, clientId: workspaces.clientId })
                .from(workspaces)
                .where(eq(workspaces.id, workspaceId)),
              events: await tx
                .select({
                  action: auditLogs.action,
                  resourceId: auditLogs.resourceId,
                  userId: auditLogs.userId,
                  workspaceId: auditLogs.workspaceId,
                })
                .from(auditLogs)
                .where(
                  and(
                    eq(auditLogs.organizationId, organizationId),
                    eq(auditLogs.resourceType, AUDIT_RESOURCE_TYPE.CONTACT),
                  ),
                ),
            }))),
            otherContacts: await foreign(
              async (tx) =>
                await tx
                  .select({ id: contacts.id })
                  .from(contacts)
                  .where(eq(contacts.organizationId, otherOrganizationId)),
            ),
          }),
          before: {
            ...retained,
            contacts: new Set([{ id: clientId }, { id: freeId }]),
            events: [],
          },
          refused: input("intern"),
          refusal: {
            code: 403,
            response: { code: "forbidden", message: "Forbidden" },
          },
          retry: input("owner"),
          success: {
            outcomes: [
              { contactId: freeId, status: "deleted" },
              { contactId: freeId, status: "deleted" },
              { contactId: clientId, status: "blocked" },
              { contactId: foreignId, status: "not_found" },
            ],
          },
          after: {
            ...retained,
            contacts: new Set([{ id: clientId }]),
            events: [
              {
                action: AUDIT_ACTION.DELETE,
                resourceId: freeId,
                userId: actors.owner,
                workspaceId: null,
              },
            ],
          },
        });
      } finally {
        await deleteOrganizationsForTest(db, organizations);
        await db.delete(user).where(inArray(user.id, users));
      }
    });
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
