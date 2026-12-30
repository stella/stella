import { ORGANIZATION_SIGN_IN_REQUIRED_CODE } from "@stll/api-contract/sso-entry";

import { getCoreTranslator } from "@/i18n/translator";
import { isChoosingOrganization } from "@/lib/account/page-document";
import { pageNotices } from "@/lib/account/page-notices";
import { APIError, isSessionRefusal } from "@/lib/errors/api";
import { AuthClientError } from "@/lib/errors/auth";
import { getOauthHashFragment } from "@/lib/oauth-provider";
import { openIsolatedWindow } from "@/lib/open-isolated-window";
import { isAuthFlowPathname, normalizeRedirectTo } from "@/lib/redirect";

export const closeSessionExpiredNotice = (): void => {
  pageNotices.setState({ expired: null });
};

// Whether this page has read a member's session. A read that finds nobody
// later leaves it: the page may still hold what that member typed. A visitor
// who never signed in has no session to lose.
let isSessionExpected = false;

export const expectSession = (expected: boolean): void => {
  isSessionExpected = expected;
  if (!expected) {
    pageNotices.setState({ expired: null, sso: null, twoFactor: null });
  }
};

const isSessionRejection = (error: unknown): boolean =>
  (APIError.is(error) || AuthClientError.is(error)) && isSessionRefusal(error);

export const openAnotherSignIn = (
  redirectTo: string,
  signedQuery?: string | null,
) => {
  if (signedQuery) {
    openIsolatedWindow(`/auth?reauth=1#${getOauthHashFragment(signedQuery)}`);
    return;
  }
  openIsolatedWindow(
    `/auth?reauth=1&redirectTo=${encodeURIComponent(normalizeRedirectTo(redirectTo))}`,
  );
};

const openSignIn = () => {
  const path = normalizeRedirectTo(
    window.location.pathname + window.location.search,
  );
  // A new tab, so whatever is typed on this page stays there.
  openIsolatedWindow(`/auth?redirectTo=${encodeURIComponent(path)}`);
};

/**
 * Shows the one notice for every failure of an expired session and answers
 * whether it did, so the caller drops its own toast. The page is left alone:
 * nothing navigates and nothing runs again, the person decides when to save.
 */
export const isOrganizationSignInRequired = (error: unknown): boolean =>
  (APIError.is(error) || AuthClientError.is(error)) &&
  error.status === 403 &&
  error.code === ORGANIZATION_SIGN_IN_REQUIRED_CODE;

export const notifySessionExpired = (error: unknown): boolean => {
  const needsAnotherSignIn = isOrganizationSignInRequired(error);
  if (
    !isSessionExpected ||
    (!needsAnotherSignIn && !isSessionRejection(error)) ||
    isAuthFlowPathname(window.location.pathname)
  ) {
    return false;
  }
  // The page already offers the next step for this signed-in person.
  if (!needsAnotherSignIn && APIError.is(error) && isChoosingOrganization()) {
    return true;
  }
  const t = getCoreTranslator();
  pageNotices.setState({
    expired: {
      compact: !needsAnotherSignIn,
      title: needsAnotherSignIn
        ? t("session.sso.different")
        : t("session.expired"),
      description: needsAnotherSignIn
        ? undefined
        : t("session.expiredDescription"),
      action: {
        label: t("session.signIn"),
        onClick: needsAnotherSignIn
          ? () =>
              openAnotherSignIn(
                window.location.pathname +
                  window.location.search +
                  window.location.hash,
              )
          : openSignIn,
      },
    },
  });
  return true;
};
