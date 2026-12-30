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

type MessageContent = (typeof chatMessages.$inferSelect)["content"];

type StoredMessageContentChange =
  /** The whole content, from a writer that may have built it earlier. */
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
}: ChangeStoredMessageContentOptions) =>
  // audit: skip — each caller records the message's change in this transaction, with its own reason
  await tx
    .update(chatMessages)
    .set(changedValues(change))
    .where(changedMessages(change))
    .returning({ id: chatMessages.id, workspaceId: chatMessages.workspaceId });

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

const changedValues = (change: StoredMessageContentChange) => {
  switch (change.type) {
    case "replace":
      return { ...change.columns, content: withStoredMarks(change.content) };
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

/**
 * `next` with the marks the stored content carries: the document a draft was
 * saved as, where `next` still holds that call as a draft, and that the
 * answer's files were put back. A call `next` no longer has stays gone.
 *
 * Read by the update itself, not before it: the update waits for the row and
 * then sees what the write before it stored. A lock of its own would come out
 * of order where one transaction ends an answer and changes an older message.
 *
 * Both sides are version 3: `chat_messages_content_v3_check` refuses any other
 * write, and a release does not start while an older row is left
 * (`readChatContentV3Completion`). The files note never outlives newer file
 * changes: files are put back only once every turn of the chat has ended, and
 * an ended turn writes to its answer no more.
 */
const withStoredMarks = (next: MessageContent): SQL => {
  let content = sql`${sql.param(next, chatMessages.content)}`;
  for (const [index, part] of next.data.entries()) {
    if (
      part.type !== "tool-call" ||
      createdDocumentOf(part).status !== "draft"
    ) {
      continue;
    }
    // Only a saved document's output names an entity. A stored content whose
    // parts are no list matches nothing.
    content = sql`jsonb_set(
      ${content},
      ${`{data,${index},output}`}::text[],
      coalesce(
        jsonb_path_query_first(
          ${chatMessages.content},
          '$.data[*] ? (@.type == "tool-call" && @.name == "create-document" && @.id == $id && exists(@.output.value.entityId)).output',
          jsonb_build_object('id', ${part.id}::text)
        ),
        ${JSON.stringify(part.output)}::text::jsonb
      )
    )`;
  }
  const key = sql`${CHAT_LOCAL_FILES_UNDONE_METADATA_KEY}::text`;
  const undone = sql`${chatMessages.content} -> 'metadata' -> ${key}`;
  return sql`${content} || CASE WHEN ${undone} IS NULL THEN '{}'::jsonb ELSE jsonb_build_object(
    'metadata',
    ${JSON.stringify(next.metadata ?? {})}::text::jsonb || jsonb_build_object(${key}, ${undone})
  ) END`;
};
