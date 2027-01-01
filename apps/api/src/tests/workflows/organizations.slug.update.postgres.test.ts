import * as v from "valibot";

import updateSlug from "@/api/handlers/organizations/slug/update";
import { AUDIT_ACTION, createAuditRecorder } from "@/api/lib/audit-log";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { withPostgresFirms } from "@/api/tests/helpers/organization-account-workflow";
import { testPostgresWriteWorkflow } from "@/api/tests/helpers/write-workflow";

testPostgresWriteWorkflow(
  updateSlug,
  "an address another firm holds is refused, then a free one is stored once for this firm alone",
  async (verify, databaseUrl) => {
    await withPostgresFirms(
      databaseUrl,
      async ({ people, slugs, memberships, organizationEvents }) => {
        const { owner, neighbour } = people;
        const { organizationId, userId } = owner;
        const slug = `renamed-${Bun.randomUUIDv7()}`;
        const input = (wanted: string) => {
          const request = new Request(
            "https://example.test/v1/organizations/slug",
            { method: "POST" },
          );
          return createTestHandlerContext<
            Parameters<typeof updateSlug.handler>[0]
          >({
            safeDb: NO_DB,
            scopedDb: NO_DB,
            memberRole: sessionMemberRole("owner"),
            session: { activeOrganizationId: organizationId },
            user: { id: userId },
            route: "/v1/organizations/slug",
            request,
            body: v.parse(updateSlug.config.body, {
              type: "explicit",
              slug: wanted,
            }),
            audit: createAuditRecorder({
              organizationId,
              workspaceId: null,
              userId,
              request,
              server: null,
            }),
          });
        };
        const first = {
          id: organizationId,
          name: "First firm",
          slug: slugs.first,
          role: "owner",
        };
        const second = {
          id: neighbour.organizationId,
          name: "Second firm",
          slug: slugs.second,
          role: "owner",
        };
        await verify({
          read: async () => ({
            owner: await memberships(owner),
            neighbour: await memberships(neighbour),
            events: await organizationEvents(),
          }),
          before: {
            owner: new Set([first]),
            neighbour: new Set([second]),
            events: [],
          },
          refused: input(slugs.second),
          refusal: {
            code: 409,
            response: {
              code: "organization_slug_conflict",
              message:
                "This organization slug is already taken. Choose another slug or use the opaque option.",
            },
          },
          retry: () => input(slug),
          replay: "same-success",
          success: { slug },
          after: {
            owner: new Set([{ ...first, slug }]),
            neighbour: new Set([second]),
            events: [
              {
                userId,
                action: AUDIT_ACTION.UPDATE,
                resourceId: organizationId,
                changes: { slug: { old: slugs.first, new: slug } },
              },
            ],
          },
        });
      },
    );
  },
  "STELLA_RUN_POSTGRES_TESTS",
);
