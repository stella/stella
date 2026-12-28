import { Result } from "better-result";
import * as v from "valibot";

import type { CommentContent } from "@stll/api-contract/comments";
import { pushEach } from "@stll/collections";

import type { Fetch } from "@/connection/http";
import type { AccessTokenSource } from "@/connection/session";
import { requestApi } from "@/state/api-request";
import type { ApiError, CreatePostPath, PutIntent } from "@/state/api-request";

/** A comment as every place that shows people's comments reads it. */
export const writtenCommentEntries = {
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
};
export const writtenCommentSchema = v.object(writtenCommentEntries);
export type WrittenComment = v.InferOutput<typeof writtenCommentSchema>;

/** Whom a comment can name. */
export const commentPersonEntries = {
  userId: v.string(),
  name: v.string(),
  email: v.string(),
  image: v.nullish(v.string()),
};
const commentPersonSchema = v.object(commentPersonEntries);
export type CommentPerson = v.InferOutput<typeof commentPersonSchema>;

const storedCommentSchema = v.object({ id: v.string() });

/** Where a conversation's comments are kept on the signed-in server. */
export type CommentsSource = {
  readonly fetch: Fetch;
  readonly path: string;
  readonly source: AccessTokenSource;
};

/** A whole conversation, oldest first. */
export const readComments = async <
  TComment extends v.GenericSchema<unknown, WrittenComment>,
>(
  { fetch, path, source }: CommentsSource,
  comment: TComment,
): Promise<Result<v.InferOutput<TComment>[], ApiError>> =>
  await Result.gen(async function* () {
    const schema = v.object({
      items: v.array(comment),
      nextCursor: v.nullable(v.string()),
    });
    const comments: v.InferOutput<TComment>[] = [];
    let cursor: string | null = null;
    do {
      const query: string =
        cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
      const page: v.InferOutput<typeof schema> = yield* Result.await(
        requestApi({ fetch, path: `${path}${query}`, schema, source }),
      );
      pushEach(comments, page.items);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return Result.ok(comments);
  });

type NewComment = {
  body: Record<string, unknown> & CommentContent;
  intent: PutIntent;
  path: CreatePostPath;
};

/** Sends a new comment once, however often it is tried again. */
export const createComment = async (
  { fetch, source }: Omit<CommentsSource, "path">,
  { body, intent, path }: NewComment,
): Promise<Result<unknown, ApiError>> =>
  await requestApi({
    body,
    fetch,
    intent,
    method: "POST",
    path,
    schema: storedCommentSchema,
    source,
  });

export const updateComment = async (
  { fetch, path, source }: CommentsSource,
  { commentId, content }: { commentId: string; content: CommentContent },
): Promise<Result<unknown, ApiError>> =>
  await requestApi({
    body: content,
    fetch,
    method: "PATCH",
    path: `${path}/${encodeURIComponent(commentId)}`,
    schema: storedCommentSchema,
    source,
  });

export const deleteComment = async (
  { fetch, path, source }: CommentsSource,
  commentId: string,
): Promise<Result<unknown, ApiError>> =>
  await requestApi({
    fetch,
    method: "DELETE",
    path: `${path}/${encodeURIComponent(commentId)}`,
    schema: storedCommentSchema,
    source,
  });
