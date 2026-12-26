import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import {
  type CommentMentionIntent,
  desktopEditSessions,
  folioCollabRooms,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import { resourceIdSchema, userIdSchema } from "@/api/lib/custom-schema";
import {
  lockDesktopEditSession,
  withAggregateRowQuery,
} from "@/api/lib/db/aggregate-lock";
import { readMentionablePeople } from "@/api/lib/entities/comments/people";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import { oweWork } from "@/api/lib/idempotency/owed-work";
import { LIMITS } from "@/api/lib/limits";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";

/** The highest `w:id` a comment may carry: a signed 32-bit integer. */
const COMMENT_ID_MAX = 2_147_483_647;

/** Who a comment written in an open editor names, as its author sends it. */
export const documentCommentMentionsBody = v.strictObject({
  /** What the document is being edited in. */
  holder: v.variant("type", [
    v.strictObject({
      type: v.literal("session"),
      sessionId: resourceIdSchema("desktopEditSession"),
    }),
    v.strictObject({
      type: v.literal("room"),
      roomId: resourceIdSchema("folioCollabRoom"),
    }),
  ]),
  commentId: v.pipe(
    v.number(),
    v.integer(),
    v.minValue(0),
    v.maxValue(COMMENT_ID_MAX),
  ),
  mentions: v.pipe(
    v.array(
      v.strictObject({
        userId: userIdSchema,
        label: v.pipe(
          v.string(),
          v.startsWith("@"),
          v.minLength(2),
          v.maxLength(LIMITS.mentionLabelMaxLength),
        ),
      }),
    ),
    v.minLength(1),
    v.maxLength(LIMITS.mentionTargetsMax),
  ),
});

type DocumentCommentMentions = v.InferOutput<
  typeof documentCommentMentionsBody
>;

/**
 * The people a document's comments name, with what one more comment adds. A
 * number names one comment at a time, so what an undone comment left under it
 * goes, and the oldest go first where a document holds too many.
 */
export const withIntents = (
  held: readonly CommentMentionIntent[] | null,
  added: readonly CommentMentionIntent[],
): CommentMentionIntent[] => {
  const written = new Set(added.map(({ commentId }) => commentId));
  const kept =
    held === null
      ? added
      : [...held.filter(({ commentId }) => !written.has(commentId)), ...added];
  return kept.slice(-LIMITS.documentCommentMentionsMax);
};

type StoredVersion = {
  entityId: SafeId<"entity">;
  propertyId: SafeId<"property">;
  versionId: SafeId<"entityVersion">;
  workspaceId: SafeId<"workspace">;
  organizationId: SafeId<"organization">;
  /** The shared edit the version was saved from, which goes on after it. */
  roomId: SafeId<"folioCollabRoom"> | null;
};

type OweDocumentCommentMentionsOptions = StoredVersion & {
  intents: readonly CommentMentionIntent[] | null;
  /** The row the work follows: the version, unless it already owes its own. */
  sourceId: string;
};

/** Records whom to tell once a version is stored; false when nobody. */
export const oweDocumentCommentMentions = async (
  tx: Pick<Transaction, "insert">,
  {
    intents,
    organizationId,
    sourceId,
    ...version
  }: OweDocumentCommentMentionsOptions,
): Promise<boolean> => {
  if (intents === null || intents.length === 0) {
    return false;
  }
  await oweWork(tx, {
    kind: "document_comment_mention",
    sourceId,
    organizationId,
    payload: { ...version, mentions: [...intents] },
  });
  return true;
};

const holderGone = () =>
  Result.err(
    new HandlerError({
      status: 409,
      code: "comment_mention_document_closed",
      message: "The document is no longer open for this comment",
    }),
  );

type RecordOptions = DocumentCommentMentions & {
  organizationId: SafeId<"organization">;
  tx: Transaction;
  userId: SafeId<"user">;
  workspaceId: SafeId<"workspace">;
};

/**
 * Keeps whom a comment names with the draft that holds the comment. Nobody is
 * told here: the version that stores the comment owes that. A version stored
 * while this was on its way may hold the comment already, so it is looked at
 * again; the answer is the work to start, if any.
 */
export const recordDocumentCommentMentions = async ({
  commentId,
  holder,
  mentions,
  organizationId,
  tx,
  userId,
  workspaceId,
}: RecordOptions): Promise<
  Result<{ owedSourceId: string | null }, HandlerError>
> => {
  // audit: skip - a wish kept with an unsaved draft; the version that stores the comment is audited.
  const named = new Map(
    mentions
      .filter((mention) => mention.userId !== userId)
      .map((mention) => [mention.userId, mention.label]),
  );
  const { people } = await readMentionablePeople(tx, {
    organizationId,
    userIds: [...named.keys()],
    viewerId: userId,
    workspaceId,
  });
  if (people.length !== named.size) {
    return Result.err(
      new HandlerError({
        status: 400,
        code: "comment_mention_no_access",
        message: "A mentioned person cannot open this matter",
      }),
    );
  }
  const added = [...named].map(([mentioned, label]) => ({
    authorId: userId,
    commentId,
    label,
    userId: brandPersistedUserId(mentioned),
  }));
  const late = async (version: Omit<StoredVersion, "organizationId">) => {
    const sourceId = Bun.randomUUIDv7();
    const owed = await oweDocumentCommentMentions(tx, {
      ...version,
      intents: added,
      organizationId,
      sourceId,
    });
    return Result.ok({ owedSourceId: owed ? sourceId : null });
  };

  switch (holder.type) {
    case "session": {
      const own = and(
        eq(desktopEditSessions.id, holder.sessionId),
        eq(desktopEditSessions.workspaceId, workspaceId),
        eq(desktopEditSessions.createdBy, userId),
        eq(desktopEditSessions.fileType, "docx"),
      );
      const session = await lockDesktopEditSession(tx, own);
      if (session === undefined) {
        return holderGone();
      }
      if (session.status === "finalized" && session.finalizedVersionId) {
        return await late({
          entityId: session.entityId,
          propertyId: session.propertyId,
          versionId: session.finalizedVersionId,
          workspaceId,
          roomId: null,
        });
      }
      if (session.status !== "open") {
        return holderGone();
      }
      await tx
        .update(desktopEditSessions)
        .set({
          commentMentionIntents: withIntents(
            session.commentMentionIntents,
            added,
          ),
        })
        .where(own);
      return Result.ok({ owedSourceId: null });
    }
    case "room": {
      const { rows } = await withAggregateRowQuery({
        aggregate: "folioCollabRoom",
        id: { id: holder.roomId, workspaceId },
        tx,
        mode: "update",
        select: (lockTx) =>
          lockTx
            .select({
              id: folioCollabRooms.id,
              workspaceId: folioCollabRooms.workspaceId,
              entityId: folioCollabRooms.entityId,
              propertyId: folioCollabRooms.propertyId,
              baseVersionId: folioCollabRooms.baseVersionId,
              commentMentionIntents: folioCollabRooms.commentMentionIntents,
            })
            .from(folioCollabRooms),
      });
      const room = rows.at(0);
      if (room === undefined) {
        return holderGone();
      }
      await tx
        .update(folioCollabRooms)
        .set({
          commentMentionIntents: withIntents(room.commentMentionIntents, added),
        })
        .where(
          and(
            eq(folioCollabRooms.id, holder.roomId),
            eq(folioCollabRooms.workspaceId, workspaceId),
          ),
        );
      return await late({
        entityId: room.entityId,
        propertyId: room.propertyId,
        versionId: room.baseVersionId,
        workspaceId,
        roomId: holder.roomId,
      });
    }
    default:
      holder satisfies never;
      return panic("Unhandled holder of a document's comments");
  }
};

type SettleRoomIntentsOptions = {
  commentIds: readonly number[];
  roomId: SafeId<"folioCollabRoom">;
  workspaceId: SafeId<"workspace">;
};

/** Takes comments a stored version holds out of what their room still waits on. */
export const settleRoomIntents = async (
  db: Pick<Transaction, "update">,
  { commentIds, roomId, workspaceId }: SettleRoomIntentsOptions,
): Promise<void> => {
  if (commentIds.length === 0) {
    return;
  }
  // audit: skip - bookkeeping of what was told; the version that stored the comments is audited.
  await db
    .update(folioCollabRooms)
    .set({
      commentMentionIntents: sql`(
        SELECT jsonb_agg(intent)
        FROM jsonb_array_elements(${folioCollabRooms.commentMentionIntents}) intent
        WHERE NOT (${JSON.stringify(commentIds)}::text::jsonb @> (intent -> 'commentId'))
      )`,
    })
    .where(
      and(
        eq(folioCollabRooms.id, roomId),
        eq(folioCollabRooms.workspaceId, workspaceId),
      ),
    );
};
