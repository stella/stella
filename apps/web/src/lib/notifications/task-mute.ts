import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import type { NotificationMuteState } from "@stll/api-contract/notifications";

import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { refetchFirstNotificationsPage } from "@/lib/notifications/notification-queries";
import { toSafeId } from "@/lib/safe-id";
import { taskKeys } from "@/lib/workspaces/queries/tasks.logic";

type TaskMute = {
  muteState: NotificationMuteState;
  taskId: string;
  workspaceId: string;
};

/**
 * Silences a task for the signed-in person, or lets its news through again.
 * The task's comments and the bell both show the state, so both read it again.
 */
export const useSetTaskMuteState = () => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const { activeOrganizationId: organizationId, id: userId } =
    useAuthenticatedUser();
  return useMutation({
    mutationFn: async ({ muteState, taskId, workspaceId }: TaskMute) =>
      await invokeCapability("tasks.mute-state.update", async (request) => {
        const task = api.tasks({
          workspaceId: toSafeId<"workspace">(workspaceId),
        })({ taskId: toSafeId<"entity">(taskId) });
        return unwrapApiResponse(
          await task["mute-state"].patch({ muteState }, request),
        );
      }),
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useSetTaskMuteState:failure",
        scope: { type: "handler", handlerId: "useSetTaskMuteState:failure" },
      });
      notifyUserError(error, t("notifications.mute.failed"));
    },
    // Also after a failure: the answer may be lost and the change kept.
    onSettled: async (_data, _error, { taskId, workspaceId }) => {
      await Promise.all([
        queryClient.invalidateQueries({
          queryKey: taskKeys.comments(workspaceId, taskId),
        }),
        refetchFirstNotificationsPage({ organizationId, queryClient, userId }),
      ]);
    },
  });
};
