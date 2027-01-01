import { createFileRoute } from "@tanstack/react-router";

import {
  optionalSearchStringSchema,
  routeSearchSchema,
} from "@/route-search-params";
import {
  redirectRouteComponent,
  redirectTarget,
} from "@/routes/-route-pending-view";
import { routePresentation } from "@/routes/-route-presentation";
import { useDefaultWorkspaceViewRedirect } from "@/routes/_protected.workspaces/$workspaceId/-default-view-redirect";

// While it resolves the matter's first view it shows that view's pending view.
export const Route = createFileRoute("/_protected/workspaces/$workspaceId/")({
  staticData: {
    redirectTarget: redirectTarget("/workspaces/$workspaceId/$viewId"),
    presentation: routePresentation({ type: "inherit" }),
  },
  validateSearch: routeSearchSchema({
    task: optionalSearchStringSchema(),
    comment: optionalSearchStringSchema(),
  }),
  loaderDeps: ({ search }) => ({ task: search.task, comment: search.comment }),
  // Check access before every visit, even when the previous match is cached.
  beforeLoad: async ({ context, params: { workspaceId }, search }) => {
    if (!search.task) {
      return { taskTarget: null };
    }
    const { loadTaskTarget } = await import("./-task-target");
    return {
      taskTarget: await loadTaskTarget({
        workspaceId,
        queryClient: context.queryClient,
        organizationId: context.user.activeOrganizationId,
        task: search.task,
        comment: search.comment,
      }),
    };
  },
  remountDeps: ({ params, loaderDeps }) => [
    params.workspaceId,
    loaderDeps.task,
    loaderDeps.comment,
  ],
  component: redirectRouteComponent({ navigator: WorkspaceIndexNavigator }),
});

function WorkspaceIndexNavigator() {
  const queryClient = Route.useRouteContext({
    select: (context) => context.queryClient,
  });
  const workspaceId = Route.useParams({
    select: (params) => params.workspaceId,
  });
  const task = Route.useRouteContext({
    select: (context) => context.taskTarget,
  });
  useDefaultWorkspaceViewRedirect({ queryClient, workspaceId, task });

  return null;
}
