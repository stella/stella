import type { QueryClient } from "@tanstack/react-query";
import { panic } from "better-result";

import { discardBootPrefetch } from "@/boot-prefetch";
import { SESSION_CHANGE } from "@/lib/account/session-signal";
import type { SessionChange } from "@/lib/account/session-signal";
import { professionalUseOptions, sessionOptions } from "@/lib/auth-queries";
import { detached } from "@/lib/detached";
import {
  hasKeptMemberPage,
  signedInUserId,
  signOutOfTab,
} from "@/lib/session-cache-guard";

type SessionChangeListenerOptions = {
  /** Subscribes to other tabs' notes; returns the unsubscribe. */
  listen: (onSignal: (change: SessionChange) => void) => () => void;
  /** Subscribes to the page coming back from the browser's back/forward
   *  cache; returns the unsubscribe. */
  onRestore: (listener: () => void) => () => void;
  /** Whether the tab is out of view: a reload then waits until it is back. */
  isHidden: () => boolean;
  /** Subscribes to the tab coming back into view; returns the unsubscribe. */
  onVisible: (listener: () => void) => () => void;
  /** Loads the page on screen again as a new document. */
  reloadDocument: () => void;
};

/**
 * When another tab signals that the session changed, or the page comes back
 * from the back/forward cache, this tab reads its session again, past the
 * usual freshness window, right away: the storage pruning and the session
 * cache guard act on that read even out of view. A different user is taken
 * over by the session cache guard; a session that has ended leaves the page
 * where it is. A sign-out elsewhere needs no read: the member's page goes at
 * once, and the tab starts over as a new document, once, when it is next in
 * view. Nothing here signals back, so tabs never set one another off.
 */
export const installSessionChangeListener = (
  queryClient: QueryClient,
  {
    listen,
    onRestore,
    isHidden,
    onVisible,
    reloadDocument,
  }: SessionChangeListenerOptions,
) => {
  let reloadWhenVisible = false;
  let reloading = false;

  const reload = () => {
    if (reloading) {
      return;
    }
    if (isHidden()) {
      reloadWhenVisible = true;
      return;
    }
    reloading = true;
    reloadDocument();
  };

  const leaveMemberPage = async () => {
    discardBootPrefetch();
    // The page leaves with its session, and with it whatever would ask the
    // person to confirm a reload.
    await signOutOfTab(queryClient);
    reload();
  };

  const readSessionAgain = async () => {
    // The session may have changed since the document's early read left,
    // so that response must not answer this read.
    discardBootPrefetch();
    await queryClient.query({ ...sessionOptions, staleTime: 0 });
    const userId = signedInUserId(
      queryClient.getQueryData(sessionOptions.queryKey),
    );
    if (userId !== undefined) {
      await queryClient.invalidateQueries({
        queryKey: professionalUseOptions(userId).queryKey,
        refetchType: "all",
      });
    }
    return userId;
  };

  // A stored page heard no notes while it was away, so it cannot tell a
  // session that ended by itself from a sign-out.
  const readAfterRestore = async () => {
    const hadMember =
      signedInUserId(queryClient.getQueryData(sessionOptions.queryKey)) !==
        undefined || hasKeptMemberPage(queryClient);
    const userId = await readSessionAgain();
    if (hadMember && userId === undefined) {
      await leaveMemberPage();
    }
  };

  const stopListening = listen((change) => {
    switch (change) {
      case SESSION_CHANGE.signedOut:
        detached(leaveMemberPage(), "session-change.sign-out");
        return;
      case SESSION_CHANGE.updated:
        detached(readSessionAgain(), "session-change.read");
        return;
      default:
        change satisfies never;
        panic(`Unhandled session change: ${String(change)}`);
    }
  });
  const stopWatchingRestores = onRestore(() => {
    detached(readAfterRestore(), "session-change.restore");
  });
  const stopWatchingView = onVisible(() => {
    if (reloadWhenVisible) {
      reloadWhenVisible = false;
      reload();
    }
  });

  return () => {
    stopListening();
    stopWatchingRestores();
    stopWatchingView();
  };
};
