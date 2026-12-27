import type { QueryClient } from "@tanstack/react-query";
import { panic } from "better-result";

import { discardBootPrefetch } from "@/boot-prefetch";
import {
  SESSION_CHANGE,
  UNKNOWN_SESSION_CHANGE,
} from "@/lib/account/session-signal";
import type { HeardSessionChange } from "@/lib/account/session-signal";
import { professionalUseOptions } from "@/lib/auth-queries";
import { sessionOptions } from "@/lib/auth-query-options";
import { detached } from "@/lib/detached";
import {
  hasKeptMemberPage,
  signedInUserId,
  signOutOfTab,
} from "@/lib/session-cache-guard";

type SessionChangeListenerOptions = {
  /** Subscribes to other tabs' notes; returns the unsubscribe. */
  listen: (onSignal: (change: HeardSessionChange) => void) => () => void;
  /** Subscribes to the page coming back from the browser's back/forward
   *  cache; returns the unsubscribe. */
  onRestore: (listener: () => void) => () => void;
  /** Whether the tab is out of view: a reload then waits until it is back. */
  isHidden: () => boolean;
  /** Subscribes to the tab coming back into view; returns the unsubscribe. */
  onVisible: (listener: () => void) => () => void;
  /** Has the page go with its session: nothing on it shows or asks again. */
  endPage: () => void;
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
 * view. A note this tab cannot read is answered by a read: the page goes if
 * that finds nobody signed in. Nothing here signals back, so tabs never set
 * one another off.
 */
export const installSessionChangeListener = (
  queryClient: QueryClient,
  {
    listen,
    onRestore,
    isHidden,
    onVisible,
    endPage,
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
    endPage();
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

  // A page that was stored away, or heard a note it cannot read, cannot tell a
  // session that ended by itself from a sign-out. Nothing of the member stays
  // once nobody is signed in; a tab that showed nobody's page keeps its own.
  const readUntoldChange = async () => {
    const hadMember =
      signedInUserId(queryClient.getQueryData(sessionOptions.queryKey)) !==
        undefined || hasKeptMemberPage(queryClient);
    if ((await readSessionAgain()) !== undefined) {
      return;
    }
    if (hadMember) {
      endPage();
    }
    await signOutOfTab(queryClient);
    if (hadMember) {
      reload();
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
      case UNKNOWN_SESSION_CHANGE:
        detached(readUntoldChange(), "session-change.unknown");
        return;
      default:
        change satisfies never;
        panic(`Unhandled session change: ${String(change)}`);
    }
  });
  const stopWatchingRestores = onRestore(() => {
    detached(readUntoldChange(), "session-change.restore");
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
