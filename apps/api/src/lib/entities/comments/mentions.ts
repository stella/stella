import { Result } from "better-result";
import { eq } from "drizzle-orm";
import * as v from "valibot";

import { COMMENT_BODY_MAX_LENGTH } from "@stll/api-contract/comments";

import { commentMentions } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { userIdSchema } from "@/api/lib/custom-schema";
import type { OwedCommentMentions } from "@/api/lib/entities/comments/mention-work";
import { readMentionablePeople } from "@/api/lib/entities/comments/people";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { oweWork } from "@/api/lib/idempotency/owed-work";
import { LIMITS } from "@/api/lib/limits";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

const offsetSchema = v.pipe(
  v.number(),
  v.integer(),
  v.minValue(0),
  v.maxValue(COMMENT_BODY_MAX_LENGTH),
);

/** What a comment says and whom it names, as every comment write takes it. */
export const commentContentEntries = {
  body: v.pipe(
    v.string(),
    v.check((body) => body.trim() !== "", "Comment must not be empty"),
    v.maxLength(COMMENT_BODY_MAX_LENGTH),
  ),
  mentions: v.optional(
    v.pipe(
      v.array(
        v.strictObject({
          userId: userIdSchema,
          start: offsetSchema,
          end: offsetSchema,
        }),
      ),
      v.maxLength(LIMITS.mentionTargetsMax),
    ),
    [],
  ),
};

type CommentMentionInput = {
  userId: string;
  start: number;
  end: number;
};

type CommentContent = {
  body: string;
  mentions: readonly CommentMentionInput[];
};

/** Each range must be a written `@…` of the body, apart from the others. */
const rangesFit = ({ body, mentions }: CommentContent): boolean => {
  let free = 0;
  for (const { start, end } of mentions.toSorted((a, b) => a.start - b.start)) {
    if (start < free || end <= start + 1 || end > body.length) {
      return false;
    }
    if (body[start] !== "@") {
      return false;
    }
    free = end;
  }
  return true;
};

type ReplaceCommentMentionsOptions = CommentContent & {
  tx: Transaction;
  commentId: SafeId<"comment">;
  /** The matter of the comment; null for a comment in a chat thread. */
  workspaceId: SafeId<"workspace"> | null;
  /** Those of the newly named people this comment may name, asked now. */
  namable: (added: readonly string[]) => Promise<readonly string[]>;
  /** The refusal when it may not name one of them. */
  refusal: () => HandlerError;
};

/**
 * Replace the people a comment names, in the comment's own transaction, and
 * answer with those it did not name before. Each of them is checked here,
 * whatever the picker offered. Someone already named may have lost access
 * since: the author can still edit.
 */
export const replaceCommentMentions = async ({
  body,
  commentId,
  mentions,
  namable,
  refusal,
  tx,
  workspaceId,
}: ReplaceCommentMentionsOptions): Promise<
  Result<SafeId<"user">[], HandlerError>
> => {
  // audit: skip - the comment write that calls this records the comment event in the same transaction.
  if (!rangesFit({ body, mentions })) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "comment_mention_invalid",
        message: "A mention must cover its own @name in the comment",
      }),
    );
  }
  const named = [...new Set(mentions.map((mention) => mention.userId))];
  const before = await tx
    .delete(commentMentions)
    .where(eq(commentMentions.commentId, commentId))
    .returning({ userId: commentMentions.userId });
  const already = new Set(before.map((mention) => mention.userId));
  const added = named.filter((id) => !already.has(id));
  const allowed = new Set(await namable(added));
  if (added.some((id) => !allowed.has(id))) {
    return Result.err(refusal());
  }
  if (mentions.length > 0) {
    await tx.insert(commentMentions).values(
      mentions.map((mention) => ({
        ...mention,
        id: createSafeId<"commentMention">(),
        commentId,
        workspaceId,
      })),
    );
  }
  return Result.ok(added.map((id) => brandPersistedUserId(id)));
};

type WriteCommentMentionsOptions = CommentContent & {
  tx: Transaction;
  actorUserId: SafeId<"user">;
  commentId: SafeId<"comment">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

/**
 * {@link replaceCommentMentions} for a comment in a matter, recording in the
 * same transaction whom to tell: those it did not name before, each checked
 * against the matter's access rule.
 */
export const writeCommentMentions = async ({
  actorUserId,
  commentId,
  organizationId,
  tx,
  workspaceId,
  ...content
}: WriteCommentMentionsOptions): Promise<
  Result<OwedCommentMentions, HandlerError>
> => {
  const added = await replaceCommentMentions({
    ...content,
    commentId,
    namable: async (userIds) => {
      const { people } = await readMentionablePeople(tx, {
        organizationId,
        userIds,
        viewerId: actorUserId,
        workspaceId,
      });
      return people.map((person) => person.userId);
    },
    refusal: () =>
      new HandlerError({
        status: 400,
        code: "comment_mention_no_access",
        message: "A mentioned person cannot open this matter",
      }),
    tx,
    workspaceId,
  });
  if (Result.isError(added)) {
    return Result.err(added.error);
  }
  const told = added.value.filter((id) => id !== actorUserId);
  if (told.length === 0) {
    return Result.ok(null);
  }
  const writeId = Bun.randomUUIDv7();
  await oweWork(tx, {
    kind: "task_comment_mention",
    sourceId: writeId,
    organizationId,
    payload: { writeId, commentId, workspaceId, userIds: told },
  });
  return Result.ok({ writeId });
};
