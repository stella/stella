import type { OnlineMigrationEntry } from "../online-migration-entry";

export default {
  id: "indexes-chat-queue-holds-computer-away-expiry-idx",
  introducedBy: "20261225081418_chat_queue_hold_expiry",
  lifecycle: "pending",
  type: "indexes",
  values: [
    {
      createSql:
        'CREATE INDEX CONCURRENTLY "chat_queue_holds_computer_away_expiry_idx" ON public."chat_queue_holds" USING btree ("hold_expires_at", "thread_id") WHERE "reason" = \'computer-away\'',
      definitionBody:
        "ON public.chat_queue_holds USING btree (hold_expires_at, thread_id) WHERE (reason = 'computer-away'::text)",
      isUnique: false,
      introducedBy: "20261225081418_chat_queue_hold_expiry",
      name: "chat_queue_holds_computer_away_expiry_idx",
      tableName: "chat_queue_holds",
    },
  ],
} satisfies OnlineMigrationEntry;
