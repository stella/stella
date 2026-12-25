import { hashKey } from "@tanstack/react-query";
import type { Query, QueryClient } from "@tanstack/react-query";
import type { AnyRouter } from "@tanstack/react-router";

import {
  claimPage,
  leaveHeldPage,
  memberOfSession,
  setPageHost,
  subscribeToPageHold,
} from "@/lib/account/page-document";
import { readPageSession } from "@/lib/auth-queries";
import { rootKeys, sessionOptions } from "@/lib/auth-query-options";
import { detached } from "@/lib/detached";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type InstallPageDocumentOptions = {
  /** The path of a sign-in or onboarding step on screen; null elsewhere. */
  authFlowStep: () => string | null;
  /** Loads `href` as a new document in place of this one. */
  openDocument: (href: string) => Promise<void>;
  /** Whether an editor holds text that is not stored. */
  isTypedTextHeld: () => boolean;
};

/**
 * Ties the document's member to the session this client keeps. Apart from the
 * state itself, so that sending a request stays free of the auth queries.
 */
export const installPageDocument = (
  queryClient: QueryClient,
  { authFlowStep, isTypedTextHeld, openDocument }: InstallPageDocumentOptions,
) => {
  const sessionHash = hashKey(rootKeys.session);
  const isSession = ({ queryHash }: Pick<Query, "queryHash">) =>
    queryHash === sessionHash;
  setPageHost({
    authFlowStep,
    isTypedTextHeld,
    openDocument,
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
  const stopListening = subscribeToPageHold(({ type }) => {
    if (type === "reopened") {
      // What the page read while it was held was refused.
      detached(
        queryClient.invalidateQueries({
          predicate: (query) => !isSession(query),
        }),
        "page-document.reopen",
      );
    }
  });
  return () => {
    stopListening();
    setPageHost(null);
  };
};

/** Claims the document for the member a page is about to show. */
export const claimPageForSession = (queryClient: QueryClient) => {
  const session = queryClient.getQueryData(sessionOptions.queryKey);
  claimPage(session ? memberOfSession(session) : null);
};

/**
 * Whoever goes on to another page leaves the held one: that page loads as a
 * new document (`requireFreshDocument`).
 */
export const endPageHoldOnNavigation = (router: Pick<AnyRouter, "subscribe">) =>
  router.subscribe("onBeforeNavigate", ({ pathChanged }) => {
    if (pathChanged) {
      leaveHeldPage();
    }
  });
