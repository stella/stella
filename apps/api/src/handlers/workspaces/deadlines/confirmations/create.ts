import { Result } from "better-result";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { createErrorCapture, detached } from "@/api/lib/analytics/capture";
import { ACCOUNT_ACCESS, createSafeHandler } from "@/api/lib/api-handlers";
import type { WorkspaceHandlerConfig } from "@/api/lib/api-handlers";
import { resourceIdSchema, workspaceParams } from "@/api/lib/custom-schema";
import { MATTER_DEADLINES_FEATURE_ID } from "@/api/lib/feature-access/registry";
import { afterCommit } from "@/api/lib/idempotency/commit-effects";
import { handlerErrorContext } from "@/api/lib/observability/exception-context";
import { workspaceResourceSetUpdates } from "@/api/lib/resource-set-realtime";
import { flushEntitySearchRepairs } from "@/api/lib/search/projection-repair-flush";
import { deployedTaskFeatures } from "@/api/lib/tasks/deployment-features";
import { confirmMatterDeadline } from "@/api/lib/workspaces/deadlines/operations";

const config = {
  effect: "write",
  idempotency: { type: "replay" },
  contract: "patch",
  description:
    "Confirm a proposed deadline: it is filed as the matter's deadline task " +
    "due on the computed date, and the proposal records who confirmed it. " +
    "Only a member confirms, in stella; an agent never can.",
  featureAccess: { featureId: MATTER_DEADLINES_FEATURE_ID, type: "required" },
  permissions: { entity: ["create"] },
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "write",
  realtime: workspaceResourceSetUpdates([
    RESOURCE_TYPE.WORKSPACE,
    RESOURCE_TYPE.ENTITY,
  ]),
  mcp: { type: "internal", reason: "human_confirmation" },
  params: workspaceParams({ deadlineId: resourceIdSchema("matterDeadline") }),
  aggregateMutation: { type: "aggregate", aggregates: ["workspace"] },
} satisfies WorkspaceHandlerConfig;

const confirmMatterDeadlineRoute = createSafeHandler(
  config,
  async function* ({
    params,
    recordAuditEvent,
    safeDb,
    session,
    user,
    workspaceId,
  }) {
    const { deadline, taskEntityId } = yield* Result.await(
      confirmMatterDeadline({
        safeDb,
        workspaceId,
        organizationId: session.activeOrganizationId,
        userId: user.id,
        recordAuditEvent,
        deadlineId: params.deadlineId,
        taskFeatures: deployedTaskFeatures(),
      }),
    );
    // Under a replayable request the confirmation is a savepoint of the
    // receipt's transaction: a flush before that commits finds no mark.
    afterCommit(() => {
      detached(
        async () =>
          flushEntitySearchRepairs([taskEntityId]).catch(
            createErrorCapture(
              handlerErrorContext("confirmMatterDeadline.searchRepair"),
            ),
          ),
        "matter-deadline-confirm.flush-entity-search-repairs",
      );
    });
    return Result.ok(deadline);
  },
);

export default confirmMatterDeadlineRoute;
