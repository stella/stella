import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Result } from "better-result";
import { useTranslations } from "use-intl";

import type { CommentContent } from "@stll/api-contract/comments";
import { Button } from "@stll/ui/button";
import { Heading } from "@stll/ui/heading";

import { CommentBox } from "@/components/comments/comment-box";
import { CommentRow } from "@/components/comments/comment-row";
import type { CommentPeople } from "@/components/comments/people-list";
import { QueryViewFeedback } from "@/components/query-view-feedback";
import { usePermissions } from "@/hooks/use-permissions";
import { useAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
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

  return (
    <section className="border-t px-4 py-3">
      <Heading className="mb-2" level={3} tone="muted" variant="note">
        {t("folio.comments.visibility")}
      </Heading>
      <QueryViewFeedback message={t("tasks.commentsLoadFailed")} view={view} />
      {shown.length > 0 && (
        <ul className="-mx-3 mb-2">
          {shown.map((comment) => (
            <li key={comment.id}>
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

const TaskCommentRow = ({
  comment,
  people,
  taskId,
  workspaceId,
}: TaskCommentsProps & {
  comment: TaskComment;
  people: CommentPeople;
}) => {
  const update = useUpdateTaskComment({ workspaceId, taskId });
  const remove = useDeleteTaskComment({ workspaceId, taskId });
  return (
    <CommentRow
      comment={comment}
      onDelete={async () => await remove(comment.id)}
      onSave={async (content) =>
        await update({ commentId: comment.id, content })
      }
      people={people}
    />
  );
};
