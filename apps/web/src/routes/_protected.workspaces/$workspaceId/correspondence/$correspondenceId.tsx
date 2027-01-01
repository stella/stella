import { createFileRoute } from "@tanstack/react-router";

import { getAnalytics } from "@/lib/analytics/provider";
import { preloadRouteResource } from "@/lib/errors/route-resource";
import {
  ensureRouteQueryData,
  prefetchRouteQuery,
  settlePageParts,
} from "@/lib/react-query";
import { correspondenceByIdOptions } from "@/lib/workspaces/queries/correspondence";
import { workspaceMembersOptions } from "@/lib/workspaces/queries/workspace-members";

import { CorrespondenceDetailPage } from "./-correspondence-detail.page";
import { CorrespondenceDetailPending } from "./-correspondence-detail.pending";

const reportMembersError = (error: unknown) => {
  getAnalytics().captureError(error, {
    fingerprintKey:
      "workspaces.workspaceId.correspondence.correspondenceId.loader:members-failure",
    scope: {
      type: "request",
      method: "GET",
      routeTemplate:
        "/_protected/workspaces/$workspaceId/correspondence/$correspondenceId",
    },
  });
};

export const Route = createFileRoute(
  "/_protected/workspaces/$workspaceId/correspondence/$correspondenceId",
)({
  component: CorrespondenceDetailPage,
  loader: async ({ context, params }) => {
    // Who can be assigned stands over the subject, so it arrives with it.
    const members = settlePageParts(
      async () =>
        await prefetchRouteQuery(
          context.queryClient,
          workspaceMembersOptions(params.workspaceId),
          reportMembersError,
        ),
      reportMembersError,
    );
    // A read that failed otherwise is said by the page itself.
    await preloadRouteResource({
      fingerprintKey:
        "workspaces.workspaceId.correspondence.correspondenceId.loader:failure",
      routeTemplate:
        "/_protected/workspaces/$workspaceId/correspondence/$correspondenceId",
      ids: [params.workspaceId, params.correspondenceId],
      load: async () =>
        await ensureRouteQueryData(
          context.queryClient,
          correspondenceByIdOptions(
            params.workspaceId,
            params.correspondenceId,
          ),
        ),
    });
    await members;
  },
  pendingComponent: CorrespondenceDetailPending,
});
