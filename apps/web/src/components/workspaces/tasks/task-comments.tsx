import { useState } from "react";

import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import { commentParts } from "@stll/api-contract/comments";
import type { CommentContent } from "@stll/api-contract/comments";
import { NOTIFICATION_MUTE_STATE } from "@stll/api-contract/notifications";
import type { NotificationMuteState } from "@stll/api-contract/notifications";
import { Button } from "@stll/ui/button";
import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";
import { Heading } from "@stll/ui/heading";
import { BellIcon, BellOffIcon } from "@stll/ui/icons";
import { ReviewCommentCard } from "@stll/ui/review-comment-card";
import { cn } from "@stll/ui/utils";

import { CommentBox } from "@/components/comments/comment-box";
import type { CommentPeople } from "@/components/comments/people-list";
import { DeleteCommentConfirm } from "@/components/delete-comment-confirm";
import { useInspectorCommandStore } from "@/components/inspector/inspector-command-store";
import {
  QueryViewFeedback,
  SettledQueryViewFeedback,
} from "@/components/query-view-feedback";
import { ReferenceChip } from "@/components/references/reference-chip";
import { usePermissions } from "@/hooks/use-permissions";
import { useRelativeTime } from "@/i18n/formatting-context";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { taskMuteStateOptions } from "@/lib/notifications/notification-queries";
import { useSetTaskMuteState } from "@/lib/notifications/task-mute";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";
import {
  useCreateTaskComment,
  useDeleteTaskComment,
  useUpdateTaskComment,
} from "@/lib/workspaces/mutations/task-comments";
import {
  taskCommentsOptions,
  taskPeopleOptions,
} from "@/lib/workspaces/queries/task-comments";
import type { TaskComment } from "@/lib/workspaces/queries/task-comments";

type TaskCommentsProps = { workspaceId: string; taskId: string };

/** What people say about a task, oldest first, with the box to answer in. */
export const TaskComments = ({ workspaceId, taskId }: TaskCommentsProps) => {
  const t = useTranslations();
  const canComment = usePermissions({ comment: ["create"] });
  const { activeOrganizationId, id: userId } = useAuthenticatedUser();
  const viewer = { organizationId: activeOrganizationId, userId };
  const comments = useInfiniteQuery(
    taskCommentsOptions({ workspaceId, taskId, viewer }),
  );
  const view = queryView(comments);
  useQueryViewError(view, "TaskComments:query");
  const peopleView = queryView(
    useQuery({
      ...taskPeopleOptions({
        viewer,
        workspaceId,
      }),
      enabled: canComment,
    }),
  );
  useQueryViewError(peopleView, "TaskComments:people-query");
  const create = useCreateTaskComment({ workspaceId, taskId });
  const send = async (content: CommentContent) =>
    (
      await Result.tryPromise(async () => await create.mutateAsync(content))
    ).map(() => undefined);
  const shown =
    view.type === "items" ? view.items.pages.flatMap(({ items }) => items) : [];

  const { landed, landOn } = useCommentLanding({
    comments: shown,
    failed: comments.isError,
    hasNextPage: comments.hasNextPage,
    isFetching: comments.isFetching,
    loaded: view.type === "items",
    loadMore: () =>
      detached(comments.fetchNextPage(), "task-comments.landing-page"),
    taskId,
  });

  return (
    <section className="border-t px-4 py-3">
      <div className="mb-2 flex min-h-6 items-center justify-between gap-2">
        <Heading level={3} tone="muted" variant="note">
          {t("folio.comments.visibility")}
        </Heading>
        <TaskMute taskId={taskId} workspaceId={workspaceId} />
      </div>
      <QueryViewFeedback
        message={t("tasks.commentsLoadFailed")}
        onRetry={
          comments.isFetchNextPageError ? comments.fetchNextPage : undefined
        }
        view={view}
      />
      {shown.length > 0 && (
        <ul className="-mx-3 mb-2">
          {shown.map((comment) => (
            <li
              aria-current={landed === comment.id || undefined}
              className={cn("rounded-lg", landed === comment.id && "bg-accent")}
              key={comment.id}
              ref={landOn(comment.id)}
            >
              <TaskCommentRow
                comment={comment}
                people={peopleView}
                taskId={taskId}
                workspaceId={workspaceId}
              />
            </li>
          ))}
        </ul>
      )}
      {comments.hasNextPage && (
        <Button
          className="mb-2"
          loading={comments.isFetchingNextPage}
          onClick={() =>
            detached(comments.fetchNextPage(), "task-comments.next-page")
          }
          size="xs"
          variant="ghost"
        >
          {t("common.loadMore")}
        </Button>
      )}
      {canComment && (
        <CommentBox
          label={t("folio.comments.addPlaceholder")}
          onSubmit={send}
          people={peopleView}
          submitLabel={t("folio.comment")}
        />
      )}
    </section>
  );
};

/** The task's mute, once it is known. */
const TaskMute = ({ taskId, workspaceId }: TaskCommentsProps) => {
  const { activeOrganizationId: organizationId, id: userId } =
    useAuthenticatedUser();
  const view = queryView(
    useQuery(
      taskMuteStateOptions({ organizationId, taskId, userId, workspaceId }),
    ),
  );
  useQueryViewError(view, "TaskMute:query");
  return view.type === "items" ? (
    <TaskMuteButton
      muteState={view.items.muteState}
      taskId={taskId}
      workspaceId={workspaceId}
    />
  ) : (
    <SettledQueryViewFeedback layout="compact" view={view} />
  );
};

/** Silences the task for the reader alone, and says when it is silent. */
const TaskMuteButton = ({
  muteState,
  taskId,
  workspaceId,
}: TaskCommentsProps & { muteState: NotificationMuteState }) => {
  const t = useTranslations();
  const setMuteState = useSetTaskMuteState();
  const write = (next: NotificationMuteState) => () => {
    setMuteState.mutate({ muteState: next, taskId, workspaceId });
  };
  return muteState === NOTIFICATION_MUTE_STATE.muted ? (
    <Button
      aria-label={t("notifications.mute.unmute")}
      loading={setMuteState.isPending}
      onClick={write(NOTIFICATION_MUTE_STATE.unmuted)}
      size="xs"
      tooltip={t("notifications.mute.unmute")}
      variant="secondary"
    >
      <BellOffIcon />
      {t("notifications.mute.muted")}
    </Button>
  ) : (
    <Button
      aria-label={t("notifications.mute.mute")}
      loading={setMuteState.isPending}
      onClick={write(NOTIFICATION_MUTE_STATE.muted)}
      size="icon-xs"
      variant="ghost"
    >
      <BellIcon />
    </Button>
  );
};

type CommentLanding = {
  comments: readonly TaskComment[];
  /** The last read failed, so only its reader's retry reads on. */
  failed: boolean;
  hasNextPage: boolean;
  isFetching: boolean;
  /** The conversation was read, so a comment it lacks is on a later page. */
  loaded: boolean;
  loadMore: () => void;
  taskId: string;
};

/**
 * Opens the conversation at the comment a notification tells of: reads on
 * until it holds the comment, brings it into view and keeps it marked. A
 * comment that is in none of the pages was deleted, and the request ends. A
 * page that cannot be read stops the search until it is asked for again.
 */
const useCommentLanding = ({
  comments,
  failed,
  hasNextPage,
  isFetching,
  loaded,
  loadMore,
  taskId,
}: CommentLanding) => {
  const [landed, setLanded] = useState<string | null>(null);
  const request = useInspectorCommandStore(({ pendingCommentFocus }) =>
    pendingCommentFocus?.tabId === taskId ? pendingCommentFocus : null,
  );
  const clear = useInspectorCommandStore((state) => state.clearCommentFocus);
  const isShown = comments.some(({ id }) => id === request?.commentId);
  const seek = useLatestCallback(() => {
    if (request === null || isShown || !loaded || isFetching || failed) {
      return;
    }
    if (hasNextPage) {
      loadMore();
    } else {
      clear(request.sequence);
    }
  });
  useExternalSyncEffect(seek, [
    request,
    isShown,
    loaded,
    isFetching,
    failed,
    hasNextPage,
    seek,
  ]);
  const landOn = (commentId: string) =>
    request === null || request.commentId !== commentId
      ? undefined
      : (row: HTMLLIElement | null) => {
          if (row === null) {
            return;
          }
          row.scrollIntoView({ block: "center" });
          setLanded(commentId);
          clear(request.sequence);
        };
  return { landed, landOn };
};

const TaskCommentRow = ({
  comment,
  people,
  taskId,
  workspaceId,
}: TaskCommentsProps & {
  comment: TaskComment;
  people: CommentPeople;
}) => {
  const t = useTranslations();
  const relativeTime = useRelativeTime();
  const [state, setState] = useState<"shown" | "editing" | "deleting">("shown");
  const update = useUpdateTaskComment({ workspaceId, taskId });
  const remove = useDeleteTaskComment({ workspaceId, taskId });
  const time = relativeTime(comment.createdAt);
  const save = async (content: CommentContent) => {
    const saved = await update({ commentId: comment.id, content });
    if (Result.isOk(saved)) {
      setState("shown");
    }
    return saved;
  };
  const confirmDelete = async () => {
    await remove(comment.id);
    return "done" as const;
  };

  if (state === "editing") {
    return (
      <div className="px-3 py-2">
        <CommentBox
          initial={{ body: comment.body, mentions: comment.mentions }}
          label={t("legalReader.annotations.editComment")}
          onCancel={() => setState("shown")}
          onSubmit={save}
          people={people}
          submitLabel={t("common.save")}
        />
      </div>
    );
  }
  return (
    <>
      <ReviewCommentCard
        author={{
          deleted: comment.authorId === null,
          image: comment.authorImage,
          name: comment.authorName ?? t("avt.history.formerMember"),
        }}
        body={
          <span className="leading-5 whitespace-pre-wrap">
            {commentParts(comment).map((part) =>
              part.type === "person" ? (
                <ReferenceChip
                  interactive={false}
                  key={part.start}
                  reference={{
                    type: "user",
                    userId: part.userId,
                    label: part.name,
                  }}
                />
              ) : (
                part.text
              ),
            )}
          </span>
        }
        canDelete={comment.mine}
        deleteLabel={t("common.deleteComment")}
        editLabel={t("legalReader.annotations.editComment")}
        formattedTime={
          comment.editedAt === null ? time : `${time} · ${t("common.edited")}`
        }
        onDelete={() => setState("deleting")}
        onEdit={comment.mine ? () => setState("editing") : undefined}
        timestamp={comment.createdAt}
      />
      <DeleteCommentConfirm
        failureFallback={t("tasks.commentDeleteFailed")}
        onConfirm={confirmDelete}
        onOpenChange={(open) => setState(open ? "deleting" : "shown")}
        open={state === "deleting"}
      />
    </>
  );
};
