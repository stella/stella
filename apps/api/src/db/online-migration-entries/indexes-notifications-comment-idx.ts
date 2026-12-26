import type { OnlineMigrationEntry } from "../online-migration-entry";

const INTRODUCED_BY = "20261226092500_notification_comment";

export default {
  id: "indexes-notifications-comment-idx",
  introducedBy: INTRODUCED_BY,
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "notifications_comment_idx" ON public."notifications" USING btree ("comment_id") WHERE "comment_id" IS NOT NULL',
      definitionBody:
        "ON public.notifications USING btree (comment_id) WHERE (comment_id IS NOT NULL)",
      introducedBy: INTRODUCED_BY,
      isUnique: false,
      name: "notifications_comment_idx",
      tableName: "notifications",
    },
  ],
} satisfies OnlineMigrationEntry;
