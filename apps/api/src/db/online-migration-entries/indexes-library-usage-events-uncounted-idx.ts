import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-library-usage-events-uncounted-idx",
  introducedBy: "20261222055806_library_usage_uncounted_index",
  lifecycle: "pending",
  type: "indexes",
  // An item's uses its all-time count has not taken yet.
  values: [
    {
      createSql: `CREATE INDEX CONCURRENTLY "library_usage_events_uncounted_idx" ON public."library_usage_events" USING btree ("organization_id", "item_kind", "item_id") WHERE NOT "all_time_counted"`,
      definitionBody:
        "ON public.library_usage_events USING btree (organization_id, item_kind, item_id) WHERE (NOT all_time_counted)",
      introducedBy: "20261222055806_library_usage_uncounted_index",
      isUnique: false,
      name: "library_usage_events_uncounted_idx",
      tableName: "library_usage_events",
    },
  ],
} satisfies OnlineMigrationEntry;
