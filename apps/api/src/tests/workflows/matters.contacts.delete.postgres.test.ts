import { createSafeDb } from "@/api/db/scoped";
import unlinkParty from "@/api/handlers/workspaces/contacts/delete";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withContactParties } from "@/api/tests/helpers/contact-parties";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  unlinkParty,
  "removing a party rejects a sibling link and preserves the witness in the address book and the other matter",
  async (verify, databaseUrl) => {
    await withContactParties(
      databaseUrl,
      async ({
        database,
        organizationId,
        userId,
        read,
        before,
        retained,
        repair,
        scope,
        scopedDb,
        matter,
        target,
        related,
      }) => {
        const workspaceId = matter.id;
        const input = (workspaceContactId: SafeId<"workspaceContact">) => {
          const request = new Request(
            `https://example.test/v1/workspaces/${workspaceId}/contacts/${workspaceContactId}`,
            { method: "DELETE" },
          );
          return createTestHandlerContext<
            Parameters<typeof unlinkParty.handler>[0]
          >({
            request,
            route: "/v1/workspaces/:workspaceId/contacts/:workspaceContactId",
            workspaceId,
            params: { workspaceId, workspaceContactId },
            scopedDb,
            safeDb: createSafeDb(database, scope, organizationId, userId),
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            memberRole: sessionMemberRole("owner"),
            audit: createAuditRecorder({
              organizationId,
              workspaceId,
              userId,
              request,
              server: null,
            }),
          });
        };
        const scenario = {
          read,
          before,
          refused: input(related.id),
          refusal: { code: 404, response: { message: "Party not found" } },
          retry: input(target.id),
          success: { id: target.id },
          after: {
            ...before,
            parties: new Set([retained, related]),
            repairs: new Set([repair]),
            events: [
              {
                userId,
                workspaceId,
                action: AUDIT_ACTION.DELETE,
                resourceType: AUDIT_RESOURCE_TYPE.WORKSPACE_CONTACT,
                resourceId: target.id,
              },
            ],
          },
        };
        await verify(scenario);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
