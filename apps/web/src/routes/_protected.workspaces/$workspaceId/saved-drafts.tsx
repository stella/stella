import { createFileRoute } from "@tanstack/react-router";

import { routePresentation } from "@/routes/-route-presentation";

import { SavedDraftsPage } from "./-saved-drafts.page";
import { SavedDraftsPending } from "./-saved-drafts.pending";

export const Route = createFileRoute(
  "/_protected/workspaces/$workspaceId/saved-drafts",
)({
  staticData: {
    presentation: routePresentation({
      type: "label",
      labelKey: "fileDetail.recoveryDrafts",
      to: "/workspaces/$workspaceId/saved-drafts",
    }),
  },
  component: SavedDraftsPage,
  pendingComponent: SavedDraftsPending,
});
