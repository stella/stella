import { createFileRoute, redirect } from "@tanstack/react-router";
import * as v from "valibot";

import { workflowsRouteAvailable } from "@/hooks/use-workflows-preview";
import { getAnalytics } from "@/lib/analytics/provider";
import { detached } from "@/lib/detached";
import { FLOW_PICKER_LIMIT, flowsOptions } from "@/lib/knowledge/queries";
import { prefetchRouteQuery } from "@/lib/react-query";
import { entitySummariesOptions } from "@/lib/workspaces/queries/entities";
import {
  flowRunDetailOptions,
  flowRunsOptions,
} from "@/lib/workspaces/queries/flow-runs";
import { routeSearchSchema } from "@/route-search-params";

import { WorkflowsPage } from "./-workflows.page";
import { WorkflowsPending } from "./-workflows.pending";

/**
 * `run` is the open run: the task a review gate raised and the notification
 * bell both land here with the run they are about, and the list, the launcher,
 * and the back button all move by changing it, so history and a later link
 * agree on what is shown.
 */
const workflowsSearchSchema = routeSearchSchema({
  run: v.optional(v.string()),
});

export const Route = createFileRoute(
  "/_protected/workspaces/$workspaceId/workflows",
)({
  validateSearch: workflowsSearchSchema,
  loaderDeps: ({ search }) => ({ run: search.run }),
  beforeLoad: ({ params }) => {
    if (!workflowsRouteAvailable()) {
      throw redirect({
        to: "/workspaces/$workspaceId",
        params: { workspaceId: params.workspaceId },
      });
    }
  },
  loader: ({ context, params, deps }) => {
    const captureLoaderError =
      (fingerprintKey: `${string}:${string}`) => (error: unknown) => {
        getAnalytics().captureError(error, {
          fingerprintKey,
          scope: {
            type: "request",
            method: "GET",
            routeTemplate: "/_protected/workspaces/$workspaceId/workflows",
          },
        });
      };

    detached(
      prefetchRouteQuery(
        context.queryClient,
        flowRunsOptions({ workspaceId: params.workspaceId }),
        captureLoaderError("workspaces.workspaceId.workflows.runs:failure"),
      ),
      "workflows.prefetch-runs",
    );

    if (deps.run !== undefined) {
      detached(
        prefetchRouteQuery(
          context.queryClient,
          flowRunDetailOptions(params.workspaceId, deps.run),
          captureLoaderError("workspaces.workspaceId.workflows.detail:failure"),
        ),
        "workflows.prefetch-detail",
      );
      return;
    }

    detached(
      prefetchRouteQuery(
        context.queryClient,
        flowsOptions(context.user.activeOrganizationId, FLOW_PICKER_LIMIT),
        captureLoaderError("workspaces.workspaceId.workflows.flows:failure"),
      ),
      "workflows.prefetch-flows",
    );
    detached(
      prefetchRouteQuery(
        context.queryClient,
        entitySummariesOptions(params.workspaceId),
        captureLoaderError("workspaces.workspaceId.workflows.entities:failure"),
      ),
      "workflows.prefetch-entities",
    );
  },
  component: WorkflowsPage,
  pendingComponent: WorkflowsPending,
});
