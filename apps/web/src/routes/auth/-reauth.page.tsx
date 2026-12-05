import { getRouteApi } from "@tanstack/react-router";
import { useTranslations } from "use-intl";

import { SIGN_IN_MODE } from "@/components/auth/sign-in-mode";
import { SignInPanel } from "@/components/auth/sign-in-panel";

import { ReauthenticateShell } from "./-reauth.pending";

const route = getRouteApi("/auth/reauth");

export function ReauthenticatePage() {
  const t = useTranslations();
  const redirectTo = route.useSearch({ select: (search) => search.redirectTo });
  return (
    <ReauthenticateShell message={t("session.reauthenticationRequired")}>
      {/* A member who signs in through their organization's provider
          reauthenticates there too: the provider's sign-in is the fresh
          proof of identity this page asks for. */}
      <SignInPanel
        mode={SIGN_IN_MODE.reauthenticate}
        redirectTo={redirectTo}
        singleSignOn="offered"
      />
    </ReauthenticateShell>
  );
}
