import { sql } from "drizzle-orm";

import { chatMessages, chatQueuedMessages, chatThreads } from "@/api/db/schema";

/** Whether a message of the thread was sent; a queued one was not yet. */
export const chatThreadHasSentMessages = sql<boolean>`exists (
  select 1 from ${chatMessages}
  where ${chatMessages.threadId} = ${chatThreads.id}
)`;

/**
 * Empty threads are placeholders and do not belong in chat history. One whose
 * first message still waits in its queue is not empty: the member wrote it.
 */
export const chatThreadIsListed = sql`exists (
  select 1 from ${chatMessages}
  where ${chatMessages.threadId} = ${chatThreads.id}
  union all
  select 1 from ${chatQueuedMessages}
  where ${chatQueuedMessages.threadId} = ${chatThreads.id}
)`;
