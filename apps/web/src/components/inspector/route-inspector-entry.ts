import { createContext, use, useState } from "react";

import { useRouterState } from "@tanstack/react-router";

import { useMountLayoutEffect } from "@stll/ui/effects";

/**
 * What a route's page does with the member's inspector when it is entered.
 * `opens-page-tab`: the page opens a tab of its own in the pane and shows the
 * pane (the document page its file, the new skill page its chat), so the pane
 * is open once the page is, whatever the member left it as. Every frame drawn
 * before such a page (the server's cold paint, the loading frame, the member
 * frame while the route loads) reserves the pane, so the content column keeps
 * its width when the page arrives.
 */
export type RouteInspectorEntry = "opens-page-tab";

/** What the rendered leaf route declares it does with the inspector. */
export const useLeafRouteInspectorEntry = (): RouteInspectorEntry | undefined =>
  // The rendered matches, not a navigation still resolving: the page on
  // screen keeps its width until the router shows the route being entered.
  useRouterState({
    select: ({ matches }) => matches.at(-1)?.staticData.inspector,
  });

/**
 * Gives back the pane the member frame reserved for the page on screen, until
 * the returned function is called.
 */
export const DeclineInspectorPaneContext = createContext<() => () => void>(
  () => () => undefined,
);

/**
 * Whether the member frame reserves the pane for the page on screen: from its
 * entry until the inspector holds a tab, unless what the page shows declines
 * it. Once a tab was there, closing the last one closes the pane. Entering the
 * page again starts over.
 */
export const useRouteInspectorReservation = ({
  hasTabs,
}: {
  hasTabs: boolean;
}) => {
  const opensPane = useLeafRouteInspectorEntry() === "opens-page-tab";
  const pageId = useRouterState({
    select: ({ matches }) => matches.at(-1)?.id ?? null,
  });
  const [openedPageId, setOpenedPageId] = useState<string | null>(null);
  const nextOpenedPageId =
    opensPane && (hasTabs || openedPageId === pageId) ? pageId : null;
  if (openedPageId !== nextOpenedPageId) {
    setOpenedPageId(nextOpenedPageId);
  }
  const [declining, setDeclining] = useState(0);
  const decline = () => {
    setDeclining((count) => count + 1);
    return () => setDeclining((count) => count - 1);
  };
  return {
    reserved: opensPane && nextOpenedPageId === null && declining === 0,
    decline,
  };
};

/**
 * For what a route shows in place of its page (an error, not found): no tab
 * will come while it is on screen, so the pane does not stay open and empty.
 * Declined before paint, or the pane would show for one frame.
 */
export const useDeclineInspectorPane = () => {
  useMountLayoutEffect(use(DeclineInspectorPaneContext));
};
