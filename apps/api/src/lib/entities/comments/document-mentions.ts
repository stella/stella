import { panic, Result } from "better-result";
import { and, eq, sql } from "drizzle-orm";
import * as v from "valibot";

import { mentionLabel } from "@stll/api-contract/comment-draft";
import { documentAuthorName } from "@stll/api-contract/document-comment";

import { member, user } from "@/api/db/auth-schema";
import {
  type CommentMentionIntent,
  desktopEditSessions,
  folioCollabRooms,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { createSafeId } from "@/api/lib/branded-types";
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
  userIds: v.pipe(
    v.array(userIdSchema),
    v.minLength(1),
    v.maxLength(LIMITS.mentionTargetsMax),
  ),
});

type DocumentCommentMentions = v.InferOutput<
  typeof documentCommentMentionsBody
>;

/**
 * The people a document's comments name, with what one more comment adds. One
 * author's number names one comment at a time, so what their undone comment
 * left under it goes, and the oldest go first where a document holds too many.
 */
export const withIntents = (
  held: readonly CommentMentionIntent[] | null,
  added: readonly CommentMentionIntent[],
): CommentMentionIntent[] => {
  const kept =
    held === null
      ? []
      : held.filter(
          (intent) =>
            !added.some(
              ({ authorId, commentId }) =>
                authorId === intent.authorId && commentId === intent.commentId,
            ),
        );
  return [...kept, ...added].slice(-LIMITS.documentCommentMentionsMax);
};

type StoredVersion = {
  entityId: SafeId<"entity">;
  propertyId: SafeId<"property">;
  versionId: SafeId<"entityVersion">;
  /** The version the edit started from: its comments were there before. */
  startedFromVersionId: SafeId<"entityVersion">;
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

type AuthorOptions = {
  organizationId: SafeId<"organization">;
  userId: SafeId<"user">;
};

/** The name the web app writes this member's comments under. */
const readAuthorName = async (
  tx: Pick<Transaction, "select">,
  { organizationId, userId }: AuthorOptions,
) => {
  const [author] = await tx
    .select({ name: user.name, preferredName: user.preferredName })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(
      and(eq(member.organizationId, organizationId), eq(member.userId, userId)),
    )
    .limit(1);
  return documentAuthorName(
    author ?? panic("The caller's membership is missing"),
  );
};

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
 * again; the answer is the work to start, if any. What a name must look like
 * in the comment is decided here, from the person picked.
 */
export const recordDocumentCommentMentions = async ({
  commentId,
  holder,
  organizationId,
  tx,
  userId,
  userIds,
  workspaceId,
}: RecordOptions): Promise<
  Result<{ owedSourceId: string | null }, HandlerError>
> => {
  // audit: skip - a wish kept with an unsaved draft; the version that stores the comment is audited.
  const named = new Set(userIds.filter((id) => id !== userId));
  const { people } = await readMentionablePeople(tx, {
    organizationId,
    userIds: [...named],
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
  const intents = (writtenAs: string | null): CommentMentionIntent[] =>
    people.map((person) => ({
      id: createSafeId<"documentCommentMention">(),
      authorId: userId,
      commentId,
      label: mentionLabel(person.name),
      userId: brandPersistedUserId(person.userId),
      writtenAs,
    }));
  const late = async (
    version: Omit<StoredVersion, "organizationId">,
    added: readonly CommentMentionIntent[],
  ) => {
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
        return await late(
          {
            entityId: session.entityId,
            propertyId: session.propertyId,
            versionId: session.finalizedVersionId,
            startedFromVersionId: session.baseVersionId,
            workspaceId,
            roomId: null,
          },
          intents(null),
        );
      }
      if (session.status !== "open") {
        return holderGone();
      }
      await tx
        .update(desktopEditSessions)
        .set({
          commentMentionIntents: withIntents(
            session.commentMentionIntents,
            intents(null),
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
              sourceVersionId: folioCollabRooms.sourceVersionId,
              commentMentionIntents: folioCollabRooms.commentMentionIntents,
            })
            .from(folioCollabRooms),
      });
      const room = rows.at(0);
      if (room === undefined) {
        return holderGone();
      }
      const added = intents(
        await readAuthorName(tx, { organizationId, userId }),
      );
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
      // Nothing was published from the room yet: every stored comment was
      // there before it opened.
      if (room.baseVersionId === room.sourceVersionId) {
        return Result.ok({ owedSourceId: null });
      }
      return await late(
        {
          entityId: room.entityId,
          propertyId: room.propertyId,
          versionId: room.baseVersionId,
          startedFromVersionId: room.sourceVersionId,
          workspaceId,
          roomId: holder.roomId,
        },
        added,
      );
    }
    default:
      holder satisfies never;
      return panic("Unhandled holder of a document's comments");
  }
};

type SettleRoomIntentsOptions = {
  /** The requests that told someone, not their comments' numbers. */
  intentIds: readonly SafeId<"documentCommentMention">[];
  roomId: SafeId<"folioCollabRoom">;
  workspaceId: SafeId<"workspace">;
};

/** Takes the requests that told someone out of what their room waits on. */
export const settleRoomIntents = async (
  db: Pick<Transaction, "update">,
  { intentIds, roomId, workspaceId }: SettleRoomIntentsOptions,
): Promise<void> => {
  if (intentIds.length === 0) {
    return;
  }
  // audit: skip - bookkeeping of what was told; the version that stored the comments is audited.
  await db
    .update(folioCollabRooms)
    .set({
      commentMentionIntents: sql`(
        SELECT jsonb_agg(intent)
        FROM jsonb_array_elements(${folioCollabRooms.commentMentionIntents}) intent
        WHERE NOT (${JSON.stringify(intentIds)}::text::jsonb @> (intent -> 'id'))
      )`,
    })
    .where(
      and(
        eq(folioCollabRooms.id, roomId),
        eq(folioCollabRooms.workspaceId, workspaceId),
      ),
    );
};
