import type { QueryClient } from "@tanstack/react-query";
import type {
  HistoryLocation,
  ParsedLocation,
  RouterHistory,
} from "@tanstack/react-router";
import { Result } from "better-result";

import { withTimeout } from "@stll/concurrency/with-timeout";
import { Temporal } from "@stll/time";

import { isWorkHeld } from "@/hooks/open-work-flag";
import { connectOpenPage } from "@/lib/account/held-step";
import {
  isDocumentEnding,
  isPageHeld,
  readPageMember,
} from "@/lib/account/page-document";
import { getAnalytics } from "@/lib/analytics/provider";
import { readPageSession } from "@/lib/auth-queries";
import { tellSessionEnded } from "@/lib/errors/session-expired";
import { isAuthFlowPathname } from "@/lib/redirect";

/** For how long an answer that the page's member is signed in counts. */
const ANSWER_COUNTS_MS = 30_000;
const ANSWER_WAIT_MS = 1000;

/**
 * A page with unsaved work stays when another one is chosen and nobody is
 * signed in any more: the next page would be refused. Installed before any
 * editor's own question. Only a clear answer keeps the page; no answer lets
 * the person go on.
 */
export const keepPageOnceSignedOut = (
  history: Pick<RouterHistory, "block">,
  queryClient: QueryClient,
  now: () => number = () => Temporal.Now.instant().epochMilliseconds,
) => {
  let answered: { member: unknown; at: number } | undefined;
  let asking: Promise<boolean> | undefined;
  let lastMove: object | undefined;

  const isMemberGone = async (): Promise<boolean> => {
    const member = readPageMember();
    const session = await Result.tryPromise(
      async () =>
        // Not through the query: the page would act on "nobody" by itself.
        await withTimeout(
          async () =>
            await readPageSession(queryClient, { bypassCookieCache: true }),
          { label: "Asking who is signed in", timeoutMs: ANSWER_WAIT_MS },
        ),
    );
    asking = undefined;
    if (session.isErr()) {
      getAnalytics().captureError(session.error, {
        fingerprintKey: "page-leave-check:read",
        scope: { type: "handler", handlerId: "page-leave-check.read" },
      });
      return false;
    }
    if (session.value === null) {
      tellSessionEnded();
      return true;
    }
    answered = { member, at: now() };
    // Held now, with its own notice, as without an organization. A page that
    // holds no text has none and goes.
    return isPageHeld() && !isDocumentEnding();
  };

  return history.block({
    enableBeforeUnload: false,
    blockerFn: async ({ action, currentLocation, nextLocation }) => {
      const move = {};
      // Back and Forward have moved the address already: they always go on.
      const isInHistory = action !== "PUSH" && action !== "REPLACE";
      const isSamePage = currentLocation.pathname === nextLocation.pathname;
      // The page changes its own view also while a move waits for its answer.
      lastMove = isSamePage && !isInHistory ? lastMove : move;
      const member = readPageMember();
      if (
        isInHistory ||
        isSamePage ||
        member === null ||
        isPageHeld() ||
        isDocumentEnding() ||
        isAuthFlowPathname(nextLocation.pathname) ||
        !isWorkHeld(queryClient) ||
        (answered?.member === member && now() - answered.at < ANSWER_COUNTS_MS)
      ) {
        return false;
      }
      asking ??= isMemberGone();
      // The last of several moves counts.
      return (await asking) || move !== lastMove;
    },
  });
};

const pageOf = ({ pathname, searchStr }: ParsedLocation) =>
  `${pathname}${searchStr}`;

const inHistory = (location: ParsedLocation): HistoryLocation => ({
  hash: location.hash === "" ? "" : `#${location.hash}`,
  href: location.href,
  pathname: location.pathname,
  search: location.searchStr,
  state: location.state,
});

/** A guard's answer: true keeps the page. The router types it as `any`. */
type PageGuard = {
  blockerFn: (step: {
    action: "PUSH";
    currentLocation: HistoryLocation;
    nextLocation: HistoryLocation;
  }) => Promise<boolean> | boolean;
};

/** What of the router tells where a step leads, and from where. */
type StepRouter = {
  history: { _getBlockers: () => readonly PageGuard[] };
  latestLocation: ParsedLocation;
  state: { resolvedLocation?: ParsedLocation | undefined };
};

/** Lets a step that waited ask the page again before it takes it away: the
 *  router itself asks only as the step begins. */
export const askAgainAfterWait = (
  router: StepRouter,
  queryClient: QueryClient,
): void => {
  connectOpenPage({
    // Also when only the search changes: an editor may live in a part of the
    // page that the search opens. The editors' own guards then decide.
    isLeft: () =>
      router.state.resolvedLocation === undefined ||
      pageOf(router.state.resolvedLocation) !== pageOf(router.latestLocation),
    holdsWork: () => isWorkHeld(queryClient),
    askToLeave: async (signal) => {
      const shown = router.state.resolvedLocation;
      if (shown === undefined) {
        return true;
      }
      const nextLocation = inHistory(router.latestLocation);
      for (const { blockerFn } of router.history._getBlockers()) {
        // Replaced while the editor before this one decided.
        signal.throwIfAborted();
        const isKept = await blockerFn({
          action: "PUSH",
          currentLocation: inHistory(shown),
          nextLocation,
        });
        if (isKept) {
          return false;
        }
      }
      return true;
    },
  });
};
