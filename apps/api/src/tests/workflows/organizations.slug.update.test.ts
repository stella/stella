import * as v from "valibot";

import updateSlug from "@/api/handlers/organizations/slug/update";
import { AUDIT_ACTION, createAuditRecorder } from "@/api/lib/audit-log";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { withFirms } from "@/api/tests/helpers/organization-account-workflow";
import { expectRefusals, FORBIDDEN } from "@/api/tests/helpers/rls-actors";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  updateSlug,
  "an owner gives the firm a new address, an address another firm holds is refused, and a lawyer cannot change it",
  async (verify) => {
    await withFirms(
      async ({ people, slugs, memberships, organizationEvents }) => {
        const { owner, lawyer, neighbour } = people;
        const slug = `renamed-${Bun.randomUUIDv7()}`;
        const input = (by: "owner" | "lawyer", wanted: string) => {
          const { organizationId, userId } = people[by];
          const request = new Request(
            "https://example.test/v1/organizations/slug",
            { method: "POST" },
          );
          return createTestHandlerContext<
            Parameters<typeof updateSlug.handler>[0]
          >({
            safeDb: NO_DB,
            scopedDb: NO_DB,
            memberRole: sessionMemberRole(by === "owner" ? "owner" : "member"),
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
        const read = async () => ({
          lawyer: await memberships(lawyer),
          neighbour: await memberships(neighbour),
          events: await organizationEvents(),
        });
        const first = {
          id: owner.organizationId,
          name: "First firm",
          slug: slugs.first,
          role: "member",
        };
        const second = {
          id: neighbour.organizationId,
          name: "Second firm",
          slug: slugs.second,
          role: "owner",
        };
        await expectRefusals(updateSlug, read, [
          { input: input("lawyer", slug), refusal: FORBIDDEN },
        ]);
        await verify({
          read,
          before: {
            lawyer: new Set([first]),
            neighbour: new Set([second]),
            events: [],
          },
          refused: input("owner", slugs.second),
          refusal: {
            code: 409,
            response: {
              code: "organization_slug_conflict",
              message:
                "This organization slug is already taken. Choose another slug or use the opaque option.",
            },
          },
          retry: () => input("owner", slug),
          replay: "same-success",
          success: { slug },
          after: {
            lawyer: new Set([{ ...first, slug }]),
            neighbour: new Set([second]),
            events: [
              {
                userId: owner.userId,
                action: AUDIT_ACTION.UPDATE,
                resourceId: owner.organizationId,
                changes: { slug: { old: slugs.first, new: slug } },
              },
            ],
          },
        });
      },
    );
  },
);
