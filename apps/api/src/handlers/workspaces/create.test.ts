import { describe, expect, test } from "bun:test";

import { member } from "@/api/db/auth-schema";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { toSafeId } from "@/api/lib/branded-types";
import { createFeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { createTestOrgAISettingsGetter } from "@/api/tests/helpers/handler-context";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

import createWorkspaces from "./create";

type CreateWorkspacesCtx = Parameters<typeof createWorkspaces.handler>[0];

const createContext = ({
  body,
  safeDb,
  scopedDb,
}: {
  body: CreateWorkspacesCtx["body"];
  safeDb: CreateWorkspacesCtx["safeDb"];
  scopedDb: CreateWorkspacesCtx["scopedDb"];
}): CreateWorkspacesCtx =>
  asTestRaw<CreateWorkspacesCtx>({
    body,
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
  });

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

describe("createWorkspaces", () => {
  test("rejects teammate user IDs outside the active organization", async () => {
    const validTeamMemberId = "user_valid_member";
    const countSelect = {
      from: () => ({
        where: async () => [{ total: 0 }],
      }),
    };
    const clientSelect = {
      from: () => ({
        where: () => ({
          for: () => ({
            limit: async () => [{ id: Bun.randomUUIDv7() }],
          }),
        }),
      }),
    };
    const lockedMemberOrder: unknown[] = [];
    const membersSelect = {
      from: () => ({
        where: () => ({
          orderBy: (column: unknown) => {
            lockedMemberOrder.push(column);
            return {
              limit: () => ({
                for: async () => [{ userId: validTeamMemberId }],
              }),
            };
          },
        }),
      }),
    };

    const { getCallCount, safeDb, scopedDb } = createScopedDbMock({
      select: (fields: Record<string, unknown>) => {
        if ("role" in fields) {
          return callerRoleSelect;
        }
        if ("total" in fields) {
          return countSelect;
        }

        if ("id" in fields) {
          return clientSelect;
        }

        return membersSelect;
      },
      query: {
        organizationSettings: {
          findFirst: async () => null,
        },
      },
    });

    const result = await createWorkspaces.handler(
      createContext({
        body: {
          clientId: toSafeId<"contact">(Bun.randomUUIDv7()),
          memberUserIds: [validTeamMemberId, "user_outside_org"],
          name: "Litigation intake",
          filePropertyName: "Documents",
        },
        safeDb,
        scopedDb,
      }),
    );

    expect(result).toEqual({
      code: 400,
      response: {
        message: "Some users are not members of this organization",
      },
    });
    // Granted memberships lock in the order organization removal uses.
    expect(lockedMemberOrder).toEqual([member.userId]);
    // One read authorizes the caller, one transaction creates the matter.
    expect(getCallCount()).toBe(2);
  });

  test("personal workspace skips the contacts lookup", async () => {
    // Force an early return on the workspaces-limit branch so the
    // handler never reaches the audit log (which the test fixture
    // does not set up). The assertion of interest is that the
    // contact lookup query was not issued at all.
    const countSelect = {
      from: () => ({
        where: async () => [{ total: 1_000_000 }],
      }),
    };
    let clientSelectCalls = 0;

    const { safeDb, scopedDb } = createScopedDbMock({
      select: (fields: Record<string, unknown>) => {
        if ("role" in fields) {
          return callerRoleSelect;
        }
        if ("total" in fields) {
          return countSelect;
        }
        if ("id" in fields) {
          clientSelectCalls += 1;
          return {
            from: () => ({
              where: () => ({
                for: () => ({
                  limit: async () => [],
                }),
              }),
            }),
          };
        }
        return {
          from: () => ({
            where: () => ({
              orderBy: () => ({
                limit: () => ({
                  for: async () => [{ userId: "user_test123" }],
                }),
              }),
            }),
          }),
        };
      },
      query: {
        organizationSettings: {
          findFirst: async () => null,
        },
      },
    });

    const result = await createWorkspaces.handler(
      createContext({
        body: {
          name: "Scratchpad",
          filePropertyName: "Documents",
        },
        safeDb,
        scopedDb,
      }),
    );

    // 400 from the workspaces-limit branch confirms we got past the
    // schema gate without a client lookup; 0 calls confirms the
    // contacts table was never queried for a personal matter.
    expect(result).toEqual({
      code: 400,
      response: { message: "Workspaces limit reached" },
    });
    expect(clientSelectCalls).toBe(0);
  });
  test("personal creation holds its creator's organization membership", async () => {
    let strength: string | undefined;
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
                    orderBy: () => ({
                      limit: () => ({
                        for: async (lock: string) => {
                          strength = lock;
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
      createContext({
        body: {
          name: "Personal fixture",
          filePropertyName: "Files",
        },
        safeDb,
        scopedDb,
      }),
    );
    expect(strength).toBe("update");
    expect(response).toMatchObject({
      code: 400,
      response: { message: "Some users are not members of this organization" },
    });
  });
});
