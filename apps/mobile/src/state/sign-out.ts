import { Result } from "better-result";

import type { QuickDictationPhase } from "@/native/quick-dictation";
import type { HeldDictations } from "@/state/kept-dictations";

/** What `signOut` is told of the dictations it deletes. */
export type KeptDictationsAtSignOut = "none" | "agreed";

/** Sign-outs under way: Settings and the lock screen each offer one. */
let underWay = 0;

/**
 * Signs out, which deletes the account's dictations kept on this phone,
 * their only copy: with any there, only once the person agreed to losing
 * them (`asks`, given how many, or that the phone could not say). Undefined
 * when they stay signed in.
 */
export const signOutTelling = async <T>({
  asks,
  kept,
  quickDictation,
  releaseQuickDictation,
  signOut,
}: {
  asks: (count: HeldDictations) => Promise<boolean>;
  /** What the app holds, kept or in hand. */
  kept: () => Promise<HeldDictations>;
  /**
   * Keeps one from starting outside the app, and says where one stands; it
   * counts until it is opened.
   */
  quickDictation: () => Promise<QuickDictationPhase>;
  /** The last sign-out under way is over, however it ended: one may start again. */
  releaseQuickDictation: () => Promise<void>;
  signOut: (keptDictations: KeptDictationsAtSignOut) => Promise<T>;
}): Promise<T | undefined> => {
  // Held before anything is counted: one that started after would be deleted
  // without having been named.
  underWay += 1;
  const outside = await Result.tryPromise(quickDictation);
  const leave = async () => {
    const held = await kept();
    const count =
      held === "unknown" || outside.isErr()
        ? "unknown"
        : held + (outside.value === "idle" ? 0 : 1);
    if (count === 0) {
      return await signOut("none");
    }
    return (await asks(count)) ? await signOut("agreed") : undefined;
  };
  try {
    return await leave();
  } finally {
    underWay -= 1;
    if (underWay === 0) {
      // The sign-out stands as it ended, whatever this answers.
      (await Result.tryPromise(releaseQuickDictation)).unwrapOr(undefined);
    }
  }
};
