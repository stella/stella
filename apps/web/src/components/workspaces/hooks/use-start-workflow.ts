import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import {
  estimateWorkflowTargetCount,
  performWorkflowStart,
  resolveWorkflowServiceTier,
  resolveWorkflowStartDecision,
  WORKFLOW_START_AI_UNAVAILABLE,
  WORKFLOW_START_FAILED,
} from "@/components/workspaces/hooks/use-start-workflow.logic";
import type { StartWorkflowArgs } from "@/components/workspaces/hooks/use-start-workflow.logic";
import { useWorkflowServiceTierPrompt } from "@/components/workspaces/workflow-service-tier-prompt";
import { useWorkflowStartConfirmationPrompt } from "@/components/workspaces/workflow-start-confirmation-prompt";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { aiAvailabilityOptions } from "@/lib/organization/ai-config-queries";
import { canRunAIAction } from "@/lib/organization/feature-access/action-capabilities.logic";
import { queryView } from "@/lib/query-view.logic";
import { toSafeId } from "@/lib/safe-id";
import { useQueryViewError } from "@/lib/use-query-view";
import { workspaceKeys } from "@/lib/workspaces/queries/workspace";

/**
 * Returns a function that starts an AI extraction workflow via REST.
 *
 * Most call sites start the workflow as a side effect of another action and
 * discard the answer, so a start that never reaches the queue is reported
 * here rather than handed back for a caller to notice.
 */
export const useStartWorkflow = (workspaceId: string) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const analytics = useAnalytics();
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const aiAvailabilityQueryOptions = aiAvailabilityOptions({
    organizationId: activeOrganizationId,
    userId,
  });
  const aiAvailabilityQuery = useQuery(aiAvailabilityQueryOptions);
  const aiAvailabilityView = queryView(aiAvailabilityQuery);
  useQueryViewError(aiAvailabilityView, "useStartWorkflow:query");
  const aiAvailability =
    aiAvailabilityView.type === "items" &&
    aiAvailabilityView.refetchError === undefined
      ? aiAvailabilityView.items
      : undefined;
  const confirmLargeRun = useWorkflowStartConfirmationPrompt();
  const promptForServiceTier = useWorkflowServiceTierPrompt();

  const notifyStartFailed = (error: unknown) => {
    notifyUserError(error, t("errors.failedToStartWorkflow"));
  };

  return async (args?: StartWorkflowArgs) => {
    try {
      const availability =
        aiAvailability ?? (await queryClient.query(aiAvailabilityQueryOptions));
      if (!canRunAIAction(availability, "workflow.start")) {
        return WORKFLOW_START_AI_UNAVAILABLE;
      }

      const entityCount = await estimateWorkflowTargetCount({
        args,
        queryClient,
        workspaceId,
      });
      const decision = await resolveWorkflowStartDecision({
        confirmLargeRun,
        estimateEntityCount: async () => await Promise.resolve(entityCount),
      });
      if (decision.type === "cancel") {
        return undefined;
      }

      const serviceTier = await resolveWorkflowServiceTier({
        args,
        deferredServiceTierAvailable: availability.deferredServiceTierAvailable,
        entityCount,
        promptForServiceTier,
      });

      return await performWorkflowStart({
        captureError: (error) => {
          analytics.captureError(error, {
            fingerprintKey: "useStartWorkflow:failure",
            scope: { type: "handler", handlerId: "useStartWorkflow:failure" },
          });
        },
        notifyFailure: notifyStartFailed,
        // Invalidate workflow status so UI shows "running"
        onQueued: async () => {
          await queryClient.invalidateQueries({
            queryKey: workspaceKeys.workflow(workspaceId),
          });
        },
        request: async () =>
          unwrapApiResponse(
            await api
              .workspaces({ workspaceId: toSafeId<"workspace">(workspaceId) })
              .workflow.start.post({
                ...(args?.entityIds !== undefined &&
                  args.entityIds.length > 0 && {
                    entityIds: args.entityIds.map((id) =>
                      toSafeId<"entity">(id),
                    ),
                  }),
                ...(args?.entityIdsOrder !== undefined &&
                  args.entityIdsOrder.length > 0 && {
                    entityIdsOrder: args.entityIdsOrder.map((id) =>
                      toSafeId<"entity">(id),
                    ),
                  }),
                ...(args?.propertyIds !== undefined &&
                  args.propertyIds.length > 0 && {
                    propertyIds: args.propertyIds.map((id) =>
                      toSafeId<"property">(id),
                    ),
                  }),
                serviceTier,
              }),
          ),
      });
    } catch (error) {
      // The prompts and the target-count estimate run before the request; a
      // failure here means nothing was started either.
      analytics.captureError(error, {
        fingerprintKey: "useStartWorkflow:failure-2",
        scope: { type: "handler", handlerId: "useStartWorkflow:failure-2" },
      });
      notifyStartFailed(error);
      return WORKFLOW_START_FAILED;
    }
  };
};
