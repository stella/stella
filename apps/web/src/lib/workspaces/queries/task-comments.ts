import { infiniteQueryOptions, queryOptions } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";

import { api } from "@/lib/api";
import { shouldRetryAPIRequest, unwrapApiResponse } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";
import type { SafeId } from "@/lib/safe-id";
import { taskKeys } from "@/lib/workspaces/queries/tasks.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type TaskCommentsInput = { workspaceId: string; taskId: string };

export const taskCommentsEndpoint = ({
  workspaceId,
  taskId,
}: TaskCommentsInput) =>
  api.tasks({ workspaceId: toSafeId<"workspace">(workspaceId) })({
    taskId: toSafeId<"entity">(taskId),
  }).comments;

const readTaskComments = async (
  input: TaskCommentsInput,
  { cursor, signal }: { cursor: SafeId<"comment"> | null; signal: AbortSignal },
) =>
  unwrapApiResponse(
    await taskCommentsEndpoint(input).get({
      query: cursor === null ? {} : { cursor },
      fetch: { signal },
    }),
  );

export type TaskComment = Awaited<
  ReturnType<typeof readTaskComments>
>["items"][number];

const firstPage = (): SafeId<"comment"> | null => null;

export const taskCommentsOptions = ({
  workspaceId,
  taskId,
}: TaskCommentsInput) =>
  resourceQueryOptions(
    infiniteQueryOptions({
      queryKey: taskKeys.comments(workspaceId, taskId),
      retry: shouldRetryAPIRequest,
      queryFn: async ({ pageParam, signal }) =>
        await readTaskComments(
          { workspaceId, taskId },
          { cursor: pageParam, signal },
        ),
      initialPageParam: firstPage(),
      getNextPageParam: ({ nextCursor }) =>
        nextCursor === null ? null : toSafeId<"comment">(nextCursor),
    }),
    {
      resources: [RESOURCE_TYPE.ENTITY],
      scope: { type: "workspace", workspaceId },
    },
  );

/** The people a comment in the matter can name. */
export const taskPeopleOptions = ({
  organizationId,
  workspaceId,
}: {
  organizationId: string;
  workspaceId: string;
}) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: taskKeys.people(workspaceId),
      retry: shouldRetryAPIRequest,
      queryFn: async ({ signal }) =>
        unwrapApiResponse(
          await api
            .tasks({ workspaceId: toSafeId<"workspace">(workspaceId) })
            .people.get({ fetch: { signal } }),
        ),
    }),
    {
      resources: [RESOURCE_TYPE.WORKSPACE],
      scope: { type: "workspace", workspaceId },
      organizationReads: { organizationId, resources: [RESOURCE_TYPE.USER] },
    },
  );
