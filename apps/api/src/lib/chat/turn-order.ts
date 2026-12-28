import { sql } from "drizzle-orm";

import { chatTurns } from "@/api/db/schema";

/**
 * The order of a thread's turns, the one place that states it.
 *
 * A turn's `ordinal` is its position by acceptance, assigned by the database
 * under the thread's lock, so a later turn always has the larger one. A
 * turn's start time does not order turns: it is its transaction's start, and
 * a transaction that started first can take the thread's lock second.
 *
 * `NULLS LAST` and `NULLS FIRST` state no case, since every turn has a
 * position: they name the order `chat_turns_thread_ordinal_uidx` is stored in,
 * without which Postgres does not read the order from that index.
 */
export const NEWEST_CHAT_TURN_FIRST = [
  sql`${chatTurns.ordinal} DESC NULLS LAST`,
] as const;

/** A thread's turns in the order they were accepted. */
export const OLDEST_CHAT_TURN_FIRST = [
  sql`${chatTurns.ordinal} ASC NULLS FIRST`,
] as const;
