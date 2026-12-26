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

type WriteCommentMentionsOptions = CommentContent & {
  tx: Transaction;
  actorUserId: SafeId<"user">;
  commentId: SafeId<"comment">;
  organizationId: SafeId<"organization">;
  workspaceId: SafeId<"workspace">;
};

/**
 * Replace the people a comment names, in the comment's own transaction, and
 * record there whom to tell: those it did not name before. Each of them is checked
 * against the matter's access rule here, whatever the picker offered. Someone
 * already named may have lost access since: the author can still edit.
 */
export const writeCommentMentions = async ({
  actorUserId,
  body,
  commentId,
  mentions,
  organizationId,
  tx,
  workspaceId,
}: WriteCommentMentionsOptions): Promise<
  Result<OwedCommentMentions, HandlerError>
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
  const { people } = await readMentionablePeople(tx, {
    organizationId,
    userIds: added,
    viewerId: actorUserId,
    workspaceId,
  });
  if (people.length !== added.length) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "comment_mention_no_access",
        message: "A mentioned person cannot open this matter",
      }),
    );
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
  const told = people
    .map((person) => brandPersistedUserId(person.userId))
    .filter((id) => id !== actorUserId);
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
