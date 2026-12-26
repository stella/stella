import type { OnlineMigrationEntry } from "../online-migration-entry";

const INTRODUCED_BY = "20261226095500_notification_item_index";

export default {
  id: "indexes-notifications-item-idx",
  introducedBy: INTRODUCED_BY,
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "notifications_item_idx" ON public."notifications" USING btree ("user_id", "organization_id", "entity_type", "entity_id", "created_at", "id") WHERE "in_inbox"',
      definitionBody:
        "ON public.notifications USING btree (user_id, organization_id, entity_type, entity_id, created_at, id) WHERE in_inbox",
      introducedBy: INTRODUCED_BY,
      isUnique: false,
      name: "notifications_item_idx",
      tableName: "notifications",
    },
  ],
} satisfies OnlineMigrationEntry;
