import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { RESOURCE_MUTATION_ID_HEADER } from "@stll/api-contract";
import { stellaToast } from "@stll/ui/toast";

import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import {
  APIError,
  isUnconfirmedWriteError,
  unwrapApiResponse,
} from "@/lib/errors/api";
import { readQueryResult } from "@/lib/errors/query-result";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { toSafeId } from "@/lib/safe-id";
import { resourceMutation } from "@/lib/workspace-realtime";
import { workspacesKeys } from "@/lib/workspaces/queries";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";
import { myWorkKeys } from "@/lib/workspaces/queries/my-work";
import { taskKeys } from "@/lib/workspaces/queries/tasks";
import { runWorkspaceMutation } from "@/lib/workspaces/workspace-mutation";

export const SUBTASK_OPERATION = "createSubtask";

/** Create an untitled task and open it in the inspector for naming. */
export const useCreateTask = (parent?: {
  taskId: string;
  key: readonly string[];
}) => {
  const parentId = parent?.taskId;
  const queryClient = useQueryClient();
  const analytics = useAnalytics();
  const t = useTranslations();

  const createTask = resourceMutation({
    mutation: "createTask",
    queryClient,
    mutationFn: async (
      { workspaceId }: { workspaceId: string },
      replayRequest: IdempotentRequest,
    ) =>
      readQueryResult(
        (
          await runWorkspaceMutation({
            client: queryClient,
            request: async (mutationId) => {
              const response = await api
                .tasks({ workspaceId: toSafeId<"workspace">(workspaceId) })
                .put(
                  {
                    name: "",
                    ...(parentId
                      ? { parentId: toSafeId<"entity">(parentId) }
                      : {}),
                  },
                  {
                    headers: {
                      ...replayRequest.headers,
                      [RESOURCE_MUTATION_ID_HEADER]: mutationId,
                    },
                  },
                );
              return unwrapApiResponse(response);
            },
            queryKeys: [],
          })
        ).mapError((error) =>
          error.cause instanceof Error ? error.cause : error,
        ),
      ),
  });
  return useIdempotentMutation({
    ...(parent
      ? { mutationKey: parent.key, idempotencyScope: SUBTASK_OPERATION }
      : {}),
    sharedSubmission: parent?.key,
    retry: (attempt, error) =>
      parent !== undefined && attempt === 0 && isUnconfirmedWriteError(error),
    mutationFn: async (workspaceId: string, replayRequest) =>
      await createTask({ workspaceId }, replayRequest),
    onSuccess: async (data, workspaceId) => {
      if (parentId) {
        await queryClient.invalidateQueries({
          queryKey: taskKeys.detail(workspaceId, parentId),
        });
      }
      stellaToast.add({
        title: t("success.taskCreated"),
        type: "success",
      });
      const tabs = useInspectorTabsStore.getState();
      if (parentId && (tabs.activeId !== parentId || tabs.minimized)) {
        return;
      }
      tabs.openTask({
        taskId: data.entityId,
        workspaceId,
        isNew: true,
      });
    },
    onError: async (error, workspaceId) => {
      if (parentId && isUnconfirmedWriteError(error)) {
        await queryClient.invalidateQueries(
          { queryKey: taskKeys.detail(workspaceId, parentId) },
          { cancelRefetch: false },
        );
      }
      analytics.captureError(error, {
        fingerprintKey: "useCreateTask:failure",
        scope: { type: "handler", handlerId: "useCreateTask:failure" },
      });
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
};

type TaskAssigneeVars = {
  taskId: string;
  userId: string;
};

type InvalidateTaskQueriesOptions = {
  queryClient: QueryClient;
  workspaceId: string;
  /** Every task that changed: one refresh covers a whole batch. */
  taskIds: readonly string[];
};

/** Refresh every task projection, including open Inspector details. */
export const invalidateTaskQueries = async ({
  queryClient,
  workspaceId,
  taskIds,
}: InvalidateTaskQueriesOptions) => {
  await Promise.all([
    ...taskIds.map(async (taskId) =>
      queryClient.invalidateQueries({
        queryKey: taskKeys.detail(workspaceId, taskId),
      }),
    ),
    queryClient.invalidateQueries({ queryKey: myWorkKeys.all }),
    invalidateChangedEntities({ queryClient, workspaceId, entityIds: taskIds }),
    queryClient.invalidateQueries({
      queryKey: workspacesKeys.overview(workspaceId),
    }),
  ]);
};

export const useLinkTask = (workspaceId: string, taskId: string) => {
  const queryClient = useQueryClient();
  const analytics = useAnalytics();
  const t = useTranslations();
  const linkTask = resourceMutation({
    mutation: "createTaskLink",
    queryClient,
    mutationFn: async (
      { targetId }: { workspaceId: string; entityId: string; targetId: string },
      replay: IdempotentRequest,
    ) =>
      await invokeCapability("tasks.entity-links.create", async (request) =>
        unwrapApiResponse(
          await api
            .tasks({ workspaceId: toSafeId<"workspace">(workspaceId) })
            .links.post(
              {
                sourceEntityId: toSafeId<"entity">(taskId),
                targetEntityId: toSafeId<"entity">(targetId),
              },
              {
                ...request,
                headers: {
                  "Idempotency-Key": replay.headers["Idempotency-Key"],
                  ...request.headers,
                },
              },
            ),
        ),
      ),
  });
  return useIdempotentMutation({
    mutationFn: async (targetId: string, request) =>
      await linkTask({ workspaceId, entityId: taskId, targetId }, request),
    onSuccess: async (_data, targetId) => {
      await invalidateTaskQueries({
        queryClient,
        workspaceId,
        taskIds: [taskId, targetId],
      });
    },
    onError: async (error, targetId) => {
      if (
        APIError.is(error) &&
        (error.status === 404 || error.status === 409)
      ) {
        await invalidateTaskQueries({
          queryClient,
          workspaceId,
          taskIds: [taskId, targetId],
        });
      }
      analytics.captureError(error, {
        fingerprintKey: "useLinkTask:failure",
        scope: { type: "handler", handlerId: "useLinkTask:failure" },
      });
      notifyUserError(error, t("tasks.linkFailed"));
    },
  });
};

/** Assign one member to a task, in the role tasks.assignees.add defaults to. */
export const useAddTaskAssignee = (workspaceId: string) => {
  const queryClient = useQueryClient();
  const analytics = useAnalytics();
  const t = useTranslations();

  return useMutation({
    mutationFn: async ({ taskId, userId }: TaskAssigneeVars) => {
      const response = await api
        .tasks({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .assignees.post({
          taskId: toSafeId<"entity">(taskId),
          userId: toSafeId<"user">(userId),
        });
      return unwrapApiResponse(response);
    },
    onSuccess: async (_data, { taskId }) => {
      await invalidateTaskQueries({
        queryClient,
        workspaceId,
        taskIds: [taskId],
      });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useAddTaskAssignee:failure",
        scope: { type: "handler", handlerId: "useAddTaskAssignee:failure" },
      });
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
};

/** Remove one member's assignment from a task. */
export const useRemoveTaskAssignee = (workspaceId: string) => {
  const queryClient = useQueryClient();
  const analytics = useAnalytics();
  const t = useTranslations();

  return useMutation({
    mutationFn: async ({ taskId, userId }: TaskAssigneeVars) => {
      const response = await api
        .tasks({ workspaceId: toSafeId<"workspace">(workspaceId) })
        .assignees.delete({
          taskId: toSafeId<"entity">(taskId),
          userId: toSafeId<"user">(userId),
        });
      return unwrapApiResponse(response);
    },
    onSuccess: async (_data, { taskId }) => {
      await invalidateTaskQueries({
        queryClient,
        workspaceId,
        taskIds: [taskId],
      });
    },
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useRemoveTaskAssignee:failure",
        scope: { type: "handler", handlerId: "useRemoveTaskAssignee:failure" },
      });
      notifyUserError(error, t("errors.actionFailed"));
    },
  });
};

type MoveTaskAssigneeVars = {
  workspaceId: string;
  taskId: string;
  fromUserId: string | null;
  toUserId: string | null;
};

/**
 * Reassign a task from one member to another in one atomic request (see
 * tasks.assignees-move): a kanban lane drag calls this once instead of
 * pairing useRemoveTaskAssignee and useAddTaskAssignee, so a failed add can
 * never leave the task with neither assignee. The caller settles it: a lane
 * drag may move several cards and refreshes and reports them once.
 */
export const moveTaskAssigneeRequest = async ({
  workspaceId,
  taskId,
  fromUserId,
  toUserId,
}: MoveTaskAssigneeVars) => {
  const response = await api
    .tasks({ workspaceId: toSafeId<"workspace">(workspaceId) })
    .assignees.move.post({
      taskId: toSafeId<"entity">(taskId),
      fromUserId: fromUserId === null ? null : toSafeId<"user">(fromUserId),
      toUserId: toUserId === null ? null : toSafeId<"user">(toUserId),
    });
  return unwrapApiResponse(response);
};
