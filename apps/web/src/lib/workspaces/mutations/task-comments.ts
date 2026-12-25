import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import type { CommentContent } from "@stll/api-contract/comments";

import { useAnalytics } from "@/lib/analytics/provider";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import { toSafeId } from "@/lib/safe-id";
import type { SafeId } from "@/lib/safe-id";
import { taskCommentsEndpoint } from "@/lib/workspaces/queries/task-comments";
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
  const { mutateAsync } = useIdempotentMutation({
    mutationFn: async (content: CommentContent, request) =>
      unwrapApiResponse(
        await taskCommentsEndpoint(task).post(written(content), {
          headers: request.headers,
        }),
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
  return async (content: CommentContent): Promise<Result<void, unknown>> =>
    (await Result.tryPromise(async () => await mutateAsync(content))).map(
      () => undefined,
    );
};

type CommentEdit = { commentId: SafeId<"comment">; content: CommentContent };

export const useUpdateTaskComment = (task: TaskRef) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const refresh = useRefreshComments(task);
  const { mutateAsync } = useMutation({
    mutationFn: async ({ commentId, content }: CommentEdit) =>
      unwrapApiResponse(
        await taskCommentsEndpoint(task)({ commentId }).patch(written(content)),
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
      unwrapApiResponse(
        await taskCommentsEndpoint(task)({ commentId }).delete(),
      ),
    onSuccess: refresh,
  });
  return mutateAsync;
};
