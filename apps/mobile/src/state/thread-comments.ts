import type { Result } from "better-result";
import * as v from "valibot";

import type { CommentContent } from "@stll/api-contract/comments";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError, PutIntent } from "@/state/api-request";
import {
  commentPersonEntries,
  createComment,
  readComments,
  writtenCommentEntries,
} from "@/state/comments";

const threadCommentSchema = v.object({
  ...writtenCommentEntries,
  messageId: v.nullable(v.string()),
  /** Once that message is replaced: the last one kept before it. */
  afterMessageId: v.nullable(v.string()),
});
export type ThreadComment = v.InferOutput<typeof threadCommentSchema>;

const threadPeopleSchema = v.object({
  people: v.array(
    v.object({ ...commentPersonEntries, readsThread: v.boolean() }),
  ),
});
/** Whom a comment in the chat can name; `readsThread`: who can open it now. */
export type ThreadPerson = v.InferOutput<
  typeof threadPeopleSchema
>["people"][number];

type ThreadTarget = {
  readonly fetch: Fetch;
  readonly source: AccessTokenSource;
  readonly threadId: string;
};

const threadPath = (threadId: string) =>
  `/v1/chat/threads/${encodeURIComponent(threadId)}` as const;

export const threadCommentsPath = (threadId: string) =>
  `${threadPath(threadId)}/comments` as const;

/** What people said in the chat, oldest first, each with its message. */
export const readThreadComments = async ({
  threadId,
  ...at
}: ThreadTarget): Promise<Result<ThreadComment[], ApiError>> =>
  await readComments(
    { ...at, path: threadCommentsPath(threadId) },
    threadCommentSchema,
  );

export const listThreadPeople = async ({
  fetch,
  source,
  threadId,
}: ThreadTarget): Promise<Result<ThreadPerson[], ApiError>> =>
  (
    await requestApi({
      fetch,
      path: `${threadPath(threadId)}/people`,
      schema: threadPeopleSchema,
      source,
    })
  ).map(({ people }) => people);

type NewThreadComment = {
  content: CommentContent;
  intent: PutIntent;
  messageId: string;
  /** Those named whom the same write shares the chat with. */
  shareWith: readonly string[];
};

/** Comments on a message; with `shareWith` the chat, the comment and its
 *  mentions are written together, or nothing is. */
export const createThreadComment = async (
  { threadId, ...at }: ThreadTarget,
  { content, intent, messageId, shareWith }: NewThreadComment,
): Promise<Result<unknown, ApiError>> => {
  const message = `messages/${encodeURIComponent(messageId)}/comments` as const;
  return await createComment(
    at,
    shareWith.length === 0
      ? {
          body: { ...content },
          intent,
          path: `${threadPath(threadId)}/${message}`,
        }
      : {
          body: { ...content, shareWith: [...shareWith] },
          intent,
          path: `${threadPath(threadId)}/shares/${message}`,
        },
  );
};
