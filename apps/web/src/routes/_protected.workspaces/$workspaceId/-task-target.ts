import type { QueryClient } from "@tanstack/react-query";

import { loadRouteResource } from "@/lib/errors/route-resource";
import { ensureRouteQueryData } from "@/lib/react-query";
import { taskDetailOptions } from "@/lib/workspaces/queries/tasks";

// A copied link must still be readable by the current member, even if a
// previous visit left a title in the query cache. Never put it in the URL.
export const loadTaskTarget = async ({
  workspaceId,
  queryClient,
  organizationId,
  task,
  comment,
}: {
  workspaceId: string;
  queryClient: QueryClient;
  organizationId: string;
  task: string;
  comment: string | undefined;
}) => {
  await loadRouteResource({
    ids: comment ? [workspaceId, task, comment] : [workspaceId, task],
    load: async () =>
      await ensureRouteQueryData(queryClient, {
        ...taskDetailOptions({ organizationId, workspaceId, taskId: task }),
        staleTime: 0,
      }),
  });
  return { taskId: task, commentId: comment ?? null };
};
