import * as v from "valibot";

import createOrganization from "@/api/handlers/organizations/create";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { withFirms } from "@/api/tests/helpers/organization-account-workflow";
import { testRlsWriteWorkflow } from "@/api/tests/helpers/rls-write-workflow";

testRlsWriteWorkflow(
  createOrganization,
  "a person founds one organization they own even when the request is sent twice, and an address another firm holds is refused",
  async (verify) => {
    await withFirms(async ({ people, slugs, memberships, accountEvents }) => {
      const { owner, neighbour } = people;
      const slug = `founded-${Bun.randomUUIDv7()}`;
      const name = "Newly founded firm";
      const input = (wanted: string) =>
        createTestHandlerContext<
          Parameters<typeof createOrganization.handler>[0]
        >({
          safeDb: NO_DB,
          scopedDb: NO_DB,
          audit: NO_AUDIT,
          user: { id: owner.userId },
          route: "/v1/organizations",
          request: new Request("https://example.test/v1/organizations", {
            method: "POST",
            headers: { "Idempotency-Key": `found-${wanted}` },
          }),
          body: v.parse(createOrganization.config.body, {
            name: `  ${name}  `,
            slug: wanted,
          }),
        });
      const first = {
        id: owner.organizationId,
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
          events: await accountEvents(owner),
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
            message: "Organization slug is already in use.",
            hint: "Call organizations.create with a different slug, or omit slug to generate one.",
          },
        },
        retry: () => input(slug),
        replay: "same-record",
        seededIds: [first.id, second.id],
        createdResponse: {
          idKey: "organizationId",
          idFormat: "auth-provider",
          expected: (organizationId) => ({
            organizationId,
            name,
            slug,
            role: "owner",
            nextCall: {
              command: "stella auth login",
              instruction:
                "Run stella auth login and select this organization to act in it.",
            },
          }),
        },
        created: (id) => ({
          owner: new Set([first, { id, name, slug, role: "owner" }]),
          neighbour: new Set([second]),
          events: [{ eventType: "organization.created", resourceId: id }],
        }),
      });
    });
  },
);
