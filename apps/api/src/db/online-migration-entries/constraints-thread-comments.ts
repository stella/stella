import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-thread-comments",
  introducedBy: "20261226110000_thread_comments",
  lifecycle: "pending",
  type: "constraints",
  values: [
    { tableName: "comments", constraintName: "comments_thread_fk" },
    { tableName: "comments", constraintName: "comments_message_fk" },
    { tableName: "comments", constraintName: "comments_parent_check" },
    {
      tableName: "comment_mentions",
      constraintName: "comment_mentions_comment_id_fk",
    },
  ],
} satisfies OnlineMigrationEntry;
