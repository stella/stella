import type { OnlineMigrationEntry } from "../online-migration-entry";

// A thread's comments in order, and what its foreign key reads when the thread
// is deleted.
export default {
  id: "indexes-thread-comments",
  introducedBy: "20261226152102_thread_comments",
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql: `CREATE INDEX CONCURRENTLY "comments_thread_id_idx" ON public."comments" USING btree ("thread_id", "id")`,
      definitionBody: `ON public.comments USING btree (thread_id, id)`,
      introducedBy: "20261226152102_thread_comments",
      isUnique: false,
      name: "comments_thread_id_idx",
      tableName: "comments",
    },
  ],
} satisfies OnlineMigrationEntry;
