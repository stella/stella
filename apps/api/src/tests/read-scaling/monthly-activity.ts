import { panic } from "better-result";

import { usageEvents, workspaces } from "@/api/db/schema";
import {
  getOrganizationActivity,
  getOwnActivity,
} from "@/api/handlers/usage/monthly-activity";
import { HttpStatusResponse } from "@/api/http/status";
import { createAuditRecorder } from "@/api/lib/audit-log";
import { createSafeId } from "@/api/lib/branded-types";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { mintAuthProviderId } from "@/api/tests/helpers/auth-provider-id";
import {
  createTestHandlerContext,
  NO_DB,
} from "@/api/tests/helpers/handler-context";

import type { seedEntityReadScaling } from "./entity-fixture";

type Fixture = Awaited<ReturnType<typeof seedEntityReadScaling>>;
const scenario = (audience: "organization" | "self") => {
  const definition =
    audience === "self" ? getOwnActivity : getOrganizationActivity;
  return async ({ db, organizationId, userId, size, safeDb }: Fixture) => {
    const workspaceId = createSafeId<"workspace">();
    await db.insert(workspaces).values({
      id: workspaceId,
      organizationId,
      name: "Read matter",
      reference: workspaceId,
      visibility: "all_members",
    });
    const periodStart = new Date("2026-03-01T00:00:00Z");
    await db.insert(usageEvents).values(
      Array.from({ length: size }, () => ({
        workspaceId,
        organizationId,
        userId: audience === "self" ? userId : mintAuthProviderId<"user">(),
        periodStart,
        periodEnd: new Date("2026-04-01T00:00:00Z"),
        createdAt: new Date("2026-03-15T00:00:00Z"),
        actionType: "chat" as const,
        modelRole: "chat",
        serviceTier: "standard" as const,
        unitsConsumed: 1,
      })),
    );
    const context = createTestHandlerContext<
      Parameters<typeof definition.handler>[0]
    >({
      session: { activeOrganizationId: organizationId },
      user: { id: userId },
      memberRole: sessionMemberRole("owner"),
      safeDb,
      scopedDb: NO_DB,
      audit: createAuditRecorder({
        userId,
        organizationId,
        workspaceId: null,
        request: new Request("https://example.test/usage/activity/self"),
        server: null,
      }),
      getActiveWorkspaceIds: async () => await Promise.resolve([workspaceId]),
      query: { month: "2026-03" },
    });
    return await runWithMeasuredQueryCounter(async (counter) => {
      const response = await definition.handler(context);
      if (
        response instanceof HttpStatusResponse ||
        response.type !== "activity" ||
        response.uses !== size ||
        response.audience !== audience
      ) {
        return panic(
          "Expected one monthly summary covering every seeded action",
        );
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows:
          response.audience === "self"
            ? response.purposes.length
            : response.matters.length,
      };
    });
  };
};
export const monthlyActivityScenarios = [
  {
    name: "monthly AI activity for organization",
    definition: getOrganizationActivity,
    expectedRows: 1,
    measure: scenario("organization"),
  },
  {
    name: "monthly AI activity for self",
    definition: getOwnActivity,
    expectedRows: 1,
    measure: scenario("self"),
  },
];
