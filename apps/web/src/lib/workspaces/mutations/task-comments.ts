import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import type { CommentContent } from "@stll/api-contract/comments";

import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import { toSafeId } from "@/lib/safe-id";
import type { SafeId } from "@/lib/safe-id";
import { taskKeys } from "@/lib/workspaces/queries/tasks.logic";

type TaskRef = { workspaceId: string; taskId: string };

const written = ({ body, mentions }: CommentContent) => ({
  body,
  mentions: mentions.map(({ end, start, userId }) => ({
    end,
    start,
    userId: toSafeId<"user">(userId),
  })),
});

const useRefreshComments = ({ workspaceId, taskId }: TaskRef) => {
  const queryClient = useQueryClient();
  return async () =>
    await queryClient.invalidateQueries({
      queryKey: taskKeys.comments(workspaceId, taskId),
    });
};

export const useCreateTaskComment = (task: TaskRef) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const refresh = useRefreshComments(task);
  return useIdempotentMutation({
    mutationFn: async (content: CommentContent, replay) =>
      await invokeCapability("tasks.comments.create", async (request) =>
        unwrapApiResponse(
          await api
            .tasks({ workspaceId: toSafeId<"workspace">(task.workspaceId) })({
              taskId: toSafeId<"entity">(task.taskId),
            })
            .comments.post(written(content), {
              ...request,
              headers: {
                "Idempotency-Key": replay.headers["Idempotency-Key"],
                ...request.headers,
              },
            }),
        ),
      ),
    onSuccess: refresh,
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useCreateTaskComment:failure",
        scope: { type: "handler", handlerId: "useCreateTaskComment:failure" },
      });
      notifyUserError(error, t("tasks.commentSaveFailed"));
    },
  });
};

type CommentEdit = { commentId: SafeId<"comment">; content: CommentContent };

export const useUpdateTaskComment = (task: TaskRef) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const refresh = useRefreshComments(task);
  const { mutateAsync } = useMutation({
    mutationFn: async ({ commentId, content }: CommentEdit) =>
      await invokeCapability("tasks.comments.update", async (request) =>
        unwrapApiResponse(
          await api
            .tasks({ workspaceId: toSafeId<"workspace">(task.workspaceId) })({
              taskId: toSafeId<"entity">(task.taskId),
            })
            .comments({ commentId })
            .patch(written(content), request),
        ),
      ),
    onSuccess: refresh,
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useUpdateTaskComment:failure",
        scope: { type: "handler", handlerId: "useUpdateTaskComment:failure" },
      });
      notifyUserError(error, t("tasks.commentSaveFailed"));
    },
  });
  return async (edit: CommentEdit): Promise<Result<void, unknown>> =>
    (await Result.tryPromise(async () => await mutateAsync(edit))).map(
      () => undefined,
    );
};

/** The confirm dialog names a failure, so this leaves the error to it. */
export const useDeleteTaskComment = (task: TaskRef) => {
  const refresh = useRefreshComments(task);
  const { mutateAsync } = useMutation({
    mutationFn: async (commentId: SafeId<"comment">) =>
      await invokeCapability("tasks.comments.delete", async (request) =>
        unwrapApiResponse(
          await api
            .tasks({ workspaceId: toSafeId<"workspace">(task.workspaceId) })({
              taskId: toSafeId<"entity">(task.taskId),
            })
            .comments({ commentId })
            .delete(undefined, request),
        ),
      ),
    onSuccess: refresh,
  });
  return mutateAsync;
};
