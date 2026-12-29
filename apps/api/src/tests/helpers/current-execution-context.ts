import { Result } from "better-result";

import type { SafeDb } from "@/api/db/safe-db";
import {
  createMembershipSafeDb,
  createMembershipScopedDb,
} from "@/api/db/scoped";
import type { ResolveCurrentChatExecutionContext } from "@/api/handlers/chat/tools/registry-adapter/current-execution-context";
import {
  featureAccessSnapshotFromAuthorization,
  resolveMemberAuthorization,
} from "@/api/lib/auth";
import { readAuthorizedWorkspaces } from "@/api/lib/workspaces/authorized-workspace-ids";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import { driverScopedDb } from "@/api/tests/helpers/test-transaction";
import type { TestDatabase } from "@/api/tests/security/test-utils";

/**
 * A member's access as it stands at each call, read from the test's own
 * database instead of the shared pools.
 */
export const currentExecutionContextFrom =
  (testDb: TestDatabase): ResolveCurrentChatExecutionContext =>
  async ({ organizationId, userId }) => {
    const authorization = await resolveMemberAuthorization(
      {
        organizationId,
        userId,
        authentication: { kind: "credential" },
      },
      testDb,
    );
    if (authorization === null) {
      return Result.ok(null);
    }
    const databaseIdentity = {
      organizationId,
      serverValidatedWorkspaceIds: [],
      userId,
    };
    const scopedDb = driverScopedDb(
      createMembershipScopedDb(testDb, databaseIdentity),
    );
    const workspaces = await scopedDb(
      async (tx) => await readAuthorizedWorkspaces(tx, { organizationId }),
    );
    if (workspaces.isErr()) {
      return workspaces;
    }
    const accessibleWorkspaces = workspaces.value.workspaces;
    const accessibleIds = new Set(accessibleWorkspaces.map(({ id }) => id));
    return Result.ok({
      accessibleWorkspaces,
      featureAccessSnapshot: featureAccessSnapshotFromAuthorization({
        organizationId,
        userId,
        authorization,
      }),
      pinServerValidatedWorkspaceId: (workspaceId) =>
        accessibleIds.has(workspaceId),
      role: authorization.role,
      billingAccess: authorization.billingAccess,
      safeDb: asTestRaw<SafeDb>(
        createMembershipSafeDb(testDb, databaseIdentity),
      ),
      scopedDb,
      userEmail: authorization.email,
    });
  };
