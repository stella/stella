import { panic } from "better-result";

import { createSafeDb } from "@/api/db/scoped";
import countPendingApprovals from "@/api/handlers/time-entries/approval-queue/count";
import type { ApiRoutePath } from "@/api/http/api-route-types";
import { HttpStatusResponse } from "@/api/http/status";
import type { SafeId } from "@/api/lib/branded-types";
import {
  queryCountLogger,
  runWithMeasuredQueryCounter,
} from "@/api/lib/db-query-counter";
import { sessionMemberRole } from "@/api/lib/permission-authorization";
import { asTestRaw } from "@/api/tests/helpers/test-tool-set";
import {
  type TestDatabase,
  withQueryLogger,
} from "@/api/tests/security/test-utils";

type ApprovalQueueCountFixture = {
  database: TestDatabase;
  organizationId: SafeId<"organization">;
  /** The approver whose queue is counted, and the matters they open. */
  userId: SafeId<"user">;
  matters: SafeId<"workspace">[];
};

export const approvalQueueCountScalingScenario = {
  name: "pending approvals count",
  definition: countPendingApprovals,
  measure: async ({
    database,
    organizationId,
    userId,
    matters,
  }: ApprovalQueueCountFixture) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const route =
        "/v1/time-entries/approval-queue/count" satisfies ApiRoutePath;
      const response = await countPendingApprovals.handler(
        asTestRaw<Parameters<typeof countPendingApprovals.handler>[0]>({
          query: {},
          request: new Request(`https://example.test${route}`),
          route,
          safeDb: createSafeDb(
            withQueryLogger(database, queryCountLogger),
            matters,
            organizationId,
            userId,
          ),
          getActiveWorkspaceIds: async () => await Promise.resolve(matters),
          session: { activeOrganizationId: organizationId },
          user: { id: userId },
          memberRole: sessionMemberRole("member"),
        }),
      );
      if (
        response instanceof HttpStatusResponse ||
        !("pendingCount" in response)
      ) {
        return panic("Approval count scaling requires a successful response");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
        rows: 1,
        pendingCount: response.pendingCount,
      };
    }),
};
