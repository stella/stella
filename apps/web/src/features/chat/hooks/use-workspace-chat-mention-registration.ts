import { useCallback, useRef } from "react";

import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryKey } from "@tanstack/react-query";

import { RESOURCE_TYPE } from "@stll/api-contract";
import { useDebouncedCallback, useExternalSyncEffect } from "@stll/ui/effects";

import {
  CHAT_MENTION_SOURCE_LABELS,
  useChatEditorExtensions,
} from "@/components/chat-editor-provider";
import type { ChatMentionOption } from "@/components/chat-mention-extension";
import {
  buildEntityMentionOption,
  CHAT_MENTION_ENTITY_RESULT_LIMIT,
  CHAT_MENTION_SEARCH_DEBOUNCE_MS,
  claimPendingMentionSearch,
  getMentionViewScope,
  settleLatestMentionSearch,
} from "@/components/chat-mention-helpers";
import { detached } from "@/lib/detached";
import { queryView } from "@/lib/query-view.logic";
import type { WorkspaceEntity } from "@/lib/types";
import { useQueryViewError } from "@/lib/use-query-view";
import { entitiesOptions } from "@/lib/workspaces/queries/entities";
import { viewsOptions } from "@/lib/workspaces/queries/views";
import { selectAvailableWorkspaceViews } from "@/lib/workspaces/queries/views.logic";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

const getWorkspaceMentionExtensionId = (workspaceId: string) =>
  `workspace-chat:entity-mentions:${workspaceId}`;

type EntityMentionPage = {
  entities: WorkspaceEntity[];
};

const toEntityMentionOptions = ({
  data,
  workspaceId,
}: {
  data: EntityMentionPage;
  workspaceId: string;
}) =>
  data.entities.map((entity) =>
    buildEntityMentionOption({
      entity,
      matterId: workspaceId,
      sourceWorkspaceId: workspaceId,
    }),
  );

export const useWorkspaceChatMentionRegistration = (
  workspaceId: string,
  viewId?: string,
) => {
  const { registerExtension } = useChatEditorExtensions();
  const queryClient = useQueryClient();
  const pendingSearchRef = useRef<{
    queryKey: QueryKey | null;
    resolve: (items: ChatMentionOption[]) => void;
  } | null>(null);
  const activeViewQuery = useQuery({
    ...viewsOptions(workspaceId),
    select: (data) =>
      selectAvailableWorkspaceViews(data).find((view) => view.id === viewId) ??
      selectAvailableWorkspaceViews(data).at(0) ??
      null,
  });
  const activeViewView = queryView(activeViewQuery);
  useQueryViewError(
    activeViewView,
    "useWorkspaceChatMentionRegistration:query",
  );
  const activeView =
    activeViewView.type === "items" ? activeViewView.items : undefined;
  const { filters, sorts } = getMentionViewScope(activeView?.layout);
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- react/exhaustive-deps cannot see compiler memoization, and this value is an effect dependency
  const createSearchOptions = useCallback(
    (query: string) => {
      const search = query.trim();
      return entitiesOptions({
        workspaceId,
        filters,
        sorts,
        ...(search && { search }),
        pageSize: CHAT_MENTION_ENTITY_RESULT_LIMIT,
      });
    },
    [filters, sorts, workspaceId],
  );
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- as a plain local function the mutation/query census reads each call as a new unclassified reader
  const searchEntities = useCallback(
    async (query: string) => {
      const options = createSearchOptions(query);
      if (pendingSearchRef.current) {
        pendingSearchRef.current.queryKey = options.queryKey;
      }
      const data = await queryClient.query(
        resourceQueryOptions(options, {
          resources: [
            RESOURCE_TYPE.ENTITY,
            RESOURCE_TYPE.ENTITY_VERSION,
            RESOURCE_TYPE.FIELD,
            RESOURCE_TYPE.FLOW_RUN,
          ],
          scope: { type: "workspace", workspaceId },
        }),
      );

      return toEntityMentionOptions({ data, workspaceId });
    },
    [createSearchOptions, queryClient, workspaceId],
  );
  const debouncedSearchEntities = useDebouncedCallback(
    async ({
      query,
      reject,
      resolve,
    }: {
      query: string;
      reject: (error: unknown) => void;
      resolve: (items: ChatMentionOption[]) => void;
    }) => {
      // A failed search rejects; the composer's mention search reports each
      // rejected source and keeps the results of the others.
      await settleLatestMentionSearch({
        search: async () => await searchEntities(query),
        claim: () => claimPendingMentionSearch(pendingSearchRef, resolve),
        resolve,
        reject,
      });
    },
    CHAT_MENTION_SEARCH_DEBOUNCE_MS,
  );
  // oxlint-disable-next-line no-manual-memo/no-manual-memo -- react/exhaustive-deps cannot see compiler memoization, and this value is an effect dependency
  const searchMentionItems = useCallback(
    async (query: string) => {
      const previous = pendingSearchRef.current;
      if (previous) {
        debouncedSearchEntities.cancel();
        pendingSearchRef.current = null;
        if (previous.queryKey) {
          await queryClient.cancelQueries({
            exact: true,
            queryKey: previous.queryKey,
          });
        }
      }

      const options = createSearchOptions(query);
      // A search no one watches is only marked when a file changes; asking
      // again then reads the files as they are now.
      const cached = queryClient.getQueryState(options.queryKey);
      if (cached?.data !== undefined && !cached.isInvalidated) {
        return toEntityMentionOptions({ data: cached.data, workspaceId });
      }

      return await new Promise<ChatMentionOption[]>((resolve, reject) => {
        pendingSearchRef.current = { queryKey: null, resolve };
        detached(
          debouncedSearchEntities({ query, reject, resolve }),
          "use-workspace-chat-mention-registration.debounced-search-entities",
        );
      });
    },
    [createSearchOptions, debouncedSearchEntities, queryClient, workspaceId],
  );

  // Tear down the in-flight debounced search whenever its identity changes
  // or the hook unmounts: cancel the pending timer and settle the dangling
  // promise so awaiters don't hang. This is lifecycle management of the
  // debounce timer (an external system), keyed on the debounced callback.
  useExternalSyncEffect(
    () => () => {
      debouncedSearchEntities.cancel();
      pendingSearchRef.current?.resolve([]);
      pendingSearchRef.current = null;
    },
    [debouncedSearchEntities],
  );

  useExternalSyncEffect(() => {
    const extensionId = getWorkspaceMentionExtensionId(workspaceId);
    const unregister = registerExtension(extensionId, {
      mentionSources: [
        {
          id: extensionId,
          labelKey: CHAT_MENTION_SOURCE_LABELS.files,
          getItems: () => [],
          searchItems: searchMentionItems,
        },
      ],
    });

    return () => {
      unregister();
    };
  }, [registerExtension, searchMentionItems, workspaceId]);
};
