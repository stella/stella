import { TaggedError } from "better-result";

class EditConfirmationError extends TaggedError("EditConfirmationError")<{
  message: string;
}> {}

/** How long the room may take to confirm this editor's edits. */
const EDIT_CONFIRMATION_TIMEOUT_MS = 10_000;

type Timer = ReturnType<typeof setTimeout>;

const neverConfirmed = () =>
  new EditConfirmationError({
    message: "The room ended before it confirmed this editor's edits.",
  });

/**
 * The edits of this editor the room has not confirmed yet. The room stores an
 * edit before it confirms it.
 */
export const createUnconfirmedEdits = () => {
  let batches = 0;
  let isAbandoned = false;
  const waiting = new Map<
    () => void,
    { reject: (error: EditConfirmationError) => void; timer: Timer }
  >();

  return {
    /** The room tells after every edit and answer how many are left. */
    report: (left: number): void => {
      batches = left;
      if (left > 0) {
        return;
      }
      for (const [resolve, { timer }] of waiting) {
        clearTimeout(timer);
        resolve();
      }
      waiting.clear();
    },
    isAny: (): boolean => batches > 0,
    /** The room is gone: what it has not confirmed by now it never will. */
    abandon: (): void => {
      isAbandoned = true;
      for (const { reject, timer } of waiting.values()) {
        clearTimeout(timer);
        reject(neverConfirmed());
      }
      waiting.clear();
    },
    /** Resolves once the room holds every edit made so far. */
    confirmed: async (): Promise<void> => {
      if (batches === 0) {
        return;
      }
      await new Promise<void>((resolve, reject) => {
        if (isAbandoned) {
          reject(neverConfirmed());
          return;
        }
        const timer = setTimeout(() => {
          waiting.delete(resolve);
          reject(
            new EditConfirmationError({
              message:
                "Timed out while the room confirmed this editor's edits.",
            }),
          );
        }, EDIT_CONFIRMATION_TIMEOUT_MS);
        waiting.set(resolve, { reject, timer });
      });
    },
  };
};

export type UnconfirmedEdits = ReturnType<typeof createUnconfirmedEdits>;
