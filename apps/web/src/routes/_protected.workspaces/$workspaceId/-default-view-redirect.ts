import { useState } from "react";

import type { QueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";

import { useMountEffect } from "@stll/ui/effects";

import { openTaskTarget } from "@/components/inspector/task-link";
import { detached } from "@/lib/detached";
import { loadRouteResource } from "@/lib/errors/route-resource";
import { ensureRouteQueryData } from "@/lib/react-query";
import { taskDetailOptions } from "@/lib/workspaces/queries/tasks";
import { viewsOptions } from "@/lib/workspaces/queries/views";

type DefaultWorkspaceViewInput = {
  queryClient: QueryClient;
  workspaceId: string;
};

// A copied link must still be readable by the current member, even if a
// previous visit left a title in the query cache. Never put it in the URL.
export const loadTaskTarget = async ({
  workspaceId,
  queryClient,
  organizationId,
  task,
  comment,
}: DefaultWorkspaceViewInput & {
  organizationId: string;
  task: string | undefined;
  comment: string | undefined;
}) => {
  if (!task) {
    return null;
  }
  await loadRouteResource({
    ids: comment ? [workspaceId, task, comment] : [workspaceId, task],
    load: async () =>
      await queryClient.query({
        ...taskDetailOptions({ organizationId, workspaceId, taskId: task }),
        staleTime: 0,
      }),
  });
  return { taskId: task, commentId: comment ?? null };
};

type DefaultWorkspaceViewTarget =
  | { to: "/workspaces" }
  | {
      to: "/workspaces/$workspaceId/$viewId";
      params: { workspaceId: string; viewId: string };
    };

// Resolve where `/workspaces/$workspaceId` should land — its first view, or the
// workspace list when it has none. Returns the target instead of throwing a
// router redirect so it can drive a mounted-component navigation: a beforeLoad
// throw-redirect on this client-only route blanks the page on cold direct
// loads (see the no-beforeload-redirect lint rule).
export const resolveDefaultWorkspaceViewTarget = async ({
  queryClient,
  workspaceId,
}: DefaultWorkspaceViewInput): Promise<DefaultWorkspaceViewTarget> => {
  const options = viewsOptions(workspaceId);
  const views = await ensureRouteQueryData(queryClient, options);
  const firstView = views.at(0);

  if (!firstView) {
    return { to: "/workspaces" };
  }

  return {
    to: "/workspaces/$workspaceId/$viewId",
    params: { workspaceId, viewId: firstView.id },
  };
};

// Mounted-component redirect to the workspace's default view. Shared by the
// `/workspaces/$workspaceId` index and the disabled `timesheets` alias. The
// cancel holder bails if the user leaves before the view resolves (and doubles
// as the StrictMode guard); callers render a static pending splash meanwhile.
export const useDefaultWorkspaceViewRedirect = ({
  queryClient,
  workspaceId,
  task,
}: DefaultWorkspaceViewInput & {
  task?: { taskId: string; commentId: string | null } | null;
}) => {
  const navigate = useNavigate();
  const [viewError, setViewError] = useState<Error | null>(null);

  useMountEffect(() => {
    const run = { cancelled: false };

    detached(
      (async () => {
        try {
          const target = await resolveDefaultWorkspaceViewTarget({
            queryClient,
            workspaceId,
          });
          if (run.cancelled) {
            return;
          }

          if (task) {
            openTaskTarget({ workspaceId, ...task });
          }
          if (target.to === "/workspaces") {
            detached(
              navigate({ to: "/workspaces", replace: true }),
              "default-view-redirect.navigate",
            );
            return;
          }

          detached(
            navigate({
              to: "/workspaces/$workspaceId/$viewId",
              params: target.params,
              replace: true,
            }),
            "default-view-redirect.navigate",
          );
        } catch (error) {
          if (!run.cancelled) {
            setViewError(
              error instanceof Error
                ? error
                : new Error("Failed to resolve the default workspace view"),
            );
          }
        }
      })(),
      "default-view-redirect.resolve-target",
    );

    return () => {
      run.cancelled = true;
    };
  });

  // Surface a view-load failure to the nearest route error boundary, matching
  // the old beforeLoad behavior (its rejection reached the boundary). Without
  // this the route would hang on the pending splash forever. Thrown after the
  // hooks above so hook order stays stable across the error re-render.
  if (viewError) {
    throw viewError;
  }
};
