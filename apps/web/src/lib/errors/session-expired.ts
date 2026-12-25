import { stellaToast } from "@stll/ui/toast";

import { getCoreTranslator } from "@/i18n/translator";
import { APIError, isSessionRefusal } from "@/lib/errors/api";
import { AuthClientError } from "@/lib/errors/auth";
import { openIsolatedWindow } from "@/lib/open-isolated-window";
import { isAuthFlowPathname, normalizeRedirectTo } from "@/lib/redirect";

const SESSION_EXPIRED_TOAST_ID = "session-expired";

export const closeSessionExpiredNotice = (): void => {
  stellaToast.close(SESSION_EXPIRED_TOAST_ID);
};

// Whether this page has read a member's session. A read that finds nobody
// later leaves it: the page may still hold what that member typed. A visitor
// who never signed in has no session to lose.
let isSessionExpected = false;

export const expectSession = (expected: boolean): void => {
  isSessionExpected = expected;
};

const isSessionRejection = (error: unknown): boolean =>
  (APIError.is(error) || AuthClientError.is(error)) && isSessionRefusal(error);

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
export const notifySessionExpired = (error: unknown): boolean => {
  if (
    !isSessionExpected ||
    !isSessionRejection(error) ||
    isAuthFlowPathname(window.location.pathname)
  ) {
    return false;
  }
  const t = getCoreTranslator();
  stellaToast.add({
    id: SESSION_EXPIRED_TOAST_ID,
    title: t("session.expired"),
    description: t("session.expiredDescription"),
    type: "warning",
    timeout: 0,
    action: { label: t("session.signIn"), onClick: openSignIn },
  });
  return true;
};
