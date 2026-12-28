import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { toAPIError } from "@/lib/errors/api";
import { ClientTelemetryError } from "@/lib/errors/telemetry";
import { userErrorMessage } from "@/lib/errors/user-safe";
import { notifyUserError } from "@/lib/errors/user-toast";
import type { EntityId, PropertyId, WorkspaceId } from "@/lib/types";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";
import { workspaceKeys } from "@/lib/workspaces/queries/workspace";

type RetryCellArgs = {
  entityId: EntityId;
  propertyId: PropertyId;
};

/**
 * Re-runs AI extraction for one cell (one entity × one property).
 * Enqueues a workflow restricted to the target property only; the
 * worker itself moves the cell into `pending` and writes the result.
 */
export const useRetryCell = (workspaceId: WorkspaceId) => {
  const queryClient = useQueryClient();
  const analytics = useAnalytics();
  const t = useTranslations();

  return async ({ entityId, propertyId }: RetryCellArgs) => {
    const retried = await Result.tryPromise(async () => {
      const workspaceApi = api.workspaces({ workspaceId });

      const response = await workspaceApi["cell-retry"].post({
        entityId,
        propertyId,
      });

      if (response.error) {
        const apiError = toAPIError(response.error);
        // 4xx rejections (locked cell, concurrent workflow, read-only
        // entity) are expected business refusals: the toast is their
        // whole story. Only a 5xx — the enqueue path breaking — is an
        // exception worth capturing.
        if (apiError.status >= 500) {
          analytics.captureError(
            new ClientTelemetryError({
              area: "cell-retry",
              message: `Cell retry failed (status ${apiError.status})`,
              cause: apiError,
            }),
            {
              fingerprintKey: "useRetryCell:ClientTelemetryError",
              scope: {
                type: "handler",
                handlerId: "useRetryCell:ClientTelemetryError",
              },
            },
          );
        }
        // Surface server-side rejections (locked cell, concurrent
        // workflow, read-only entity) — without this the user just
        // sees the menu close and nothing happens. `userErrorMessage`
        // hides 5xx detail behind a generic fallback.
        notifyUserError(
          toAPIError(response.error),
          userErrorMessage(response.error, t("errors.actionFailed")),
        );
        return undefined;
      }

      await Promise.all([
        invalidateChangedEntities({
          queryClient,
          workspaceId,
          entityIds: [entityId],
        }),
        queryClient.invalidateQueries({
          queryKey: workspaceKeys.workflow(workspaceId),
        }),
      ]);

      return response.data;
    });
    if (Result.isOk(retried)) {
      return retried.value;
    }
    const error = retried.error.cause;
    analytics.captureError(error, {
      fingerprintKey: "useRetryCell:failure",
      scope: { type: "handler", handlerId: "useRetryCell:failure" },
    });
    notifyUserError(error, t("errors.actionFailed"));
    return undefined;
  };
};
