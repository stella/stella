import { getRouteApi } from "@tanstack/react-router";

import { RecoveryDrafts } from "@/components/inspector/recovery-drafts";

import { SavedDraftsShell } from "./-saved-drafts.pending";

const routeApi = getRouteApi(
  "/_protected/workspaces/$workspaceId/saved-drafts",
);

/** The matter's kept drafts, those of deleted documents too. */
export function SavedDraftsPage() {
  const workspaceId = routeApi.useParams({
    select: (params) => params.workspaceId,
  });
  return (
    <SavedDraftsShell>
      <RecoveryDrafts entityId={null} workspaceId={workspaceId} />
    </SavedDraftsShell>
  );
}
