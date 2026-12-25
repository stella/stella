import { createContext, use, useState } from "react";

import { useRouterState } from "@tanstack/react-router";

import { useMountEffect } from "@stll/ui/effects";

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

/** Gives back the pane the member frame reserved for the page on screen. */
export const DeclineInspectorPaneContext = createContext<() => void>(
  () => undefined,
);

/**
 * Whether the member frame reserves the pane for the page on screen, and how
 * that page declines it.
 */
export const useRouteInspectorReservation = () => {
  const opensPane = useLeafRouteInspectorEntry() === "opens-page-tab";
  const pageId = useRouterState({
    select: ({ matches }) => matches.at(-1)?.id ?? null,
  });
  const [declinedPageId, setDeclinedPageId] = useState<string | null>(null);
  return {
    reserved: opensPane && declinedPageId !== pageId,
    decline: () => setDeclinedPageId(pageId),
  };
};

/**
 * For what a route shows in place of its page (the member may not open it):
 * no tab will come, so the pane does not stay open and empty.
 */
export const useDeclineInspectorPane = () => {
  useMountEffect(use(DeclineInspectorPaneContext));
};
