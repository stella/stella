import { panic } from "better-result";
import { and, eq, type SQL, sql } from "drizzle-orm";
import type { PgUpdateSetSource } from "drizzle-orm/pg-core";

import {
  CHAT_LOCAL_FILES_UNDONE_METADATA_KEY,
  type ChatLocalFilesUndone,
} from "@stll/api-contract/chat-local-files-undo";

import { chatMessages } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import type { SafeId } from "@/api/lib/branded-types";
import {
  createdDocumentOf,
  type GeneratedDocumentDraftLocator,
  type SavedGeneratedDocumentDraft,
} from "@/api/lib/chat/created-draft";
import { withAggregateRowQuery } from "@/api/lib/db/aggregate-lock";

type MessageContent = (typeof chatMessages.$inferSelect)["content"];

type StoredMessageContentChange =
  /** The whole content, from a writer that built it before this transaction. */
  | {
      type: "replace";
      columns?: Omit<PgUpdateSetSource<typeof chatMessages>, "content">;
      content: MessageContent;
      messageId: SafeId<"chatMessage">;
      threadId: SafeId<"chatThread">;
    }
  /** A drafted document became one of a matter. */
  | {
      type: "draft-saved";
      locator: GeneratedDocumentDraftLocator;
      messageId: SafeId<"chatMessage">;
      saved: SavedGeneratedDocumentDraft;
    }
  /** The computer put back the files the answers had changed. */
  | {
      type: "local-files-undone";
      answers: SQL;
      undone: ChatLocalFilesUndone;
    };

type ChangeStoredMessageContentOptions = {
  change: StoredMessageContentChange;
  tx: Transaction;
};

/**
 * Changes what a stored message says. Every change goes through here: a save
 * and an undo leave their mark inside the content, and a writer that built its
 * content before the mark was made must not take it away. The caller records
 * the change in the audit log.
 */
export const changeStoredMessageContentOnTx = async ({
  change,
  tx,
}: ChangeStoredMessageContentOptions) => {
  const values = await changedValues({ change, tx });
  // audit: skip — each caller records the message's change in this transaction, with its own reason
  return await tx
    .update(chatMessages)
    .set(values)
    .where(changedMessages(change))
    .returning({ id: chatMessages.id, workspaceId: chatMessages.workspaceId });
};

const changedMessages = (change: StoredMessageContentChange) => {
  switch (change.type) {
    case "replace":
      return and(
        eq(chatMessages.id, change.messageId),
        eq(chatMessages.threadId, change.threadId),
      );
    case "draft-saved":
      return eq(chatMessages.id, change.messageId);
    case "local-files-undone":
      return change.answers;
    default:
      change satisfies never;
      return panic(`Unhandled content change: ${String(change)}`);
  }
};

const changedValues = async ({
  change,
  tx,
}: ChangeStoredMessageContentOptions) => {
  switch (change.type) {
    case "replace": {
      const { columns, content, messageId, threadId } = change;
      const locked = await withAggregateRowQuery({
        tx,
        aggregate: "chatMessage",
        id: { id: messageId, threadId },
        mode: "update",
        select: (handle) =>
          handle
            .select({
              content: chatMessages.content,
              id: chatMessages.id,
              threadId: chatMessages.threadId,
            })
            .from(chatMessages),
      });
      const stored = locked.rows.at(0)?.content;
      return {
        ...columns,
        content:
          stored === undefined
            ? content
            : withStoredMarks({ next: content, stored }),
      };
    }
    case "draft-saved": {
      const { partIndex, persistenceVersion } = change.locator;
      const path =
        persistenceVersion === 3
          ? `{data,${partIndex},output,value}`
          : `{data,${partIndex},output}`;
      return {
        content: sql`jsonb_set(
          ${chatMessages.content},
          ${path}::text[],
          ${JSON.stringify(change.saved)}::text::jsonb,
          false
        )`,
      };
    }
    case "local-files-undone": {
      const marker = { [CHAT_LOCAL_FILES_UNDONE_METADATA_KEY]: change.undone };
      return {
        content: sql`jsonb_set(${chatMessages.content}, '{metadata}', coalesce(${chatMessages.content} -> 'metadata', '{}'::jsonb) || ${JSON.stringify(marker)}::text::jsonb)`,
      };
    }
    default:
      change satisfies never;
      return panic(`Unhandled content change: ${String(change)}`);
  }
};

type WithStoredMarksOptions = {
  next: MessageContent;
  stored: MessageContent;
};

/**
 * `next` with the marks `stored` carries: the document a draft was saved as,
 * where `next` still holds that call as a draft, and that the answer's files
 * were put back. A call `next` no longer has stays gone.
 */
export const withStoredMarks = ({
  next,
  stored,
}: WithStoredMarksOptions): MessageContent => {
  const savedOutputs = new Map(
    stored.data.flatMap((part) =>
      part.type === "tool-call" && createdDocumentOf(part).status === "saved"
        ? [[part.id, part.output] as const]
        : [],
    ),
  );
  const localFilesUndone = stored.metadata?.localFilesUndone;
  return {
    ...next,
    data: next.data.map((part) => {
      if (
        part.type !== "tool-call" ||
        createdDocumentOf(part).status !== "draft"
      ) {
        return part;
      }
      const output = savedOutputs.get(part.id);
      return output === undefined ? part : { ...part, output };
    }),
    ...(localFilesUndone === undefined
      ? {}
      : { metadata: { ...next.metadata, localFilesUndone } }),
  };
};
