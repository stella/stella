import { expect } from "bun:test";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { createMembershipSafeDb } from "@/api/db/scoped";
import deleteContact from "@/api/handlers/contacts/delete";
import {
  AUDIT_ACTION,
  AUDIT_RESOURCE_TYPE,
  createAuditRecorder,
} from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { withContactParties } from "@/api/tests/helpers/contact-parties";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { openOrganizationTab } from "@/api/tests/helpers/organization-announcements";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  deleteContact,
  "contact deletion protects the client and cascades only the selected witness across matters",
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
        client,
        party,
        other,
        sibling,
      }) => {
        const input = (contactId: SafeId<"contact">) => {
          const request = new Request(
            `https://example.test/v1/contacts/${contactId}`,
            { method: "DELETE" },
          );
          return createTestHandlerContext<
            Parameters<typeof deleteContact.handler>[0]
          >({
            request,
            route: "/v1/contacts/:contactId",
            params: { contactId },
            scopedDb: NO_DB,
            safeDb: createMembershipSafeDb(database, {
              organizationId,
              userId,
              serverValidatedWorkspaceIds: [],
            }),
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            memberRole: sessionMemberRole("owner"),
            audit: createAuditRecorder({
              organizationId,
              workspaceId: null,
              userId,
              request,
              server: null,
            }),
          });
        };
        const scenario = {
          read,
          before,
          refused: input(client.id),
          refusal: {
            code: 409,
            response: {
              message:
                "Reassign or delete 1 matter before deleting this contact",
            },
          },
          retry: input(party.id),
          success: {},
          after: {
            ...before,
            contacts: new Set([client, other]),
            parties: new Set([retained]),
            repairs: new Set([repair, { ...repair, sourceId: sibling.id }]),
            events: [
              {
                userId,
                workspaceId: null,
                action: AUDIT_ACTION.DELETE,
                resourceType: AUDIT_RESOURCE_TYPE.CONTACT,
                resourceId: party.id,
              },
            ],
          },
        };
        // A skill bound to the contact goes with it, and so do its signals.
        using colleague = openOrganizationTab({ organizationId, userId });
        await verify(scenario);
        expect(await colleague.announcementsOf(RESOURCE_TYPE.SIGNAL)).toBe(1);
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
