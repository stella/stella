import type { RegisteredRouter, RouterHistory } from "@tanstack/react-router";

/**
 * Which document this window has just opened in full view, so its tab comes
 * forward once. The router's address says when; a reload or a new file leaves
 * the same document open.
 */

const DOCUMENT_ROUTE = /\/document\/?$/u;

const documentIn = (pathname: string, search: string): string | null =>
  DOCUMENT_ROUTE.test(pathname)
    ? new URLSearchParams(search).get("entity")
    : null;

const isReload = (): boolean => {
  const load = performance.getEntriesByType("navigation").at(0);
  return load !== undefined && "type" in load && load.type === "reload";
};

let opened: string | null = null;
let endFollowing = (): void => undefined;

type FollowedRouter = {
  history: Pick<RouterHistory, "location">;
  subscribe: RegisteredRouter["subscribe"];
};

/**
 * Follows the window's one router from the page load on, whether or not a page
 * mounts; a navigation the reader cancels never reaches it. Returns its end.
 */
export const followOpenedDocument = (router: FollowedRouter): (() => void) => {
  endFollowing();
  const { pathname, search } = router.history.location;
  let current = documentIn(pathname, search);
  opened = isReload() ? null : current;
  const unsubscribe = router.subscribe("onBeforeNavigate", ({ toLocation }) => {
    const next = documentIn(toLocation.pathname, toLocation.searchStr);
    if (next !== current) {
      current = next;
      opened = next;
    }
  });
  const end = (): void => {
    unsubscribe();
    if (endFollowing === end) {
      opened = null;
      endFollowing = () => undefined;
    }
  };
  endFollowing = end;
  return end;
};

/** Whether the document was just opened; true once for each opening. */
export const takeOpenedDocument = (entityId: string): boolean => {
  if (opened !== entityId) {
    return false;
  }
  opened = null;
  return true;
};
