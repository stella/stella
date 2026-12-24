import { hashKey } from "@tanstack/react-query";
import type { Query, QueryClient } from "@tanstack/react-query";
import type { AnyRouter } from "@tanstack/react-router";

import {
  holdPageOnlyFor,
  leaveHeldPage,
  memberOfSession,
  setHoldablePage,
  subscribeToPageHold,
} from "@/lib/account/page-hold";
import { readPageSession } from "@/lib/auth-queries";
import { rootKeys, sessionOptions } from "@/lib/auth-query-options";
import { detached } from "@/lib/detached";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type InstallPageHoldOptions = {
  /** Whether the page on screen is a sign-in or onboarding step. */
  isAuthFlowPage: () => boolean;
};

/**
 * Ties the page's hold to the session this client keeps. Apart from the hold
 * itself, so that sending a request stays free of the auth queries.
 */
export const installPageHold = (
  queryClient: QueryClient,
  { isAuthFlowPage }: InstallPageHoldOptions,
) => {
  const sessionHash = hashKey(rootKeys.session);
  const isSession = ({ queryHash }: Pick<Query, "queryHash">) =>
    queryHash === sessionHash;
  setHoldablePage({
    isAuthFlowPage,
    readSession: async () =>
      await queryClient.query(
        resourceQueryOptions(
          {
            ...sessionOptions,
            queryFn: async () =>
              await readPageSession(queryClient, { bypassCookieCache: true }),
            staleTime: 0,
          },
          { type: "independent" },
        ),
      ),
  });
  const stopWatchingSession = queryClient.getQueryCache().subscribe((event) => {
    if (isSession(event.query)) {
      const session = queryClient.getQueryData(sessionOptions.queryKey);
      holdPageOnlyFor(session ? memberOfSession(session) : null);
    }
  });
  const stopListening = subscribeToPageHold(({ type }) => {
    if (type === "reopened") {
      // What the page read while it was held was refused.
      detached(
        queryClient.invalidateQueries({
          predicate: (query) => !isSession(query),
        }),
        "page-hold.reopen",
      );
    }
  });
  return () => {
    stopWatchingSession();
    stopListening();
    setHoldablePage(null);
  };
};

/**
 * Whoever goes on to another page leaves the held one. The root reads the
 * session (`finishPageMove`) before that page asks who is signed in.
 */
export const endPageHoldOnNavigation = (router: Pick<AnyRouter, "subscribe">) =>
  router.subscribe("onBeforeNavigate", ({ pathChanged }) => {
    if (pathChanged) {
      leaveHeldPage();
    }
  });
