import { Result } from "better-result";
import * as v from "valibot";

import type { CommentContent } from "@stll/api-contract/comments";
import { NOTIFICATION_MUTE_STATE } from "@stll/api-contract/notifications";
import type { NotificationMuteState } from "@stll/api-contract/notifications";
import { pushEach } from "@stll/collections";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError, PutIntent } from "@/state/api-request";

const taskCommentSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1)),
  authorId: v.nullable(v.string()),
  authorImage: v.nullish(v.string()),
  authorName: v.nullish(v.string()),
  body: v.string(),
  createdAt: v.string(),
  editedAt: v.nullable(v.string()),
  mentions: v.array(
    v.object({ userId: v.string(), start: v.number(), end: v.number() }),
  ),
  mine: v.boolean(),
});

const muteStateSchema = v.picklist(Object.values(NOTIFICATION_MUTE_STATE));

const taskCommentsPageSchema = v.object({
  items: v.array(taskCommentSchema),
  muteState: muteStateSchema,
  nextCursor: v.nullable(v.string()),
});

const taskPeopleSchema = v.object({
  people: v.array(
    v.object({
      userId: v.string(),
      name: v.string(),
      email: v.string(),
      image: v.nullish(v.string()),
    }),
  ),
});

const writtenCommentSchema = v.object({ id: v.string() });

export type TaskComment = v.InferOutput<typeof taskCommentSchema>;
export type TaskPerson = v.InferOutput<
  typeof taskPeopleSchema
>["people"][number];

export type TaskCommentsTarget = {
  readonly fetch: Fetch;
  readonly matterId: string;
  readonly source: AccessTokenSource;
  readonly taskId: string;
};

type TaskRef = Pick<TaskCommentsTarget, "matterId" | "taskId">;

const taskPath = ({ matterId, taskId }: TaskRef) =>
  `/v1/tasks/${encodeURIComponent(matterId)}/${encodeURIComponent(taskId)}` as const;

const commentsPath = (task: TaskRef) => `${taskPath(task)}/comments` as const;

export type TaskConversation = {
  readonly comments: readonly TaskComment[];
  /** Whether the reader silenced the task. */
  readonly muteState: NotificationMuteState;
};

/** A task's whole conversation, oldest first. */
export const readTaskComments = async ({
  fetch,
  source,
  ...task
}: TaskCommentsTarget): Promise<Result<TaskConversation, ApiError>> =>
  await Result.gen(async function* () {
    const comments: TaskComment[] = [];
    let cursor: string | null = null;
    let muteState: NotificationMuteState;
    do {
      const query: string =
        cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
      const page: v.InferOutput<typeof taskCommentsPageSchema> =
        yield* Result.await(
          requestApi({
            fetch,
            path: `${commentsPath(task)}${query}`,
            schema: taskCommentsPageSchema,
            source,
          }),
        );
      pushEach(comments, page.items);
      ({ muteState, nextCursor: cursor } = page);
    } while (cursor !== null);
    return Result.ok({ comments, muteState });
  });

/** Silences a task for the person, or lets its news reach them again. */
export const setTaskMuteState = async (
  { fetch, source, ...task }: TaskCommentsTarget,
  muteState: NotificationMuteState,
): Promise<Result<unknown, ApiError>> =>
  await requestApi({
    body: { muteState },
    fetch,
    method: "PATCH",
    path: `${taskPath(task)}/mute-state`,
    schema: v.object({ muteState: muteStateSchema }),
    source,
  });

/** The people a comment in the matter can name. */
export const listTaskPeople = async ({
  fetch,
  matterId,
  source,
}: Omit<TaskCommentsTarget, "taskId">): Promise<
  Result<TaskPerson[], ApiError>
> =>
  (
    await requestApi({
      fetch,
      path: `/v1/tasks/${encodeURIComponent(matterId)}/people`,
      schema: taskPeopleSchema,
      source,
    })
  ).map(({ people }) => people);

/** Sends a new comment once, however often it is tried again. */
export const createTaskComment = async (
  { fetch, source, ...task }: TaskCommentsTarget,
  { content, intent }: { content: CommentContent; intent: PutIntent },
): Promise<Result<unknown, ApiError>> =>
  await requestApi({
    body: { ...content },
    fetch,
    intent,
    method: "POST",
    path: commentsPath(task),
    schema: writtenCommentSchema,
    source,
  });

export const updateTaskComment = async (
  { fetch, source, ...task }: TaskCommentsTarget,
  { commentId, content }: { commentId: string; content: CommentContent },
): Promise<Result<unknown, ApiError>> =>
  await requestApi({
    body: content,
    fetch,
    method: "PATCH",
    path: `${commentsPath(task)}/${encodeURIComponent(commentId)}`,
    schema: writtenCommentSchema,
    source,
  });

export const deleteTaskComment = async (
  { fetch, source, ...task }: TaskCommentsTarget,
  commentId: string,
): Promise<Result<unknown, ApiError>> =>
  await requestApi({
    fetch,
    method: "DELETE",
    path: `${commentsPath(task)}/${encodeURIComponent(commentId)}`,
    schema: writtenCommentSchema,
    source,
  });
