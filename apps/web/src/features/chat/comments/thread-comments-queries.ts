import { queryOptions, useQueryClient } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { RESOURCE_TYPE } from "@stll/api-contract";
import type { CommentContent } from "@stll/api-contract/comments";
import { pushEach } from "@stll/collections";

import { chatKeys } from "@/features/chat/chat-query-contract";
import { useAnalytics } from "@/lib/analytics/provider";
import { api } from "@/lib/api";
import { invokeAppOnlyWrite } from "@/lib/capabilities/capability-request";
import { shouldRetryAPIRequest, unwrapApiResponse } from "@/lib/errors/api";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useIdempotentMutation } from "@/lib/idempotency/use-idempotent-mutation";
import type { IdempotentRequest } from "@/lib/idempotency/use-idempotent-submit";
import { toSafeId } from "@/lib/safe-id";
import type { SafeId } from "@/lib/safe-id";
import {
  resourceMutation,
  useResourceMutation,
} from "@/lib/workspace-realtime";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

/**
 * What people say to each other about a chat's messages. A read of its own:
 * the transcript, and so everything sent to a model, never holds a comment.
 */

type ThreadReader = {
  activeOrganizationId: string;
  threadId: string;
  userId: string;
};

const threadRoutes = (threadId: string) =>
  api.chat.threads({ threadId: toSafeId<"chatThread">(threadId) });

const readCommentPage = async (
  threadId: string,
  cursor: SafeId<"comment"> | null,
  signal: AbortSignal,
) =>
  unwrapApiResponse(
    await api.chat
      .threads({ threadId: toSafeId<"chatThread">(threadId) })
      .comments.get({
        query: cursor === null ? {} : { cursor },
        fetch: { signal },
      }),
  );

export type ThreadComment = Awaited<
  ReturnType<typeof readCommentPage>
>["items"][number];

/** Every comment of the thread: each stands at its message, not in a list. */
const readThreadComments = async (
  threadId: string,
  signal: AbortSignal,
): Promise<ThreadComment[]> => {
  const comments: ThreadComment[] = [];
  let cursor: SafeId<"comment"> | null = null;
  do {
    const page: Awaited<ReturnType<typeof readCommentPage>> =
      await readCommentPage(threadId, cursor, signal);
    pushEach(comments, page.items);
    cursor =
      page.nextCursor === null ? null : toSafeId<"comment">(page.nextCursor);
  } while (cursor !== null);
  return comments;
};

export const threadCommentsOptions = ({
  activeOrganizationId,
  threadId,
  userId,
}: ThreadReader) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: chatKeys.comments(activeOrganizationId, userId, threadId),
      retry: shouldRetryAPIRequest,
      queryFn: async ({ signal }) => await readThreadComments(threadId, signal),
    }),
    // Also read again on the user stream's `CHAT_COMMENTS`, for what others
    // write.
    {
      resources: [RESOURCE_TYPE.CHAT_THREAD],
      scope: { type: "organization", organizationId: activeOrganizationId },
    },
  );

/** Whom a comment in the chat can name, and who of them can open it now. */
export const threadPeopleOptions = ({
  activeOrganizationId,
  threadId,
  userId,
}: ThreadReader) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: chatKeys.commentPeople(activeOrganizationId, userId, threadId),
      retry: shouldRetryAPIRequest,
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await threadRoutes(threadId).people.get({ fetch: { signal } }),
        ),
    }),
    // Who can open the chat changes with its shares.
    {
      resources: [RESOURCE_TYPE.CHAT_THREAD, RESOURCE_TYPE.USER],
      scope: { type: "organization", organizationId: activeOrganizationId },
    },
  );

const written = ({ body, mentions }: CommentContent) => ({
  body,
  mentions: mentions.map(({ end, start, userId }) => ({
    end,
    start,
    userId: toSafeId<"user">(userId),
  })),
});

type NewThreadComment = {
  content: CommentContent;
  messageId: string;
  /** Those named whom the same write shares the chat with. */
  shareWith: readonly string[];
};

type ThreadCommentEdit = {
  commentId: SafeId<"comment">;
  content: CommentContent;
};

/**
 * Comment on a message of the chat. With `shareWith` the chat, the comment and
 * its mentions are written together, or nothing is.
 */
export const useCreateThreadComment = (threadId: string) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const queryClient = useQueryClient();
  const create = resourceMutation({
    mutation: "createThreadComment",
    queryClient,
    scope: { type: "organization" },
    mutationFn: async (
      { content, messageId, shareWith }: NewThreadComment,
      replay: IdempotentRequest,
    ) =>
      await invokeAppOnlyWrite("chat.threads.comments.create", async () =>
        unwrapApiResponse(
          shareWith.length === 0
            ? await threadRoutes(threadId)
                .messages({ messageId: toSafeId<"chatMessage">(messageId) })
                .comments.post(written(content), {
                  headers: {
                    "Idempotency-Key": replay.headers["Idempotency-Key"],
                  },
                })
            : await threadRoutes(threadId)
                .shares.messages({
                  messageId: toSafeId<"chatMessage">(messageId),
                })
                .comments.post(
                  {
                    ...written(content),
                    shareWith: shareWith.map((id) => toSafeId<"user">(id)),
                  },
                  {
                    headers: {
                      "Idempotency-Key": replay.headers["Idempotency-Key"],
                    },
                  },
                ),
        ),
      ),
  });
  return useIdempotentMutation({
    mutationFn: async (comment: NewThreadComment, replay) =>
      await create(comment, replay),
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useCreateThreadComment:failure",
        scope: { type: "handler", handlerId: "useCreateThreadComment:failure" },
      });
      notifyUserError(error, t("tasks.commentSaveFailed"));
    },
  });
};

export const useUpdateThreadComment = (threadId: string) => {
  const t = useTranslations();
  const analytics = useAnalytics();
  const { mutateAsync } = useResourceMutation({
    resource: {
      mutation: "updateThreadComment",
      scope: { type: "organization" },
    },
    mutationFn: async ({ commentId, content }: ThreadCommentEdit) =>
      await invokeAppOnlyWrite("chat.threads.comments.update", async () =>
        unwrapApiResponse(
          await threadRoutes(threadId)
            .comments({ commentId })
            .patch(written(content)),
        ),
      ),
    onError: (error) => {
      analytics.captureError(error, {
        fingerprintKey: "useUpdateThreadComment:failure",
        scope: { type: "handler", handlerId: "useUpdateThreadComment:failure" },
      });
      notifyUserError(error, t("tasks.commentSaveFailed"));
    },
  });
  return async (edit: ThreadCommentEdit): Promise<Result<void, unknown>> =>
    (await Result.tryPromise(async () => await mutateAsync(edit))).map(
      () => undefined,
    );
};

/** The confirm dialog names a failure, so this leaves the error to it. */
export const useDeleteThreadComment = (threadId: string) => {
  const { mutateAsync } = useResourceMutation({
    resource: {
      mutation: "deleteThreadComment",
      scope: { type: "organization" },
    },
    mutationFn: async (commentId: SafeId<"comment">) =>
      await invokeAppOnlyWrite("chat.threads.comments.delete", async () =>
        unwrapApiResponse(
          await threadRoutes(threadId).comments({ commentId }).delete(),
        ),
      ),
  });
  return async (commentId: SafeId<"comment">) => await mutateAsync(commentId);
};
