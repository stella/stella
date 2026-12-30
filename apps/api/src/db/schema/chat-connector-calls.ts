import { sql } from "drizzle-orm";
import * as p from "drizzle-orm/pg-core";

import {
  chatPlaceholderOriginPolicies,
  chatWaitingCallInputPolicies,
} from "@/api/db/rls";

import { chatThreadPlaceholders, chatThreads } from "./chat";
import { pUuid, safeUuid, timestamptz } from "./common";
import { mcpUserConnections } from "./mcp";

// A legal hold that retains the chat keeps the rows of both tables: a call's
// settled, with its arguments, and a returned value without its connection.
// After the hold ends they go with their turn or chat, as the message copies
// kept under a hold do; nothing sweeps them.

/**
 * A thread's placeholders whose value a connected service returned itself, in
 * the service's own spelling. `sourceKey` names the service as it was then:
 * the member's connection, the account it held and its address, as a digest,
 * since an address may carry a token. Only that same source gets the value
 * back. Server only, as the placeholders are; rows go with the placeholder or
 * the connection (`mcp_user_connections_end_placeholder_origins`).
 */
export const chatPlaceholderOrigins = p.pgTable(
  "chat_placeholder_origins",
  {
    threadId: safeUuid<"chatThread">("thread_id").notNull(),
    label: p.varchar({ length: 64 }).notNull(),
    number: p.bigint({ mode: "number" }).notNull(),
    sourceKey: p.varchar("source_key", { length: 64 }).notNull(),
    /** Null once the connection is removed. */
    connectionId: safeUuid<"mcpUserConnection">("connection_id"),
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
      .foreignKey({
        columns: [table.connectionId],
        foreignColumns: [mcpUserConnections.id],
        name: "chat_placeholder_origins_connection_id_fkey",
      })
      .onDelete("set null"),
    p
      .index("chat_placeholder_origins_connection_id_idx")
      .on(table.connectionId),
    ...chatPlaceholderOriginPolicies(),
  ],
);

/** `taken` once the call was answered: made or refused, it never waits again
 *  in its turn. `withdrawn` where its turn asked anew or ended while it
 *  waited; it then counts as one with nothing kept. */
export const CHAT_WAITING_CALL_STATES = [
  "waiting",
  "taken",
  "withdrawn",
] as const;

/**
 * What a call to a connected service that waits for its member's answer will
 * send, as the approval window shows it. The answered call sends exactly this
 * or is not made. A call that runs settles its row, so that the arguments go
 * out once, and leaves it without them; the row goes with the end of its turn
 * (`chat_turns_end_waiting_call_inputs`). The message keeps the call itself.
 */
export const chatWaitingCallInputs = p.pgTable(
  "chat_waiting_call_inputs",
  {
    id: pUuid<"chatWaitingCallInput">().primaryKey(),
    /** Its turn, without a key: under a hold the row outlives it. */
    turnId: safeUuid<"chatTurn">("turn_id").notNull(),
    toolCallId: p.text("tool_call_id").notNull(),
    threadId: safeUuid<"chatThread">("thread_id")
      .notNull()
      .references(() => chatThreads.id, { onDelete: "cascade" }),
    /** The service as it was when the call was shown, as in the origins. */
    sourceKey: p.varchar("source_key", { length: 64 }).notNull(),
    /** The arguments as JSON text, which keeps what `jsonb` refuses; null once
     *  the call took them. */
    inputJson: p.text("input_json"),
    state: p.varchar({ length: 16, enum: CHAT_WAITING_CALL_STATES }).notNull(),
    createdAt: timestamptz("created_at").notNull().defaultNow(),
  },
  (table) => [
    p
      .uniqueIndex("chat_waiting_call_inputs_call_uidx")
      .on(table.turnId, table.toolCallId)
      .where(sql`${table.state} <> 'withdrawn'`),
    p.check(
      "chat_waiting_call_inputs_state_check",
      sql`${table.state} IN (${sql.join(
        CHAT_WAITING_CALL_STATES.map((state) => sql.raw(`'${state}'`)),
        sql`, `,
      )})`,
    ),
    p.check(
      "chat_waiting_call_inputs_waiting_check",
      sql`${table.state} <> 'waiting' OR ${table.inputJson} IS NOT NULL`,
    ),
    p
      .index("chat_waiting_call_inputs_thread_id_idx")
      .on(table.threadId, table.turnId, table.toolCallId),
    ...chatWaitingCallInputPolicies(),
  ],
);
