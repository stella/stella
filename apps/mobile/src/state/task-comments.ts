import type { Result } from "better-result";
import * as v from "valibot";

import { NOTIFICATION_MUTE_STATE } from "@stll/api-contract/notifications";
import type { NotificationMuteState } from "@stll/api-contract/notifications";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";
import { commentPersonEntries } from "@/state/comments";
import type { CommentPerson } from "@/state/comments";

const taskPeopleSchema = v.object({
  people: v.array(v.object(commentPersonEntries)),
});

const taskMuteSchema = v.object({
  muteState: v.picklist(Object.values(NOTIFICATION_MUTE_STATE)),
});

type TaskRef = { readonly matterId: string; readonly taskId: string };

const taskPath = ({ matterId, taskId }: TaskRef) =>
  `/v1/tasks/${encodeURIComponent(matterId)}/${encodeURIComponent(taskId)}` as const;

export const taskCommentsPath = (task: TaskRef) =>
  `${taskPath(task)}/comments` as const;
const mutePath = (task: TaskRef) => `${taskPath(task)}/mute-state` as const;

type TaskMuteTarget = TaskRef & {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
};

/** Whether the person silenced a task. */
export const readTaskMuteState = async ({
  fetch,
  source,
  ...task
}: TaskMuteTarget): Promise<Result<NotificationMuteState, ApiError>> =>
  Result.map(
    await requestApi({
      fetch,
      path: mutePath(task),
      schema: taskMuteSchema,
      source,
    }),
    ({ muteState }) => muteState,
  );

/** Silences a task for the person, or lets its news reach them again. */
export const setTaskMuteState = async (
  { fetch, source, ...task }: TaskMuteTarget,
  muteState: NotificationMuteState,
): Promise<Result<unknown, ApiError>> =>
  await requestApi({
    body: { muteState },
    fetch,
    method: "PATCH",
    path: mutePath(task),
    schema: taskMuteSchema,
    source,
  });

/** The people a comment in the matter can name. */
export const listTaskPeople = async ({
  fetch,
  matterId,
  source,
}: {
  readonly fetch: Fetch;
  readonly matterId: string;
  readonly source: AccessTokenSource;
}): Promise<Result<CommentPerson[], ApiError>> =>
  (
    await requestApi({
      fetch,
      path: `/v1/tasks/${encodeURIComponent(matterId)}/people`,
      schema: taskPeopleSchema,
      source,
    })
  ).map(({ people }) => people);
