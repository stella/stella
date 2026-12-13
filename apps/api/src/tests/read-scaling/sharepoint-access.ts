import { panic } from "better-result";
import { inArray } from "drizzle-orm";

import { member, user } from "@/api/db/auth-schema";
import { createSafeDb, createScopedDb } from "@/api/db/scoped";
import listSharepointMatterReaders from "@/api/handlers/sharepoint/readers/list";
import setSharepointAccessPolicy from "@/api/handlers/sharepoint/set-access-policy";
import { HttpStatusResponse } from "@/api/http/status";
import type { AuditRecorder } from "@/api/lib/audit-log";
import type { SafeId } from "@/api/lib/branded-types";
import {
  queryCountLogger,
  runWithMeasuredQueryCounter,
} from "@/api/lib/db-query-counter";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { mintAuthProviderIdValue } from "@/api/tests/helpers/auth-provider-id";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";
import {
  executeRowsSafeDb,
  executeRowsScopedDb,
} from "@/api/tests/helpers/pglite-rows-scoped-db";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  type TestDatabase,
  withQueryLogger,
} from "@/api/tests/security/test-utils";

type SeedOptions = {
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
  /** The member who asks. */
  userId: SafeId<"user">;
  size: number;
};

/**
 * Seeds `size` people into the caller's organization. Under `all_members`
 * every one of them can open the matter, so the readers list grows with them.
 */
export const seedSharepointAccessScaling = async (
  database: TestDatabase,
  { organizationId, workspaceId, userId, size }: SeedOptions,
) => {
  const userIds = Array.from({ length: size }, () => mintAuthProviderIdValue());
  await database.insert(user).values(
    userIds.map((id) => ({
      id,
      name: `Colleague ${id}`,
      email: `${id}@scaling.test`,
    })),
  );
  await database.insert(member).values(
    userIds.map((id) => ({
      id: mintAuthProviderIdValue(),
      organizationId,
      userId: id,
      role: "member",
      createdAt: new Date(),
    })),
  );
  return {
    cleanup: async () => {
      await database.delete(user).where(inArray(user.id, userIds));
    },
    database: withQueryLogger(database, queryCountLogger),
    organizationId,
    workspaceId,
    userId,
  };
};

type SharepointAccessFixture = Awaited<
  ReturnType<typeof seedSharepointAccessScaling>
>;

const recordAuditEvent: AuditRecorder = async () => {
  await Promise.resolve();
};

/** The caller turns FEATURE_SHAREPOINT on through its test-state fixture. */
export const sharepointMatterReadersScalingScenario = {
  name: "SharePoint matter readers",
  definition: listSharepointMatterReaders,
  measure: async (fixture: SharepointAccessFixture) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const response = await listSharepointMatterReaders.handler(
        createTestHandlerContext<
          Parameters<typeof listSharepointMatterReaders.handler>[0]
        >({
          workspaceId: fixture.workspaceId,
          session: { activeOrganizationId: fixture.organizationId },
          user: { id: fixture.userId },
          safeDb: executeRowsSafeDb(
            createSafeDb(
              fixture.database,
              [fixture.workspaceId],
              fixture.organizationId,
              fixture.userId,
            ),
          ),
          scopedDb: executeRowsScopedDb(
            createScopedDb(
              fixture.database,
              [fixture.workspaceId],
              fixture.organizationId,
              fixture.userId,
            ),
          ),
          audit: recordAuditEvent,
          params: { workspaceId: fixture.workspaceId },
        }),
      );
      if (response instanceof HttpStatusResponse) {
        return panic("Matter reader scaling requires a successful response");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: response.readers.length,
      };
    }),
};

type PolicyWriteFixture = SharepointAccessFixture & {
  policy: Parameters<
    typeof setSharepointAccessPolicy.handler
  >[0]["body"]["policy"];
};

/** The caller turns FEATURE_SHAREPOINT on through its test-state fixture. */
export const sharepointAccessPolicyScalingScenario = {
  name: "SharePoint access policy",
  definition: setSharepointAccessPolicy,
  measure: async (fixture: PolicyWriteFixture) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const response = await setSharepointAccessPolicy.handler(
        asTestRaw<Parameters<typeof setSharepointAccessPolicy.handler>[0]>({
          body: { policy: fixture.policy },
          safeDb: createSafeDb(
            fixture.database,
            [],
            fixture.organizationId,
            fixture.userId,
          ),
          session: { activeOrganizationId: fixture.organizationId },
          user: { id: fixture.userId },
          memberRole: sessionMemberRole("owner"),
          recordAuditEvent,
          request: new Request(
            "https://example.test/v1/sharepoint/access-policy",
            { method: "PUT" },
          ),
          route: "/v1/sharepoint/access-policy",
        }),
      );
      if (response instanceof HttpStatusResponse) {
        return panic("Access policy scaling requires a successful update");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
      };
    }),
};
