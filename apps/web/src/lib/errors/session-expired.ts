import { ORGANIZATION_SIGN_IN_REQUIRED_CODE } from "@stll/api-contract/sso-entry";

import { getCoreTranslator } from "@/i18n/translator";
import { isChoosingOrganization } from "@/lib/account/page-document";
import { pageNotices } from "@/lib/account/page-notices";
import type { PageNotice } from "@/lib/account/page-notices";
import { APIError, isSessionRefusal } from "@/lib/errors/api";
import { AuthClientError } from "@/lib/errors/auth";
import { getOauthHashFragment } from "@/lib/oauth-provider";
import { openIsolatedWindow } from "@/lib/open-isolated-window";
import { isAuthFlowPathname, normalizeRedirectTo } from "@/lib/redirect";

export const closeSessionExpiredNotice = (): void => {
  pageNotices.setState({ expired: null });
};

/** Whether the page tells that the server takes nothing from it until somebody
 *  signs in. The notice goes with the next read that finds a member. */
export const isSessionExpiredShown = (): boolean =>
  pageNotices.getState().expired !== null;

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

export const isOrganizationSignInRequired = (error: unknown): boolean =>
  (APIError.is(error) || AuthClientError.is(error)) &&
  error.status === 403 &&
  error.code === ORGANIZATION_SIGN_IN_REQUIRED_CODE;

// The notice shown before anything on the page had failed.
let toldEarly: PageNotice | null = null;

/** The same notice before anything on the page has failed; one that is
 *  already there stays. */
export const tellSessionEnded = (): void => {
  if (
    !isSessionExpected ||
    pageNotices.getState().expired !== null ||
    isAuthFlowPathname(window.location.pathname) ||
    isChoosingOrganization()
  ) {
    return;
  }
  showExpiredNotice();
  toldEarly = pageNotices.getState().expired;
};

/** The server took the session after all: only that early notice goes. */
export const takeBackSessionEnded = (): void => {
  if (pageNotices.getState().expired === toldEarly) {
    closeSessionExpiredNotice();
  }
};

const showExpiredNotice = () => {
  const t = getCoreTranslator();
  pageNotices.setState({
    expired: {
      compact: true,
      title: t("session.expired"),
      description: t("session.expiredDescription"),
      action: { label: t("session.signIn"), onClick: openSignIn },
    },
  });
};

/**
 * Shows the one notice for every failure of an expired session and answers
 * whether it did, so the caller drops its own toast. The page is left alone:
 * nothing navigates and nothing runs again, the person decides when to save.
 */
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
  if (!needsAnotherSignIn) {
    showExpiredNotice();
    return true;
  }
  const t = getCoreTranslator();
  pageNotices.setState({
    expired: {
      compact: false,
      title: t("session.sso.different"),
      description: undefined,
      action: {
        label: t("session.signIn"),
        onClick: () =>
          openAnotherSignIn(
            window.location.pathname +
              window.location.search +
              window.location.hash,
          ),
      },
    },
  });
  return true;
};
