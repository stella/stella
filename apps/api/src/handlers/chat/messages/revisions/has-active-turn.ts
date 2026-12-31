import { and, eq } from "drizzle-orm";

import { lifecycleIn } from "@/api/db/literal-comparison";
import { chatTurns } from "@/api/db/schema";
import type { Transaction } from "@/api/db/types";
import { ACTIVE_CHAT_TURN_STATUSES } from "@/api/handlers/chat/chat-turn-state";
import type { SafeId } from "@/api/lib/branded-types";

type HasActiveTurnOptions = {
  threadId: SafeId<"chatThread">;
  tx: Transaction;
};

/** Whether a turn of the thread is not settled yet. */
export const hasActiveTurnOnTx = async ({
  threadId,
  tx,
}: HasActiveTurnOptions): Promise<boolean> => {
  const turns = await tx
    .select({ id: chatTurns.id })
    .from(chatTurns)
    .where(
      and(
        eq(chatTurns.threadId, threadId),
        lifecycleIn(chatTurns.status, ACTIVE_CHAT_TURN_STATUSES),
      ),
    )
    .limit(1);
  return turns.length > 0;
};
