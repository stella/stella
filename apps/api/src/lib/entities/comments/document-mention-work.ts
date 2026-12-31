import { Result } from "better-result";
import { and, eq, inArray } from "drizzle-orm";

import {
  documentCommentKey,
  writesLabel,
} from "@stll/api-contract/document-comment";
import { DOCX_MIME_TYPE } from "@stll/api-contract/mime-types";
import { NOTIFICATION_KIND } from "@stll/api-contract/notifications";

import { member } from "@/api/db/auth-schema";
import {
  type CommentMentionIntent,
  documentCommentMentions,
} from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";
import { settleRoomIntents } from "@/api/lib/entities/comments/document-mentions";
import { readMentionablePeople } from "@/api/lib/entities/comments/people";
import { readVersionDocxTarget } from "@/api/lib/entity-versions/desktop-edit-session-utils";
import { parseScannedDocxReadOnly } from "@/api/lib/file-scan/document-parsers";
import { isDocumentParserLimitError } from "@/api/lib/file-scan/docx-parser-errors";
import { readStoredFile } from "@/api/lib/file-scan/stored-file";
import { createFileKey } from "@/api/lib/files/utils";
import { defineOwedWork } from "@/api/lib/idempotency/owed-work";
import { fanOutNotifications } from "@/api/lib/notifications/notifications";
import type { NewNotification } from "@/api/lib/notifications/notifications";
import { logger } from "@/api/lib/observability/logger";
import { brandPersistedUserId } from "@/api/lib/safe-id-boundaries";
import type { SchedulerDb } from "@/api/lib/scheduler/types";

type ParsedComments = NonNullable<
  Awaited<
    ReturnType<typeof parseScannedDocxReadOnly>
  >["package"]["document"]["comments"]
>;

type StoredComment = {
  author: string;
  date: string | null;
  /** Its `w:id`, which names it only within one file. */
  id: number;
  /** The thread's key in every version; null in a file that gives it none. */
  paraId: string | null;
  text: string;
};

/**
 * The comments a file holds. A thread is keyed by the last `w14:paraId` in its
 * comment; one without any cannot be pointed at.
 */
const storedComments = (
  comments: ParsedComments | undefined,
): StoredComment[] => {
  if (comments === undefined) {
    return [];
  }
  return comments.map(({ author, content, date, id }) => ({
    author,
    date: date ?? null,
    id,
    paraId: content.findLast((paragraph) => paragraph.paraId)?.paraId ?? null,
    text: content
      .map((paragraph) =>
        paragraph.content
          .flatMap((part) => (part.type === "run" ? part.content : []))
          .map((part) => (part.type === "text" ? part.text : ""))
          .join(""),
      )
      .join("\n"),
  }));
};

/** Whether two files hold the same comment. A new comment can take the key of a
 *  deleted one, so who wrote it when counts too; an edit gives a key to one that
 *  had none, which what it says then stands in for. */
const isSameComment = (left: StoredComment, right: StoredComment) =>
  left.author === right.author &&
  left.date === right.date &&
  (left.paraId === null || right.paraId === null
    ? left.text === right.text
    : left.paraId === right.paraId);

type LandedOptions = {
  mentions: readonly CommentMentionIntent[];
  stored: readonly StoredComment[];
  /** The comments the edit started with, which it did not write. */
  before: readonly StoredComment[];
};

/**
 * The named people whose comment the edit brought into the file, written by
 * the person who named them and still holding the name.
 */
export const landedMentions = ({ before, mentions, stored }: LandedOptions) =>
  mentions.flatMap((mention) => {
    const comment = stored.find(({ id }) => id === mention.commentId);
    return comment !== undefined &&
      comment.paraId !== null &&
      writesLabel(comment.text, mention.label) &&
      (mention.writtenAs === null || mention.writtenAs === comment.author) &&
      !before.some((earlier) => isSameComment(earlier, comment))
      ? [{ ...mention, date: comment.date, paraId: comment.paraId }]
      : [];
  });

type ReadCommentsOptions = {
  db: SchedulerDb;
  organizationId: SafeId<"organization">;
  propertyId: SafeId<"property">;
  versionId: SafeId<"entityVersion">;
  workspaceId: SafeId<"workspace">;
};

/** The comments of a stored version; null once it was withdrawn. */
const readVersionComments = async ({
  db,
  organizationId,
  propertyId,
  versionId,
  workspaceId,
}: ReadCommentsOptions): Promise<Result<StoredComment[] | null, unknown>> => {
  const file = await readVersionDocxTarget({
    entityVersionId: versionId,
    propertyId,
    tx: db,
    workspaceId,
  });
  if (file === null) {
    return Result.ok(null);
  }
  return await Result.tryPromise({
    try: async () => {
      const parsed = await parseScannedDocxReadOnly(
        await readStoredFile({
          key: createFileKey({
            fileId: file.id,
            mimeType: DOCX_MIME_TYPE,
            organizationId,
            workspaceId,
          }),
          mimeType: DOCX_MIME_TYPE,
        }),
        undefined,
        "background",
      );
      return storedComments(parsed.package.document.comments);
    },
    catch: (cause) => cause,
  });
};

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

/**
 * Stores and tells whom one author's comments name, as far as both reach.
 * Answers with the requests that brought a mention about: one whose person had
 * already been told of the comment is not among them.
 */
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
): Promise<SafeId<"documentCommentMention">[]> => {
  const told = await readTold(db, {
    authorId,
    organizationId,
    userIds: mentions.map((mention) => mention.userId),
    workspaceId,
  });
  if (told === null) {
    return [];
  }
  const reached = mentions.filter(
    (mention) =>
      mention.userId !== authorId && told.userIds.includes(mention.userId),
  );
  if (reached.length === 0) {
    return [];
  }
  // audit: skip - whom a stored comment names; the version that stored it is audited.
  await db
    .insert(documentCommentMentions)
    .values(
      reached.map((mention) => ({
        id: mention.id,
        workspaceId,
        entityId,
        propertyId,
        commentParaId: mention.paraId,
        commentDate: mention.date,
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
      date: documentCommentMentions.commentDate,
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
    reached.map(
      (mention) => `${mention.userId}:${documentCommentKey(mention)}`,
    ),
  );
  await fanOutNotifications(
    rows
      .filter((row) => named.has(`${row.userId}:${documentCommentKey(row)}`))
      .map((row): NewNotification => ({
        kind: NOTIFICATION_KIND.MENTION,
        metadata: { actorName: told.actorName },
        entityType: "document",
        entityId,
        documentComment: { date: row.date, paraId: row.paraId, propertyId },
        workspaceId,
        organizationId,
        userId: brandPersistedUserId(row.userId),
        idempotencyKey: `document-comment-mention:${row.id}`,
      })),
    db,
  );
  const stored = new Set(rows.map(({ id }) => id));
  return reached.flatMap(({ id }) => (stored.has(id) ? [id] : []));
};

/**
 * Tells the people the comments of a stored version name, once each. The files
 * decide: a comment the version does not hold, undone or not yet saved, tells
 * nobody, and neither does one that was there before the edit. The author and
 * everyone named must still be able to open the matter.
 */
export const documentCommentMentionWork = defineOwedWork(
  "document_comment_mention",
  async (owed, db) => {
    const { organizationId } = owed;
    const {
      entityId,
      mentions,
      propertyId,
      roomId,
      startedFromVersionId,
      versionId,
      workspaceId,
    } = owed.payload;
    const scope = { db, organizationId, propertyId, workspaceId };
    const storedResult = await readVersionComments({ ...scope, versionId });
    if (Result.isError(storedResult)) {
      if (
        isDocumentParserLimitError(storedResult.error) &&
        storedResult.error.reason !== "timeout"
      ) {
        logger.info("document_mention.parser_limit_skipped", {
          kind: "resource",
        });
        return Result.ok();
      }
      return Result.err(storedResult.error);
    }
    const stored = storedResult.value;
    // A version withdrawn since has no comment to point at.
    if (stored === null) {
      return Result.ok();
    }
    // Without the version before the edit, no comment is shown to be new.
    const beforeResult = await readVersionComments({
      ...scope,
      versionId: startedFromVersionId,
    });
    if (Result.isError(beforeResult)) {
      if (
        isDocumentParserLimitError(beforeResult.error) &&
        beforeResult.error.reason !== "timeout"
      ) {
        logger.info("document_mention.parser_limit_skipped", {
          kind: "resource",
        });
        return Result.ok();
      }
      return Result.err(beforeResult.error);
    }
    const before = beforeResult.value;
    if (before === null) {
      return Result.ok();
    }
    const landed = landedMentions({ before, mentions, stored });
    const answered = new Set<SafeId<"documentCommentMention">>();
    for (const authorId of new Set(landed.map((mention) => mention.authorId))) {
      // db-await-in-loop: one author unless a shared edit was saved, each with their own reach
      const told = await tellNamedBy(db, {
        authorId,
        entityId,
        mentions: landed.filter((mention) => mention.authorId === authorId),
        organizationId,
        propertyId,
        workspaceId,
      });
      for (const id of told) {
        answered.add(id);
      }
    }
    if (roomId !== null) {
      // A comment told of before may only share the number of the one meant: the
      // request waits for the version that holds its own.
      await settleRoomIntents(db, {
        intentIds: [...answered],
        roomId,
        workspaceId,
      });
    }
    return Result.ok();
  },
);
