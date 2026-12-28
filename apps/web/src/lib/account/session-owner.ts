/**
 * Whose session a tab last read. The frame's rules name it too, and the
 * browser tests load those outside the app, so this file imports nothing.
 */

/** How a tab learned that nobody is signed in. */
export const SESSION_END = {
  /** A read found no session: it expired, or ended elsewhere. */
  observed: "observed",
  /** The person signed out in this browser. */
  signedOut: "signed-out",
} as const;

export type AuthQueryOwner =
  | { readonly userId: string; readonly organizationId: string | null }
  | {
      readonly userId: null;
      readonly organizationId: null;
      readonly end: (typeof SESSION_END)[keyof typeof SESSION_END];
    };
