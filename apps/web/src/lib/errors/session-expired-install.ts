import { hashKey } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";

import { memberOfSession } from "@/lib/account/page-hold";
import { setPageMember } from "@/lib/account/page-member";
import { rootKeys, sessionOptions } from "@/lib/auth-query-options";
import { closeSessionExpiredNotice } from "@/lib/errors/session-expired";

/**
 * Tracks the session read: a member's session clears the notice. Apart from
 * the notice itself so `user-toast`, which shared views import, stays free of
 * the auth client.
 */
export const installSessionExpiredNotice = (queryClient: QueryClient) => {
  const sessionHash = hashKey(rootKeys.session);
  const readMember = () => {
    const current = queryClient.getQueryData(sessionOptions.queryKey);
    return current ? memberOfSession(current) : null;
  };
  setPageMember(readMember());
  return queryClient.getQueryCache().subscribe((event) => {
    const member = event.query.queryHash === sessionHash ? readMember() : null;
    if (member === null) {
      return;
    }
    setPageMember(member);
    if (event.type === "updated" && event.action.type === "success") {
      closeSessionExpiredNotice();
    }
  });
};
