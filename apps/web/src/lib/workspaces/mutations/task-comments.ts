import { useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import type { CommentContent } from "@stll/api-contract/comments";

import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { invokeCapability } from "@/lib/capabilities/capability-request";
import { unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { toSafeId } from "@/lib/safe-id";
import type { SafeId } from "@/lib/safe-id";
import {
  resourceMutation,
  useResourceMutation,
} from "@/lib/workspace-realtime";

type TaskRef = { workspaceId: string; taskId: string };

/** The task as a resource write names it. */
type ChangedTask = { workspaceId: string; entityId: string };

const changed = ({ taskId, workspaceId }: TaskRef): ChangedTask => ({
  workspaceId,
  entityId: taskId,
});

const written = ({ body, mentions }: CommentContent) => ({
  body,
  mentions: mentions.map(({ end, start, userId }) => ({
    end,
    start,
    userId: toSafeId<"user">(userId),
  })),
});

export const useCreateTaskComment = (task: TaskRef) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const createComment = resourceMutation({
    mutation: "createTaskComment",
    queryClient,
    mutationFn: async (
      {
        content,
        entityId,
        workspaceId,
      }: ChangedTask & { content: CommentContent },
      replay: IdempotentRequest,
    ) =>
      await invokeCapability("tasks.comments.create", async (request) =>
        unwrapApiResponse(
          await api
            .tasks({ workspaceId: toSafeId<"workspace">(workspaceId) })({
              taskId: toSafeId<"entity">(entityId),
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
  });
  return useIdempotentMutation({
    mutationFn: async (content: CommentContent, replay) =>
      await createComment({ ...changed(task), content }, replay),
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
  const { mutateAsync } = useResourceMutation({
    resource: { mutation: "updateTaskComment" },
    mutationFn: async ({
      commentId,
      content,
      entityId,
      workspaceId,
    }: ChangedTask & CommentEdit) =>
      await invokeCapability("tasks.comments.update", async (request) =>
        unwrapApiResponse(
          await api
            .tasks({ workspaceId: toSafeId<"workspace">(workspaceId) })({
              taskId: toSafeId<"entity">(entityId),
            })
            .comments({ commentId })
            .patch(written(content), request),
        ),
      ),
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useUpdateTaskComment:failure",
        scope: { type: "handler", handlerId: "useUpdateTaskComment:failure" },
      });
      notifyUserError(error, t("tasks.commentSaveFailed"));
    },
  });
  return async (edit: CommentEdit): Promise<Result<void, unknown>> =>
    (
      await Result.tryPromise(
        async () => await mutateAsync({ ...changed(task), ...edit }),
      )
    ).map(() => undefined);
};

/** The confirm dialog names a failure, so this leaves the error to it. */
export const useDeleteTaskComment = (task: TaskRef) => {
  const { mutateAsync } = useResourceMutation({
    resource: { mutation: "deleteTaskComment" },
    mutationFn: async ({
      commentId,
      entityId,
      workspaceId,
    }: ChangedTask & { commentId: SafeId<"comment"> }) =>
      await invokeCapability("tasks.comments.delete", async (request) =>
        unwrapApiResponse(
          await api
            .tasks({ workspaceId: toSafeId<"workspace">(workspaceId) })({
              taskId: toSafeId<"entity">(entityId),
            })
            .comments({ commentId })
            .delete(undefined, request),
        ),
      ),
  });
  return async (commentId: SafeId<"comment">) =>
    await mutateAsync({ ...changed(task), commentId });
};
