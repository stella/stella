import * as p from "drizzle-orm/pg-core";

import {
  chatPlaceholderOriginPolicies,
  chatWaitingCallInputPolicies,
} from "@/api/db/rls";

import { chatThreadPlaceholders, chatThreads, chatTurns } from "./chat";
import { safeUuid, timestamptz } from "./common";
import { mcpUserConnections } from "./mcp";

/**
 * A thread's placeholders whose value a connected service returned itself, in
 * the service's own spelling. `sourceKey` names the service as it was then:
 * the member's connection, the account it held and its address, as a digest,
 * since an address may carry a token. Only that same source gets the value
 * back. Server only, as the placeholders are; rows never change, and go with
 * the placeholder or the connection.
 */
export const chatPlaceholderOrigins = p.pgTable(
  "chat_placeholder_origins",
  {
    threadId: safeUuid<"chatThread">("thread_id").notNull(),
    label: p.varchar({ length: 64 }).notNull(),
    number: p.bigint({ mode: "number" }).notNull(),
    sourceKey: p.varchar("source_key", { length: 64 }).notNull(),
    connectionId: safeUuid<"mcpUserConnection">("connection_id")
      .notNull()
      .references(() => mcpUserConnections.id, { onDelete: "cascade" }),
    value: p.text().notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.primaryKey({
      columns: [table.threadId, table.label, table.number, table.sourceKey],
      name: "chat_placeholder_origins_pkey",
    }),
    p
      .foreignKey({
        columns: [table.threadId, table.label, table.number],
        foreignColumns: [
          chatThreadPlaceholders.threadId,
          chatThreadPlaceholders.label,
          chatThreadPlaceholders.number,
        ],
        name: "chat_placeholder_origins_placeholder_fkey",
      })
      .onDelete("cascade"),
    p
      .index("chat_placeholder_origins_connection_id_idx")
      .on(table.connectionId),
    ...chatPlaceholderOriginPolicies(),
  ],
);

/**
 * What a call to a connected service that waits for its member's answer will
 * send, as the approval window shows it. The answered call sends exactly this
 * or is not made. A call that runs leaves its row without the arguments, so
 * that they go out once; the row goes with the end of its turn
 * (`chat_turns_end_waiting_call_inputs`). The message keeps the call itself.
 */
export const chatWaitingCallInputs = p.pgTable(
  "chat_waiting_call_inputs",
  {
    turnId: safeUuid<"chatTurn">("turn_id")
      .notNull()
      .references(() => chatTurns.id, { onDelete: "cascade" }),
    toolCallId: p.text("tool_call_id").notNull(),
    threadId: safeUuid<"chatThread">("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    /** The service as it was when the call was shown, as in the origins. */
    sourceKey: p.varchar("source_key", { length: 64 }).notNull(),
    /** The arguments as JSON text, which keeps what `jsonb` refuses; null once
     *  the call took them. */
    inputJson: p.text("input_json"),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p.primaryKey({
      columns: [table.turnId, table.toolCallId],
      name: "chat_waiting_call_inputs_pkey",
    }),
    p
      .index("chat_waiting_call_inputs_thread_id_idx")
      .on(table.threadId, table.toolCallId),
    ...chatWaitingCallInputPolicies(),
  ],
);
