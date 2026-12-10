import { describe, expect, test } from "bun:test";

import { createTestState } from "@stll/test-state";

import { env } from "@/api/env";
import { readFileEndpoint } from "@/api/handlers/files/routes";
import deleteAccountVerify from "@/api/handlers/me/verify-delete";
import createWorkspace from "@/api/handlers/workspaces/create";
import addWorkspaceMember from "@/api/handlers/workspaces/members/add";
import removeWorkspaceMember from "@/api/handlers/workspaces/members/remove";
import { toSafeId } from "@/api/lib/branded-types";
import { createFeatureAccessSnapshot } from "@/api/lib/feature-access/policy";
import {
  createTestHandlerContext,
  NO_AUDIT,
  NO_DB,
} from "@/api/tests/helpers/handler-context";
import { createScopedDbMock } from "@/api/tests/scoped-db-mock";

const testState = createTestState({ file: import.meta.path, config: env });

describe("account lifecycle handlers", () => {
  test.each([undefined, "org_account"])(
    "checks account eligibility before membership or account changes with binding %s",
    async (binding) => {
      testState.setConfig("DEMO_ACCOUNT_EMAIL", "account@example.test");
      testState.setConfig("DEMO_ACCOUNT_ORGANIZATION_ID", binding);
      const user = {
        id: toSafeId<"user">("user_account"),
        email: "account@example.test",
      };
      const { safeDb, scopedDb } = createScopedDbMock(
        {},
        { visibleResources: { field: ["field_account"] } },
      );

      const downloaded = await readFileEndpoint.handler(
        createTestHandlerContext<
          Parameters<typeof readFileEndpoint.handler>[0]
        >({
          audit: NO_AUDIT,
          safeDb,
          scopedDb,
          user,
          params: {
            workspaceId: "workspace_account",
            fieldId: "field_account",
          },
          query: { purpose: "download" },
        }),
      );
      const added = await addWorkspaceMember.handler(
        createTestHandlerContext<
          Parameters<typeof addWorkspaceMember.handler>[0]
        >({
          audit: NO_AUDIT,
          safeDb: NO_DB,
          scopedDb: NO_DB,
          user,
          body: { userId: "user_other" },
        }),
      );
      const removed = await removeWorkspaceMember.handler(
        createTestHandlerContext<
          Parameters<typeof removeWorkspaceMember.handler>[0]
        >({
          audit: NO_AUDIT,
          safeDb: NO_DB,
          scopedDb: NO_DB,
          user,
          params: { workspaceId: "workspace_account", userId: "user_other" },
        }),
      );
      // Creation reads the caller's role to authorize a possible replay; the
      // matter's own transaction (safeDb) must not start.
      const { scopedDb: roleReadDb } = createScopedDbMock({
        select: () => ({
          from: () => ({
            where: () => ({
              limit: () => ({
                for: async () => [{ role: "owner", billingAccess: false }],
              }),
            }),
          }),
        }),
      });
      const created = await createWorkspace.handler(
        createTestHandlerContext<Parameters<typeof createWorkspace.handler>[0]>(
          {
            audit: NO_AUDIT,
            safeDb: NO_DB,
            scopedDb: roleReadDb,
            user,
            session: {
              activeOrganizationId: toSafeId<"organization">("org_account"),
            },
            featureAccessSnapshot: createFeatureAccessSnapshot({
              organizationId: "org_account",
              userId: user.id,
              decisions: new Map(),
            }),
            body: {
              clientId: toSafeId<"contact">("contact_account"),
              memberUserIds: ["user_member"],
              name: "Matter",
              filePropertyName: "Documents",
            },
          },
        ),
      );
      const deleted = await deleteAccountVerify.handler(
        createTestHandlerContext<
          Parameters<typeof deleteAccountVerify.handler>[0]
        >({
          audit: NO_AUDIT,
          safeDb: NO_DB,
          scopedDb: NO_DB,
          user,
          body: { code: "123456" },
        }),
      );
      for (const response of [downloaded, added, removed, created, deleted]) {
        expect(response).toMatchObject({
          code: 403,
          response: { code: "account_access_unavailable" },
        });
      }
    },
  );
});
