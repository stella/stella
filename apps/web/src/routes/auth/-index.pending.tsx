import type { PropsWithChildren } from "react";

import { useSearch } from "@tanstack/react-router";

import { SignInPanelPending } from "@/components/auth/sign-in-panel-face.pending";
import { SIGN_IN_ENTRY_METHOD } from "@/components/auth/sign-in-panel.logic";
import {
  isAcceptInvitationRedirect,
  normalizeRedirectTo,
} from "@/lib/redirect";
import { framePendingView } from "@/routes/-pending-view.logic";

import { SsoScreenPending } from "./-components/sso-organization-screens.pending";
import { signInScreen } from "./-index.logic";

export const SignInShell = ({ children }: PropsWithChildren) => (
  <div className="flex w-full max-w-md flex-col gap-4">{children}</div>
);

export const SignInPending = framePendingView(() => {
  const { method, redirectTo, screen } = useSearch({
    strict: false,
    select: (search) => ({
      method: search.method,
      redirectTo: search.redirectTo,
      screen: signInScreen({
        sso: typeof search.sso === "string" ? search.sso : undefined,
        error: typeof search.error === "string" ? search.error : undefined,
      }).type,
    }),
  });
  if (screen !== "options") {
    return (
      <SignInShell>
        <SsoScreenPending />
      </SignInShell>
    );
  }
  // The cold request cannot see a signed OAuth fragment that overrides this
  // search target. Reserve the hint without stating which destination won.
  const reserveInvitationHint =
    typeof redirectTo === "string" &&
    isAcceptInvitationRedirect(normalizeRedirectTo(redirectTo));
  return (
    <SignInShell>
      <SignInPanelPending
        entryMethod={
          method === SIGN_IN_ENTRY_METHOD.password ? method : undefined
        }
        professionalUse="frame"
        reserveInvitationHint={reserveInvitationHint}
        singleSignOn="offered"
      />
    </SignInShell>
  );
});
