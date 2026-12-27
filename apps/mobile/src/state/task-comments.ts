import type { Result } from "better-result";
import * as v from "valibot";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError } from "@/state/api-request";
import { commentPersonEntries } from "@/state/comments";
import type { CommentPerson } from "@/state/comments";

const taskPeopleSchema = v.object({
  people: v.array(v.object(commentPersonEntries)),
});

export const taskCommentsPath = ({
  matterId,
  taskId,
}: {
  matterId: string;
  taskId: string;
}) =>
  `/v1/tasks/${encodeURIComponent(matterId)}/${encodeURIComponent(taskId)}/comments` as const;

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
