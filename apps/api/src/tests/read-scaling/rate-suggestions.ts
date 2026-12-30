import { panic } from "better-result";

import type { PermissionInput } from "@stll/permissions";

import { createMembershipSafeDb, markRlsDatabase } from "@/api/db/scoped";
import suggestions from "@/api/handlers/rates/suggestions/list";
import { HttpStatusResponse } from "@/api/http/status";
import { runWithMeasuredQueryCounter } from "@/api/lib/db-query-counter";
import { authorizedMemberRole } from "@/api/lib/permission-authorization";
import type { BillingWorkflow } from "@/api/tests/helpers/billing-workflow";
import { createTestHandlerContext } from "@/api/tests/helpers/handler-context";

const date = "2026-02-01";
export const readSuggestions = async (
  fixture: BillingWorkflow,
  role: "owner" | "member" = "owner",
  person = fixture.memberId,
  permissions?: PermissionInput,
  day = date,
) => {
  const request = fixture.context("GET", role, "/suggestions");
  return await suggestions.handler(
    createTestHandlerContext<Parameters<typeof suggestions.handler>[0]>({
      ...request,
      query: { date: day, userId: person },
      memberRole: permissions
        ? authorizedMemberRole({
            role,
            credential: { type: "attenuated", permissions },
          })
        : request.memberRole,
      safeDb: createMembershipSafeDb(markRlsDatabase(fixture.db), {
        organizationId: fixture.organizationId,
        serverValidatedWorkspaceIds: [],
        userId: request.user.id,
      }),
    }),
  );
};

export const rateSuggestionScalingScenario = {
  name: "matter rate suggestions",
  definition: suggestions,
  measure: async (fixture: BillingWorkflow) =>
    await runWithMeasuredQueryCounter(async (counter) => {
      const response = await readSuggestions(fixture);
      if (
        response instanceof HttpStatusResponse ||
        response.items.length !== 1
      ) {
        return panic("Expected one usual hourly rate");
      }
      return {
        statements: counter.count,
        transactionRoundTrips: counter.transactions,
        rows: response.items.length,
        responseBytes: Buffer.byteLength(JSON.stringify(response)),
      };
    }),
};
