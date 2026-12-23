import { panic } from "better-result";

import { useClientAuthStatus } from "@/hooks/use-client-auth-status";
import { usePresentationPrefs } from "@/lib/account/presentation-prefs/provider";
import type { AuthenticatedUser } from "@/lib/authenticated-user-context";

/**
 * Whom a public page is drawn for. `member-loading` is a browser that was a
 * member's last time and whose session is still being read: the page holds
 * the member's layout in placeholders instead of offering an account.
 */
export type PublicAudience =
  | { type: "visitor" }
  | { type: "member-loading" }
  | { type: "member"; user: AuthenticatedUser };

/**
 * The audience from the first paint on. The server and hydration read the
 * same preference cookie, so the page does not change sides when the session
 * answers, unless the browser signed in or out since. It decides only what is
 * drawn; every account gate still asks the session itself.
 */
export const usePublicAudience = (): PublicAudience => {
  const authStatus = useClientAuthStatus();
  const { prefs } = usePresentationPrefs();
  switch (authStatus.status) {
    case "authenticated":
      return { type: "member", user: authStatus.user };
    case "checking":
      return prefs.audienceHint === "member"
        ? { type: "member-loading" }
        : { type: "visitor" };
    case "anonymous":
    case "unavailable":
      return { type: "visitor" };
    default:
      authStatus satisfies never;
      return panic("Unhandled session status");
  }
};
