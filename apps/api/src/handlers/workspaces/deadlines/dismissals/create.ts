import { Result } from "better-result";

import { workspaceRealtimeUpdates } from "@/api/handlers/realtime-resource-sets";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { MATTER_DEADLINES_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { dismissMatterDeadline } from "@/api/lib/workspaces/deadlines/operations";

const config = {
  effect: "write",
  idempotency: { type: "replay" },
  contract: "patch",
  description:
    "Dismiss a proposed deadline: it stays on record as dismissed and is " +
    "never filed. Only a member dismisses, in stella; an agent never can.",
  featureAccess: { featureId: MATTER_DEADLINES_FEATURE_ID, type: "required" },
  permissions: { entity: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "write",
  realtime: workspaceRealtimeUpdates,
  mcp: { type: "internal", reason: "human_confirmation" },
  params: workspaceParams({ deadlineId: resourceIdSchema("matterDeadline") }),
  aggregateMutation: {
    type: "independent",
    reason:
      "The deadline row is locked for its decision; the status change and its audit event commit in one transaction.",
  },
} satisfies WorkspaceHandlerConfig;

const dismissMatterDeadlineRoute = createSafeHandler(
  config,
  async function* ({
    params,
    recordAuditEvent,
    safeDb,
    session,
    user,
    workspaceId,
  }) {
    const deadline = yield* Result.await(
      dismissMatterDeadline({
        safeDb,
        workspaceId,
        organizationId: session.activeOrganizationId,
        userId: user.id,
        recordAuditEvent,
        deadlineId: params.deadlineId,
      }),
    );
    return Result.ok(deadline);
  },
);

export default dismissMatterDeadlineRoute;
