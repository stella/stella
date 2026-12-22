import { eq } from "drizzle-orm";
import * as v from "valibot";

import { member, user } from "@/api/db/auth-schema";
import {
  auditLogs,
  workspaceContacts,
  workspaceMembers,
  workspaces,
} from "@/api/db/schema";
import { createSafeDb } from "@/api/db/scoped";
import duplicate from "@/api/handlers/workspaces/duplicate";
import { AUDIT_ACTION, createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  mintAuthProviderId,
  mintAuthProviderIdValue,
} from "@/api/tests/helpers/auth-provider-id";
import { withContactParties } from "@/api/tests/helpers/contact-parties";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  duplicate,
  "duplicating an available matter keeps its client, members and witness notes separate from the neighboring matter",
  async (verify, databaseUrl) => {
    await withContactParties(
      databaseUrl,
      async ({
        database,
        scope,
        scopedDb,
        organizationId,
        userId,
        matter,
        sibling,
        target,
        retained,
        related,
      }) => {
        const input = (workspaceId: typeof matter.id) => {
          const request = new Request(
            `https://example.test/v1/workspaces/${workspaceId}/duplicate`,
            { method: "POST" },
          );
          return createTestHandlerContext<
            Parameters<typeof duplicate.handler>[0]
          >({
            workspaceId,
            request,
            route: "/v1/workspaces/:workspaceId/duplicate",
            params: { workspaceId },
            body: v.parse(duplicate.config.body, { includeContent: false }),
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            memberRole: sessionMemberRole("owner"),
            safeDb: createSafeDb(database, scope, organizationId, userId),
            scopedDb,
            audit: createAuditRecorder({
              organizationId,
              workspaceId,
              userId,
              request,
              server: null,
            }),
          });
        };
        // Read through the fixture owner so a missing membership cannot hide a copy.
        const read = async () => ({
          matters: new Set(
            await database
              .select({
                id: workspaces.id,
                name: workspaces.name,
                clientId: workspaces.clientId,
              })
              .from(workspaces)
              .where(eq(workspaces.organizationId, organizationId)),
          ),
          members: new Set(
            await database
              .select({
                workspaceId: workspaceMembers.workspaceId,
                userId: workspaceMembers.userId,
              })
              .from(workspaceMembers)
              .innerJoin(
                workspaces,
                eq(workspaces.id, workspaceMembers.workspaceId),
              )
              .where(eq(workspaces.organizationId, organizationId)),
          ),
          parties: new Set(
            await database
              .select({
                workspaceId: workspaceContacts.workspaceId,
                contactId: workspaceContacts.contactId,
                role: workspaceContacts.role,
                notes: workspaceContacts.notes,
              })
              .from(workspaceContacts)
              .where(eq(workspaceContacts.organizationId, organizationId)),
          ),
          events: await database
            .select({
              action: auditLogs.action,
              resourceId: auditLogs.resourceId,
              userId: auditLogs.userId,
            })
            .from(auditLogs)
            .where(eq(auditLogs.organizationId, organizationId)),
        });
        const party = ({
          workspaceId,
          contactId,
          role,
          notes,
        }: typeof target) => ({ workspaceId, contactId, role, notes });
        const colleague = mintAuthProviderId<"user">();
        const membership = { workspaceId: matter.id, userId: colleague };
        const before = {
          matters: new Set(
            [matter, sibling].map((row) => ({ ...row, name: "Review" })),
          ),
          members: new Set([
            ...scope.map((workspaceId) => ({ workspaceId, userId })),
            membership,
          ]),
          parties: new Set([target, retained, related].map(party)),
          events: [],
        };
        await database.insert(user).values({
          id: colleague,
          name: "Věra Lánská",
          email: `${colleague}@parties.test`,
        });
        try {
          await database.insert(member).values({
            id: mintAuthProviderIdValue(),
            userId: colleague,
            organizationId,
            role: "member",
            createdAt: new Date("2026-01-02T00:00:00Z"),
          });
          await database.insert(workspaceMembers).values(membership);
          await verify({
            read,
            before,
            refused: input(createSafeId<"workspace">()),
            refusal: {
              code: 404,
              response: { message: "Workspace not found" },
            },
            retry: () => input(matter.id),
            replay: "stored-response",
            seededIds: scope,
            createdResponse: {
              idKey: "workspaceId",
              expected: (workspaceId) => ({ workspaceId }),
            },
            created: (workspaceId) => ({
              matters: new Set([
                ...before.matters,
                {
                  id: workspaceId,
                  name: "Review (2)",
                  clientId: matter.clientId,
                },
              ]),
              members: new Set([
                ...before.members,
                { workspaceId, userId },
                { workspaceId, userId: colleague },
              ]),
              parties: new Set([
                ...before.parties,
                ...[target, retained].map((row) => ({
                  ...party(row),
                  workspaceId,
                })),
              ]),
              events: [
                {
                  action: AUDIT_ACTION.CREATE,
                  resourceId: workspaceId,
                  userId,
                },
              ],
            }),
          });
        } finally {
          await database.delete(user).where(eq(user.id, colleague));
        }
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
