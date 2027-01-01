import type { OnlineMigrationEntry } from "../online-migration-entry";

const INTRODUCED_BY = "20261231233511_chat_content_origin";

// What a person wrote in copied chats, and the check of a deleted user row.
// Only copied rows are in them.
export default {
  id: "indexes-chat-content-authors",
  introducedBy: INTRODUCED_BY,
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "chat_messages_author_user_id_idx" ON public."chat_messages" USING btree ("author_user_id") WHERE "author_user_id" IS NOT NULL',
      definitionBody:
        "ON public.chat_messages USING btree (author_user_id) WHERE (author_user_id IS NOT NULL)",
      introducedBy: INTRODUCED_BY,
      isUnique: false,
      name: "chat_messages_author_user_id_idx",
      tableName: "chat_messages",
    },
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "user_files_author_user_id_idx" ON public."user_files" USING btree ("author_user_id") WHERE "author_user_id" IS NOT NULL',
      definitionBody:
        "ON public.user_files USING btree (author_user_id) WHERE (author_user_id IS NOT NULL)",
      introducedBy: INTRODUCED_BY,
      isUnique: false,
      name: "user_files_author_user_id_idx",
      tableName: "user_files",
    },
  ],
} satisfies OnlineMigrationEntry;
