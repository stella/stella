import { SSO_SIGN_IN_REQUIRED_CODE } from "@stll/api-contract/sso-entry";
import { stellaToast } from "@stll/ui/toast";

import {
  SSO_MEMBER_REAUTH,
  SSO_SEARCH_PARAM,
} from "@/features/sso/sso-sign-in.logic";
import { getCoreTranslator } from "@/i18n/translator";
import { APIError } from "@/lib/errors/api";
import { openIsolatedWindow } from "@/lib/open-isolated-window";
import { isAuthFlowPathname, normalizeRedirectTo } from "@/lib/redirect";

const SSO_REQUIRED_TOAST_ID = "sso-sign-in-required";

export const isSsoSignInRequiredError = (error: unknown): boolean =>
  APIError.is(error) &&
  error.status === 403 &&
  error.code === SSO_SIGN_IN_REQUIRED_CODE;

const buildSsoReauthUrl = (redirectPath: string): string =>
  `/auth?${new URLSearchParams({
    [SSO_SEARCH_PARAM]: SSO_MEMBER_REAUTH,
    redirectTo: redirectPath,
  }).toString()}`;

/**
 * Surfaces one persistent notice when the active organization requires an
 * SSO-created session, letting the member re-authenticate into that
 * organization without signing out of their other organizations.
 */
export const notifySsoSignInRequired = (error: unknown): boolean => {
  if (
    !isSsoSignInRequiredError(error) ||
    isAuthFlowPathname(window.location.pathname)
  ) {
    return false;
  }
  const t = getCoreTranslator();
  stellaToast.add({
    id: SSO_REQUIRED_TOAST_ID,
    title: t("session.sso.signInRequiredTitle"),
    description: t("session.sso.signInRequiredDescription"),
    type: "warning",
    timeout: 0,
    action: {
      label: t("session.sso.continueWithSso"),
      onClick: () => {
        const redirectPath = normalizeRedirectTo(
          window.location.pathname + window.location.search,
        );
        openIsolatedWindow(buildSsoReauthUrl(redirectPath));
      },
    },
  });
  return true;
};
