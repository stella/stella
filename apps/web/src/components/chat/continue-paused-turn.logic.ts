import { Result } from "better-result";

import type { ChatSendGate } from "@/components/chat/chat-send-gate";

type ContinuePausedTurnOptions = {
  /** A generated draft is being saved: the chat takes no new turn then. */
  draftSaving?: boolean | undefined;
  sendGate: Pick<ChatSendGate, "ensureAvailable">;
  /** The composer's model and Run on choices still landing. */
  awaitPendingSelection: () => Promise<Result<void, unknown>>;
  continueTurn: () => void | PromiseLike<void>;
};

/**
 * Continue a paused turn under the guards a typed message passes: not while a
 * generated draft is being saved, only once AI is available, and only after
 * the composer's pending choices are stored, so the next turn runs on them.
 * Returns whether the turn was continued.
 */
export const continuePausedTurnWhenReady = async ({
  draftSaving = false,
  sendGate,
  awaitPendingSelection,
  continueTurn,
}: ContinuePausedTurnOptions): Promise<boolean> => {
  if (draftSaving || !(await sendGate.ensureAvailable())) {
    return false;
  }
  if (Result.isError(await awaitPendingSelection())) {
    return false;
  }
  await continueTurn();
  return true;
};
