import { panic, Result } from "better-result";
import { and, desc, eq, getColumns, lt, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as v from "valibot";

import { numberFromString } from "@stll/api-contract/http-input";

import { member, user as authUser } from "@/api/db/auth-schema";
import {
  chatMessageRevisions,
  chatMessages,
  chatThreads,
} from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { revisionText } from "@/api/handlers/chat/chat-revision-context";
import { hasChatWorkspaceAccess } from "@/api/handlers/chat/chat-scope";
import type { ChatWorkspaceAccess } from "@/api/handlers/chat/chat-scope";
import { CHAT_TURN_PERMISSIONS } from "@/api/handlers/chat/chat-turn-state";
import { revisionParams } from "@/api/handlers/chat/messages/revisions/accept";
import { serializeRevisionSnapshot } from "@/api/handlers/chat/messages/revisions/serialize-revision-snapshot";
import { readableChatThreadPredicate } from "@/api/handlers/chat/thread-shares/access";
import { ACCOUNT_ACCESS, createSafeRootHandler } from "@/api/lib/api-handlers";
import type { HandlerConfig } from "@/api/lib/api-handlers";
import type { SafeId } from "@/api/lib/branded-types";
import { readChatCopyProjection } from "@/api/lib/chat/withdrawn-copies";
import {
  paginationCursorSchema,
  paginationLimitSchema,
} from "@/api/lib/custom-schema";
import { HandlerError } from "@/api/lib/errors/tagged-errors";
import {
  createCursorPage,
  decodePaginationCursor,
  encodePaginationCursor,
} from "@/api/lib/pagination";
import type {
  UnbackedProjectionKeys,
  UnprojectedColumns,
} from "@/api/lib/projection-totality";

const MAX_REVISION_PAGE_SIZE = 50;
const DEFAULT_REVISION_PAGE_SIZE = 20;

const config = {
  effect: "unverified",
  contract: "patch",
  contentDelivery: {
    type: "none",
    reason: "Returns answer snapshots rather than stored-file grants.",
  },
  description:
    "Read retained versions of an assistant answer in a chat thread you own or that is shared with you, newest first. Each item contains the replaced content, accepted edit, beforeText and afterText for that change, and actorName when the author is still an organization member. The current answer is returned by chat.messages.list. Use nextCursor to read earlier versions.",
  permissions: CHAT_TURN_PERMISSIONS,
  accountAccess: ACCOUNT_ACCESS.sandbox,
  access: "read",
  mcp: {
    type: "capability",
    readClass: "tenant",
    reason: "assistant_chat",
    consumesServices: false,
  },
  params: revisionParams,
  query: v.object({
    cursor: v.optional(paginationCursorSchema()),
    limit: v.optional(
      numberFromString(paginationLimitSchema(MAX_REVISION_PAGE_SIZE)),
    ),
  }),
} satisfies HandlerConfig;

type ReadChatMessageRevisionsOptions = {
  tx: Transaction;
  threadId: SafeId<"chatThread">;
  messageId: SafeId<"chatMessage">;
  userId: SafeId<"user">;
  organizationId: SafeId<"organization">;
  getWorkspaceAccess: ChatWorkspaceAccess;
  before?: number;
  limit: number;
};

const successorRevision = alias(
  chatMessageRevisions,
  "history_successor_revision",
);

type ReadRevisionRowsOptions = Omit<
  ReadChatMessageRevisionsOptions,
  "userId" | "getWorkspaceAccess"
>;

const readRevisionRowsOnTx = async ({
  tx,
  threadId,
  messageId,
  organizationId,
  before,
  limit,
}: ReadRevisionRowsOptions) => {
  const authors = tx
    .select({ id: authUser.id, name: authUser.name })
    .from(authUser)
    .innerJoin(
      member,
      and(
        eq(member.userId, authUser.id),
        eq(member.organizationId, organizationId),
      ),
    )
    .as("revision_authors");
  return await tx
    .select({
      ...getColumns(chatMessageRevisions),
      actorName: authors.name,
      hasSuccessor: sql<boolean>`${successorRevision.id} is not null`,
      afterContent: sql<
        (typeof chatMessages.$inferSelect)["content"]
      >`coalesce(${successorRevision.content}, ${chatMessages.content})`,
      currentRevision: chatMessages.revision,
    })
    .from(chatMessageRevisions)
    .innerJoin(
      chatMessages,
      and(
        eq(chatMessages.id, chatMessageRevisions.messageId),
        eq(chatMessages.threadId, threadId),
      ),
    )
    .leftJoin(
      successorRevision,
      and(
        eq(successorRevision.messageId, chatMessageRevisions.messageId),
        eq(successorRevision.threadId, threadId),
        eq(
          successorRevision.revision,
          sql`${chatMessageRevisions.revision} + 1`,
        ),
      ),
    )
    .leftJoin(authors, eq(authors.id, chatMessageRevisions.createdBy))
    .where(
      and(
        eq(chatMessageRevisions.messageId, messageId),
        eq(chatMessageRevisions.threadId, threadId),
        before === undefined
          ? undefined
          : lt(chatMessageRevisions.revision, before),
      ),
    )
    .orderBy(desc(chatMessageRevisions.revision))
    .limit(limit + 1);
};

export const readChatMessageRevisionsOnTx = async ({
  tx,
  threadId,
  messageId,
  userId,
  organizationId,
  getWorkspaceAccess,
  before,
  limit,
}: ReadChatMessageRevisionsOptions) => {
  const message = (
    await tx
      .select({ role: chatMessages.role, workspaceId: chatThreads.workspaceId })
      .from(chatMessages)
      .innerJoin(chatThreads, eq(chatThreads.id, chatMessages.threadId))
      .where(
        and(
          eq(chatMessages.id, messageId),
          eq(chatThreads.id, threadId),
          readableChatThreadPredicate({ organizationId, userId }),
        ),
      )
      .limit(1)
  ).at(0);
  if (
    !message ||
    !(await hasChatWorkspaceAccess({
      admitted: "active-or-archived",
      workspaceId: message.workspaceId,
      getWorkspaceAccess,
    }))
  ) {
    return null;
  }
  const rows = await readRevisionRowsOnTx({
    tx,
    threadId,
    messageId,
    organizationId,
    ...(before === undefined ? {} : { before }),
    limit,
  });
  const { projection, subjectByThread } = await readChatCopyProjection({
    tx,
    threadIds: [threadId],
    values: rows,
  });
  const maskedContent = (
    content: (typeof chatMessages.$inferSelect)["content"],
  ) =>
    projection.chat(
      { role: "assistant", content },
      subjectByThread.get(threadId),
    ).content;
  return createCursorPage({
    rows: rows.map(
      ({
        content,
        hasSuccessor,
        afterContent,
        currentRevision,
        ...revision
      }) => {
        if (!hasSuccessor && revision.revision + 1 !== currentRevision) {
          return panic(
            "Accepted chat revision is missing its successor snapshot",
          );
        }
        const maskedBefore = maskedContent(content);
        return {
          ...revision,
          content: serializeRevisionSnapshot(maskedBefore),
          beforeText: revisionText(maskedBefore),
          afterText: revisionText(maskedContent(afterContent)),
        };
      },
    ),
    limit,
    cursorForItem: (item) => encodePaginationCursor([item.revision]),
  });
};

type RevisionReadRow = Awaited<ReturnType<typeof readRevisionRowsOnTx>>[number];
type RevisionListItem = NonNullable<
  Awaited<ReturnType<typeof readChatMessageRevisionsOnTx>>
>["items"][number];

// Successor/current snapshots are used only to derive the displayed text;
// raw replaced snapshots keep their existing serialized contract.
type InternalRevisionColumns =
  "hasSuccessor" | "afterContent" | "currentRevision";
type StoredRevisionProjection = Omit<
  RevisionListItem,
  "beforeText" | "afterText"
>;

true satisfies UnprojectedColumns<
  RevisionReadRow,
  StoredRevisionProjection,
  InternalRevisionColumns
> extends never
  ? true
  : never;
true satisfies UnbackedProjectionKeys<
  RevisionReadRow,
  StoredRevisionProjection,
  InternalRevisionColumns
> extends never
  ? true
  : never;

export default createSafeRootHandler(
  config,
  async function* ({
    params: { threadId, messageId },
    query: { cursor, limit = DEFAULT_REVISION_PAGE_SIZE },
    safeDb,
    getWorkspaceAccess,
    user,
    session,
  }) {
    const decoded =
      cursor === undefined ? undefined : decodePaginationCursor(cursor);
    const before = decoded?.at(0);
    if (
      cursor !== undefined &&
      (decoded?.length !== 1 ||
        typeof before !== "number" ||
        !Number.isInteger(before) ||
        before < 0)
    ) {
      return Result.err(
        new HandlerError({
          status: 400,
          message:
            "Invalid revision cursor; use nextCursor from the previous page",
        }),
      );
    }
    const page = yield* Result.await(
      safeDb(
        async (tx) =>
          await readChatMessageRevisionsOnTx({
            tx,
            getWorkspaceAccess,
            threadId,
            messageId,
            userId: user.id,
            organizationId: session.activeOrganizationId,
            ...(typeof before === "number" ? { before } : {}),
            limit,
          }),
      ),
    );
    if (page === null) {
      return Result.err(
        new HandlerError({ status: 404, message: "Chat message not found" }),
      );
    }
    return Result.ok(page);
  },
);
