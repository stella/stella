import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";

import { useExternalSyncEffect, useLatestCallback } from "@stll/ui/effects";

import { APIError } from "@/lib/errors/api";
import { queryView } from "@/lib/query-view.logic";
import {
  dropEndedMatterAnswers,
  showMatterPage,
  watchEndedMatters,
} from "@/lib/workspaces/delete-matter-queries";
import {
  workspaceOptions,
  workspacesNavigationOptions,
} from "@/lib/workspaces/queries";
import type { WorkspaceNavigationCaller } from "@/lib/workspaces/queries.logic";

type UseMatterAccessOptions = {
  caller: WorkspaceNavigationCaller;
  /** The matters some state kept in this browser names. */
  workspaceIds: readonly string[];
  /** Forgets that state for matters the reader may no longer open. */
  onEnded: (workspaceIds: readonly string[]) => void;
};

/**
 * The live names of the matters that state kept in this browser refers to.
 * Everything that keeps a matter's or its files' names outside the query cache
 * asks here before showing them.
 *
 * A matter absent from the result is still being read, could not be read, or
 * is closed to the reader; its kept names stay hidden in all three cases. Only
 * a 404 ends it: a matter missing from the active list may be archived or newer
 * than the list, and a 403 may only ask for a sign-in step.
 */
export const useMatterAccess = ({
  caller,
  workspaceIds,
  onEnded,
}: UseMatterAccessOptions): ReadonlyMap<string, string> => {
  const queryClient = useQueryClient();
  const ids = [...new Set(workspaceIds)];
  const listView = queryView(
    useQuery({
      ...workspacesNavigationOptions(caller),
      enabled: ids.length > 0,
    }),
  );
  // A list that could not be read again no longer proves access.
  const active =
    listView.type === "items" && listView.refetchError === undefined
      ? listView.items
      : undefined;
  const activeNames = new Map(
    active?.workspaces.map(({ id, name }): [string, string] => [id, name]),
  );
  const unlisted =
    active === undefined ? [] : ids.filter((id) => !activeNames.has(id));
  const reads = useQueries({
    queries: unlisted.map((id) => ({
      ...workspaceOptions(id),
      // What an earlier visit cached says nothing about access now.
      refetchOnMount: "always" as const,
    })),
  });

  const names = new Map<string, string>();
  for (const id of ids) {
    const name = activeNames.get(id);
    if (name !== undefined) {
      names.set(id, name);
    }
  }
  const ended: string[] = [];
  for (const [index, id] of unlisted.entries()) {
    const read = reads.at(index);
    if (read === undefined || !read.isFetchedAfterMount) {
      continue;
    }
    if (read.isError) {
      if (APIError.is(read.error) && read.error.status === 404) {
        ended.push(id);
      }
    } else if (read.data !== undefined) {
      names.set(id, read.data.name);
    }
  }

  const forget = useLatestCallback((endedIds: readonly string[]) => {
    onEnded(endedIds);
    for (const id of endedIds) {
      dropEndedMatterAnswers(queryClient, id);
    }
  });
  const endedKey = ended.join(",");
  useExternalSyncEffect(() => {
    if (endedKey !== "") {
      forget(endedKey.split(","));
    }
  }, [endedKey, forget]);

  return names;
};

/** Tells the cache that a matter's page is on screen, until it leaves. */
export const useMatterPage = (workspaceId: string): void => {
  const queryClient = useQueryClient();
  useExternalSyncEffect(
    () => showMatterPage(queryClient, workspaceId),
    [queryClient, workspaceId],
  );
};

/** Forgets the answers of matters that close to the member while they work. */
export const useForgetEndedMatters = ({
  organizationId,
  userId,
}: WorkspaceNavigationCaller): void => {
  const queryClient = useQueryClient();
  useExternalSyncEffect(
    () => watchEndedMatters(queryClient, { organizationId, userId }),
    [queryClient, organizationId, userId],
  );
};
