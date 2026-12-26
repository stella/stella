import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "constraints-notification-comment",
  introducedBy: "20261226092500_notification_comment",
  lifecycle: "pending",
  type: "constraints",
  values: [
    {
      tableName: "notifications",
      constraintName: "notifications_comment_id_comments_id_fkey",
    },
  ],
} satisfies OnlineMigrationEntry;
