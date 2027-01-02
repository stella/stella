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

type NewTask = {
  workspaceId: string;
  name: string;
  /** Omitted, a subtask takes its parent's status. */
  status?: string | undefined;
  parentId?: string | undefined;
};

/** The one request that creates a task; the matter's task lists refresh with it. */
const useCreateTaskRequest = () => {
  const queryClient = useQueryClient();
  return resourceMutation({
    mutation: "createTask",
    queryClient,
    mutationFn: async (
      { workspaceId, name, status, parentId }: NewTask,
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
                    name,
                    ...(status === undefined ? {} : { status }),
                    ...(parentId === undefined
                      ? {}
                      : { parentId: toSafeId<"entity">(parentId) }),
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
};

const useReportCreateFailure = () => {
  const analytics = useAnalytics();
  const t = useTranslations();
  return (error: Error) => {
    analytics.captureError(error, {
      fingerprintKey: "useCreateTask:failure",
      scope: { type: "handler", handlerId: "useCreateTask:failure" },
    });
    notifyUserError(error, t("errors.actionFailed"));
  };
};

/**
 * Create an untitled task and open it in the inspector for naming. For menus,
 * which have no list to type the name into; a list uses `TaskQuickAdd`.
 */
export const useCreateTask = () => {
  const t = useTranslations();
  const reportFailure = useReportCreateFailure();
  const createTask = useCreateTaskRequest();
  return useIdempotentMutation({
    mutationFn: async (workspaceId: string, replayRequest) =>
      await createTask({ workspaceId, name: "" }, replayRequest),
    onSuccess: (data, workspaceId) => {
      stellaToast.add({
        title: t("success.taskCreated"),
        type: "success",
      });
      useInspectorTabsStore.getState().openTask({
        taskId: data.entityId,
        workspaceId,
        isNew: true,
      });
    },
    onError: reportFailure,
  });
};

/**
 * Create a task whose name is already typed. `draftId` names the typed line:
 * sending the same line again repeats its request, while two lines with the
 * same words are two tasks.
 */
export const useCreateNamedTask = () => {
  const reportFailure = useReportCreateFailure();
  const createTask = useCreateTaskRequest();
  return useIdempotentMutation({
    idempotencyScope: "createNamedTask",
    retry: (attempt, error) => attempt === 0 && isUnconfirmedWriteError(error),
    mutationFn: async (
      { draftId: _draftId, ...task }: NewTask & { draftId: string },
      replayRequest,
    ) => await createTask(task, replayRequest),
    onError: reportFailure,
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
