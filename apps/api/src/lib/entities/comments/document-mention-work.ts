import { Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { NOTIFICATION_KIND } from "@stll/api-contract/notifications";

import { member } from "@/api/db/auth-schema";
import {
  type CommentMentionIntent,
  documentCommentMentions,
} from "@/api/db/schema";
import { createSafeId } from "@/api/lib/branded-types";
import type { SafeId } from "@/api/lib/branded-types";
import { settleRoomIntents } from "@/api/lib/entities/comments/document-mentions";
import { readMentionablePeople } from "@/api/lib/entities/comments/people";
import { readVersionDocxTarget } from "@/api/lib/entity-versions/desktop-edit-session-utils";
import { parseScannedDocx } from "@/api/lib/file-scan/document-parsers";
import { readStoredFile } from "@/api/lib/file-scan/stored-file";
import { createFileKey } from "@/api/lib/files/utils";
import { defineOwedWork } from "@/api/lib/idempotency/owed-work";
import { fanOutNotifications } from "@/api/lib/notifications/notifications";
import type { NewNotification } from "@/api/lib/notifications/notifications";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import type { SchedulerDb } from "@/api/lib/scheduler/types";

type StoredComment = { paraId: string; text: string };

type ParsedComments = NonNullable<
  Awaited<
    ReturnType<typeof parseScannedDocx>
  >["package"]["document"]["comments"]
>;

/**
 * The comments a file holds, by their `w:id`. A thread is keyed by the last
 * `w14:paraId` in its comment; one without any cannot be pointed at.
 */
export const storedComments = (
  comments: ParsedComments | undefined,
): Map<number, StoredComment> => {
  const stored = new Map<number, StoredComment>();
  if (comments === undefined) {
    return stored;
  }
  for (const { content, id } of comments) {
    const paraId = content.findLast((paragraph) => paragraph.paraId)?.paraId;
    if (paraId === undefined) {
      continue;
    }
    const text = content
      .map((paragraph) =>
        paragraph.content
          .flatMap((part) => (part.type === "run" ? part.content : []))
          .map((part) => (part.type === "text" ? part.text : ""))
          .join(""),
      )
      .join("\n");
    stored.set(id, { paraId, text });
  }
  return stored;
};

/** The named people whose comment the file holds, as it was written. */
export const landedMentions = (
  mentions: readonly CommentMentionIntent[],
  comments: ReadonlyMap<number, StoredComment>,
) =>
  mentions.flatMap((mention) => {
    const comment = comments.get(mention.commentId);
    return comment?.text.includes(mention.label)
      ? [{ ...mention, paraId: comment.paraId }]
      : [];
  });

type AuthorScope = {
  authorId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  userIds: readonly SafeId<"user">[];
  workspaceId: SafeId<"workspace">;
};

/** Whom the author may still name now; null once they left the organization. */
const readTold = async (
  db: SchedulerDb,
  { authorId, organizationId, userIds, workspaceId }: AuthorScope,
) => {
  const [author] = await db
    .select({ userId: member.userId })
    .from(member)
    .where(
      and(
        eq(member.organizationId, organizationId),
        eq(member.userId, authorId),
      ),
    )
    .limit(1);
  if (author === undefined) {
    return null;
  }
  const { people, viewerName } = await readMentionablePeople(db, {
    organizationId,
    userIds: [authorId, ...userIds],
    viewerId: authorId,
    workspaceId,
  });
  const reach = new Set(people.map((person) => person.userId));
  return reach.has(authorId)
    ? { actorName: viewerName, userIds: userIds.filter((id) => reach.has(id)) }
    : null;
};

type LandedMention = ReturnType<typeof landedMentions>[number];

type NamedByAuthor = Omit<AuthorScope, "userIds"> & {
  entityId: SafeId<"entity">;
  propertyId: SafeId<"property">;
  /** Whom this author's stored comments name. */
  mentions: readonly LandedMention[];
};

/** Stores and tells whom one author's comments name, as far as both reach. */
const tellNamedBy = async (
  db: SchedulerDb,
  {
    authorId,
    entityId,
    mentions,
    organizationId,
    propertyId,
    workspaceId,
  }: NamedByAuthor,
): Promise<void> => {
  const told = await readTold(db, {
    authorId,
    organizationId,
    userIds: mentions.map((mention) => mention.userId),
    workspaceId,
  });
  if (told === null) {
    return;
  }
  const reached = mentions.filter(
    (mention) =>
      mention.userId !== authorId && told.userIds.includes(mention.userId),
  );
  if (reached.length === 0) {
    return;
  }
  // audit: skip - whom a stored comment names; the version that stored it is audited.
  await db
    .insert(documentCommentMentions)
    .values(
      reached.map((mention) => ({
        id: createSafeId<"documentCommentMention">(),
        workspaceId,
        entityId,
        propertyId,
        commentParaId: mention.paraId,
        userId: mention.userId,
        authorId,
      })),
    )
    .onConflictDoNothing();
  // Read back rather than returned: a repeat finds the rows of the attempt
  // that ended before it told anyone.
  // bounded: the mentions of one document's drafts, capped where they are kept.
  const rows = await db
    .select({
      id: documentCommentMentions.id,
      paraId: documentCommentMentions.commentParaId,
      userId: documentCommentMentions.userId,
    })
    .from(documentCommentMentions)
    .where(
      and(
        eq(documentCommentMentions.workspaceId, workspaceId),
        eq(documentCommentMentions.entityId, entityId),
        eq(documentCommentMentions.propertyId, propertyId),
        eq(documentCommentMentions.authorId, authorId),
        inArray(
          documentCommentMentions.commentParaId,
          reached.map(({ paraId }) => paraId),
        ),
      ),
    );
  const named = new Set(
    reached.map((mention) => `${mention.paraId}:${mention.userId}`),
  );
  await fanOutNotifications(
    rows
      .filter((row) => named.has(`${row.paraId}:${row.userId}`))
      .map((row): NewNotification => ({
        kind: NOTIFICATION_KIND.MENTION,
        metadata: { actorName: told.actorName },
        entityType: "document",
        entityId,
        documentComment: { paraId: row.paraId, propertyId },
        workspaceId,
        organizationId,
        userId: brandPersistedUserId(row.userId),
        idempotencyKey: `document-comment-mention:${row.id}`,
      })),
    db,
  );
};

/**
 * Tells the people the comments of a stored version name, once each. The file
 * decides: a comment it does not hold, undone or not yet saved, tells nobody.
 * The author and everyone named must still be able to open the matter.
 */
export const documentCommentMentionWork = defineOwedWork(
  "document_comment_mention",
  async (owed, db) => {
    const { organizationId } = owed;
    const { entityId, mentions, propertyId, roomId, versionId, workspaceId } =
      owed.payload;
    const file = await readVersionDocxTarget({
      entityVersionId: versionId,
      propertyId,
      tx: db,
      workspaceId,
    });
    // A version withdrawn since has no comment to point at.
    if (file === null) {
      return Result.ok();
    }
    const parsed = await parseScannedDocx(
      await readStoredFile({
        key: createFileKey({
          fileId: file.id,
          mimeType: DOCX_MIME_TYPE,
          organizationId,
          workspaceId,
        }),
        mimeType: DOCX_MIME_TYPE,
      }),
    );
    const landed = landedMentions(
      mentions,
      storedComments(parsed.package.document.comments),
    );
    for (const authorId of new Set(landed.map((mention) => mention.authorId))) {
      // db-await-in-loop: one author unless a shared edit was saved, each with their own reach
      await tellNamedBy(db, {
        authorId,
        entityId,
        mentions: landed.filter((mention) => mention.authorId === authorId),
        organizationId,
        propertyId,
        workspaceId,
      });
    }
    if (roomId !== null) {
      await settleRoomIntents(db, {
        commentIds: landed.map(({ commentId }) => commentId),
        roomId,
        workspaceId,
      });
    }
    return Result.ok();
  },
);
