import { useSearch } from "@tanstack/react-router";

import { SignInPanelPending } from "@/components/auth/sign-in-panel-face.pending";
import { PendingText } from "@/components/pending-text";
import { framePendingView } from "@/routes/-pending-view.logic";

import { SignInShell } from "./-index.pending";

/** Signing in again stands where signing in does. */
export const ReauthenticateShell = SignInShell;

const ReauthenticatePendingView = () => {
  const redirectTo = useSearch({
    strict: false,
    select: (search) => search.redirectTo,
  });
  return (
    <ReauthenticateShell>
      <SignInPanelPending
        professionalUse="frame"
        reason={
          <PendingText
            barClassName="w-48"
            id="session.reauthenticationRequired"
          />
        }
        redirectTo={typeof redirectTo === "string" ? redirectTo : "/"}
        singleSignOn="offered"
      />
    </ReauthenticateShell>
  );
};

export const ReauthenticatePending = framePendingView(
  ReauthenticatePendingView,
);
