import { lazy, Suspense } from "react";

import { getRouteApi, useLocation } from "@tanstack/react-router";
import { panic } from "better-result";

import { useMountEffect } from "@stll/ui/effects";

import { SIGN_IN_MODE } from "@/components/auth/sign-in-mode";
import { SignInPanel } from "@/components/auth/sign-in-panel";
import { forgetFrameHints } from "@/lib/account/presentation-prefs/frame-hints";
import { detached } from "@/lib/detached";
import { isAcceptInvitationRedirect } from "@/lib/redirect";

import {
  OrganizationSignIn,
  SsoErrorScreen,
} from "./-components/sso-organization-screens";
import { getOauthPostLoginRedirectTo, signInScreen } from "./-index.logic";
import { SignInShell } from "./-index.pending";

const route = getRouteApi("/auth/");

const DevQuickStartButton = import.meta.env.DEV
  ? lazy(async () => {
      const module =
        await import("@/routes/auth/-components/dev-quick-start-button");
      return { default: module.DevQuickStartButton };
    })
  : null;

export function SignInPage() {
  // Another account may sign in here while this one still is.
  useMountEffect(() => {
    detached(forgetFrameHints(), "sign-in.forget-frame-hints");
  });
  const defaultRedirectTo = route.useSearch({
    select: (s) => s.redirectTo ?? "/",
  });
  const entryMethod = route.useSearch({ select: (s) => s.method });
  const mode = route.useSearch({
    select: (s) =>
      s.reauth ? SIGN_IN_MODE.reauthenticate : SIGN_IN_MODE.signIn,
  });
  const initialProvider = route.useSearch({ select: (s) => s.provider });
  const screen = route.useSearch({
    select: (s) => signInScreen({ sso: s.sso, error: s.error }),
  });
  const providerStart = route.useSearch({
    select: (s) => s.ssoStart !== undefined,
  });
  const location = useLocation({
    select: ({ hash, searchStr }) => ({ hash, searchStr }),
  });
  const redirectTo = getOauthPostLoginRedirectTo(location) ?? defaultRedirectTo;

  switch (screen.type) {
    case "organization":
      return (
        <SignInShell>
          <OrganizationSignIn
            providerStart={providerStart}
            redirectTo={redirectTo}
            source={screen.source}
          />
        </SignInShell>
      );
    case "ssoError":
      return (
        <SignInShell>
          <SsoErrorScreen
            code={screen.code}
            redirectTo={redirectTo}
            source={screen.source}
          />
        </SignInShell>
      );
    case "options":
      return (
        <SignInShell>
          <SignInPanel
            emailEntry={
              mode === SIGN_IN_MODE.reauthenticate ? "choose" : "discover"
            }
            entryMethod={entryMethod}
            mode={mode}
            initialProvider={initialProvider}
            professionalUse="frame"
            redirectTo={redirectTo}
            reserveInvitationHint={isAcceptInvitationRedirect(
              defaultRedirectTo,
            )}
            singleSignOn="offered"
          />
          {DevQuickStartButton === null ? null : (
            <Suspense fallback={null}>
              <DevQuickStartButton redirectTo={redirectTo} />
            </Suspense>
          )}
        </SignInShell>
      );
    default:
      screen satisfies never;
      return panic("Unhandled sign-in screen");
  }
}
