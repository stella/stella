import { Result } from "better-result";

import type { QuickDictationPhase } from "@/native/quick-dictation";
import type { HeldDictations } from "@/state/kept-dictations";

/** What `signOut` is told of the dictations it deletes. */
export type KeptDictationsAtSignOut = "none" | "agreed";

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
  signOut,
}: {
  asks: (count: HeldDictations) => Promise<boolean>;
  /** What the app holds, kept or in hand. */
  kept: () => Promise<HeldDictations>;
  /** Where one started outside the app stands; it counts until it is opened. */
  quickDictation: () => Promise<QuickDictationPhase>;
  signOut: (keptDictations: KeptDictationsAtSignOut) => Promise<T>;
}): Promise<T | undefined> => {
  const [held, outside] = await Promise.all([
    kept(),
    Result.tryPromise(quickDictation),
  ]);
  const count =
    held === "unknown" || outside.isErr()
      ? "unknown"
      : held + (outside.value === "idle" ? 0 : 1);
  if (count === 0) {
    return await signOut("none");
  }
  return (await asks(count)) ? await signOut("agreed") : undefined;
};
