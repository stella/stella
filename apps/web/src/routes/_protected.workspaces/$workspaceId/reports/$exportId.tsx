import { createFileRoute } from "@tanstack/react-router";

import { preloadRouteResource } from "@/lib/errors/route-resource";
import { ensureRouteQueryData } from "@/lib/react-query";
import { reportExportRecoveryOptions } from "@/lib/workspaces/queries/report-exports";

import { ReportExportRecoveryPage } from "./-report-export.page";
import { ReportExportRecoveryPending } from "./-report-export.pending";

export const Route = createFileRoute(
  "/_protected/workspaces/$workspaceId/reports/$exportId",
)({
  component: ReportExportRecoveryPage,
  loader: async ({ context, params }) => {
    // A read that failed otherwise is said by the page itself.
    await preloadRouteResource({
      fingerprintKey: "workspaces.workspaceId.reports.exportId.loader:failure",
      routeTemplate: "/_protected/workspaces/$workspaceId/reports/$exportId",
      ids: [params.workspaceId, params.exportId],
      load: async () =>
        await ensureRouteQueryData(
          context.queryClient,
          reportExportRecoveryOptions({ ...params, userId: context.user.id }),
        ),
    });
  },
  pendingComponent: ReportExportRecoveryPending,
});
