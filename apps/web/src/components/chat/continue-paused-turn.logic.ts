import { Result } from "better-result";

type ContinuePausedTurnOptions = {
  /** A generated draft is being saved: the chat takes no new turn then. */
  draftSaving?: boolean | undefined;
  /** The composer's model and Run on choices still landing. */
  awaitPendingSelection: () => Promise<Result<void, unknown>>;
  continueTurn: () => void | PromiseLike<void>;
};

/**
 * Continue a paused turn under the guards a typed message passes: not while a
 * generated draft is being saved, and only after the composer's pending
 * choices are stored, so the next turn runs on them. The session asks whether
 * a turn can start there. Returns whether the turn was handed to it.
 */
export const continuePausedTurnWhenReady = async ({
  draftSaving = false,
  awaitPendingSelection,
  continueTurn,
}: ContinuePausedTurnOptions): Promise<boolean> => {
  if (draftSaving) {
    return false;
  }
  if (Result.isError(await awaitPendingSelection())) {
    return false;
  }
  await continueTurn();
  return true;
};
