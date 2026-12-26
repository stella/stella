import type { OnlineMigrationEntry } from "../online-migration-entry";

// A thread's comments in order, and what the foreign keys read when a thread or
// a message is deleted.
export default {
  id: "indexes-thread-comments",
  introducedBy: "20261226110000_thread_comments",
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql: `CREATE INDEX CONCURRENTLY "comments_thread_id_idx" ON public."comments" USING btree ("thread_id", "id")`,
      definitionBody: `ON public.comments USING btree (thread_id, id)`,
      introducedBy: "20261226110000_thread_comments",
      isUnique: false,
      name: "comments_thread_id_idx",
      tableName: "comments",
    },
    {
      createSql: `CREATE INDEX CONCURRENTLY "comments_message_idx" ON public."comments" USING btree ("message_id", "thread_id")`,
      definitionBody: `ON public.comments USING btree (message_id, thread_id)`,
      introducedBy: "20261226110000_thread_comments",
      isUnique: false,
      name: "comments_message_idx",
      tableName: "comments",
    },
  ],
} satisfies OnlineMigrationEntry;
