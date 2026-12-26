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

type RoomAnswers =
  /** The room confirms edits; `batches` are still to be. */
  | { type: "expected"; batches: number }
  /** The room is gone: what it has not confirmed by now it never will. */
  | { type: "over" };

/**
 * The edits of this editor the room has not confirmed yet. The room stores an
 * edit before it confirms it.
 */
export const createUnconfirmedEdits = () => {
  let answers: RoomAnswers = { type: "expected", batches: 0 };
  const waiting = new Map<
    () => void,
    { reject: (error: EditConfirmationError) => void; timer: Timer }
  >();

  return {
    /** The room tells after every edit and answer how many are left. */
    report: (batches: number): void => {
      if (answers.type === "over") {
        return;
      }
      answers = { type: "expected", batches };
      if (batches > 0) {
        return;
      }
      for (const [resolve, { timer }] of waiting) {
        clearTimeout(timer);
        resolve();
      }
      waiting.clear();
    },
    /** Whether an edit may be missing from the room, for all this one knows. */
    isAny: (): boolean => answers.type === "over" || answers.batches > 0,
    /** Whether the room is gone, and confirms nothing any more. */
    isAbandoned: (): boolean => answers.type === "over",
    abandon: (): void => {
      answers = { type: "over" };
      for (const { reject, timer } of waiting.values()) {
        clearTimeout(timer);
        reject(neverConfirmed());
      }
      waiting.clear();
    },
    /** Resolves once the room holds every edit made so far. */
    confirmed: async (): Promise<void> => {
      if (answers.type === "expected" && answers.batches === 0) {
        return;
      }
      await new Promise<void>((resolve, reject) => {
        if (answers.type === "over") {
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
