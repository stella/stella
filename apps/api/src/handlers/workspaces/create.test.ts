import { expect, test } from "bun:test";

import { member } from "@/api/db/auth-schema";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import { createFeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import createWorkspaces from "./create";

// The pre-replay authorization reads the caller's current organization role.
const callerRoleSelect = {
  from: () => ({
    where: () => ({
      limit: () => ({
        for: async () => [{ role: "owner", billingAccess: false }],
      }),
    }),
  }),
};

// The race itself runs in member-removal-locks.postgres.test.ts, where an added
// colleague departs. This keeps the creator under the same lock and order.
test("personal creation holds its creator's organization membership in removal order", async () => {
  const locks: unknown[] = [];
  const { safeDb, scopedDb } = createScopedDbMock({
    select: (fields: Record<string, unknown>) =>
      "role" in fields
        ? callerRoleSelect
        : {
            from: () => ({
              where: (): unknown => {
                if ("total" in fields) {
                  return Promise.resolve([{ total: 0 }]);
                }
                if ("name" in fields) {
                  return Promise.resolve([]);
                }
                return {
                  orderBy: (order: unknown) => ({
                    limit: () => ({
                      for: async (strength: string) => {
                        locks.push({ order, strength });
                        return [];
                      },
                    }),
                  }),
                };
              },
            }),
          },
    query: { organizationSettings: { findFirst: async () => null } },
  });
  const response = await createWorkspaces.handler(
    asTestRaw<Parameters<typeof createWorkspaces.handler>[0]>({
      body: { name: "Personal fixture", filePropertyName: "Files" },
      request: new Request("https://example.test/v1/workspaces", {
        method: "PUT",
      }),
      route: "/v1/workspaces" satisfies ApiRoutePath,
      safeDb,
      scopedDb,
      featureAccessSnapshot: createFeatureAccessSnapshot({
        organizationId: "org_test123",
        userId: "user_test123",
        decisions: new Map(),
      }),
      memberRole: sessionMemberRole("owner"),
      getOrgAISettings: createTestOrgAISettingsGetter(),
      session: {
        activeOrganizationId: toSafeId<"organization">("org_test123"),
      },
      user: { id: toSafeId<"user">("user_test123") },
    }),
  );
  expect(locks).toEqual([{ order: member.userId, strength: "update" }]);
  expect(response).toMatchObject({
    code: 400,
    response: { message: "Some users are not members of this organization" },
  });
});
