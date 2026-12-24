/**
 * The ways into stella, in the one order every surface offers them. Single
 * sign-on leads: a firm that has it expects its people to use it. The
 * providers follow, and email is there for everyone else. A surface leaves
 * out what the server does not offer; it never sorts.
 */
export const SIGN_IN_OPTIONS = [
  "sso",
  "google",
  "microsoft",
  "apple",
  "email",
] as const;

export type SignInOption = (typeof SIGN_IN_OPTIONS)[number];
