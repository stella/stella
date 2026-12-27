import type { OnlineMigrationEntry } from "../online-migration-entry";

const INTRODUCED_BY = "20261227174246_account_deletion_remainders";

export default {
  id: "indexes-file-chat-threads-user-idx",
  introducedBy: INTRODUCED_BY,
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "file_chat_threads_user_idx" ON public."file_chat_threads" USING btree ("user_id")',
      definitionBody: "ON public.file_chat_threads USING btree (user_id)",
      introducedBy: INTRODUCED_BY,
      isUnique: false,
      name: "file_chat_threads_user_idx",
      tableName: "file_chat_threads",
    },
  ],
} satisfies OnlineMigrationEntry;
