import { hashKey } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

import { pageNotices } from "@/lib/account/page-notices";
import type { PageNotice } from "@/lib/account/page-notices";
import { rootKeys, sessionOptions } from "@/lib/auth-query-options";
import {
  closeSessionExpiredNotice,
  expectSession,
} from "@/lib/errors/session-expired";

/**
 * Tracks the session read: a member's session clears the notice. Apart from
 * the notice itself so `user-toast`, which shared views import, stays free of
 * the auth client.
 */
export const installSessionExpiredNotice = (queryClient: QueryClient) => {
  const sessionHash = hashKey(rootKeys.session);
  // Session refresh alone does not establish access to this organization.
  // Both member reads pass the server's organization SSO guard.
  const protectedReads = new Set([
    hashKey(rootKeys.role),
    hashKey(rootKeys.activeMember),
  ]);
  const pending = new WeakMap<object, PageNotice | null>();
  const hasMember = () => {
    const session = queryClient.getQueryData(sessionOptions.queryKey);
    return session !== undefined && session !== null;
  };
  expectSession(hasMember());
  const stop = queryClient.getQueryCache().subscribe((event) => {
    if (event.type === "updated" && protectedReads.has(event.query.queryHash)) {
      const { sso } = pageNotices.getState();
      if (event.action.type === "fetch") {
        pending.set(event.query, sso);
      } else if (
        event.action.type === "success" &&
        event.action.manual !== true
      ) {
        if (sso !== null && pending.get(event.query) === sso && hasMember()) {
          pageNotices.setState({ sso: null });
        }
        pending.delete(event.query);
      }
      return;
    }
    if (event.query.queryHash !== sessionHash || !hasMember()) {
      return;
    }
    expectSession(true);
    if (event.type === "updated" && event.action.type === "success") {
      closeSessionExpiredNotice();
    }
  });
  return () => {
    stop();
    expectSession(false);
  };
};
