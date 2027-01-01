import { Result } from "better-result";

import type { QuickDictationPhase } from "@/native/quick-dictation";

/** What `signOut` is told of the dictations it deletes. */
export type KeptDictationsAtSignOut = "none" | "agreed";

/**
 * Signs out, which deletes the account's dictations kept on this phone,
 * their only copy: with any there, only once the person agreed to losing
 * them (`asks`, given how many). Undefined when they stay signed in.
 */
export const signOutTelling = async <T>({
  asks,
  kept,
  quickDictation,
  signOut,
}: {
  asks: (count: number) => Promise<boolean>;
  /** How many dictations the app keeps. */
  kept: number;
  /** Where one started outside the app stands; it counts until it is opened, and when it cannot be read. */
  quickDictation: () => Promise<QuickDictationPhase>;
  signOut: (keptDictations: KeptDictationsAtSignOut) => Promise<T>;
}): Promise<T | undefined> => {
  const outside = (await Result.tryPromise(quickDictation)).unwrapOr(undefined);
  const count = kept + (outside === "idle" ? 0 : 1);
  if (count === 0) {
    return await signOut("none");
  }
  return (await asks(count)) ? await signOut("agreed") : undefined;
};
