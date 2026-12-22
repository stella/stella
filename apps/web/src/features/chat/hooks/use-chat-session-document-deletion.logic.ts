import type { QueryClient } from "@tanstack/react-query";

import {
  consumeDocumentDeletionToolCalls,
  type DocumentDeletionMessage,
} from "@/components/chat/chat-ui-tools";
import type { InspectorTab } from "@/components/inspector/inspector-tabs-store";
import { filesQueryRoot } from "@/lib/files/file-metadata-query.logic";
import { invalidateEveryEntity } from "@/lib/workspaces/queries/entity-refresh.logic";

type ReconcileDocumentDeletionToolCallsOptions = {
  handledToolCallIds: Set<string>;
  messages: readonly DocumentDeletionMessage[];
  contextMatterIds: readonly string[];
  queryClient: QueryClient;
  tabs: readonly InspectorTab[];
  workspaceKeys: {
    overview: (workspaceId: string) => readonly unknown[];
  };
  workspaceId: string | undefined;
};

export const reconcileDocumentDeletionToolCalls = async ({
  contextMatterIds,
  handledToolCallIds,
  messages,
  queryClient,
  tabs,
  workspaceKeys,
  workspaceId,
}: ReconcileDocumentDeletionToolCallsOptions): Promise<void> => {
  const { hasVersionDeletion, hasWholeDocumentDeletion } =
    consumeDocumentDeletionToolCalls({ handledToolCallIds, messages });
  if (!hasVersionDeletion && !hasWholeDocumentDeletion) {
    return;
  }

  const fileTabs = tabs.filter((tab) => tab.type === "pdf");
  const invalidations: Promise<unknown>[] = [];
  const affectedWorkspaceIds = new Set([
    ...contextMatterIds,
    ...fileTabs.map((tab) => tab.workspaceId),
  ]);
  if (workspaceId !== undefined) {
    affectedWorkspaceIds.add(workspaceId);
  }

  for (const affectedWorkspaceId of affectedWorkspaceIds) {
    // The tool call names the document by a chat reference only, so any entity
    // of the matter may be the one it changed.
    invalidations.push(
      invalidateEveryEntity({ queryClient, workspaceId: affectedWorkspaceId }),
    );
  }

  invalidations.push(
    queryClient.invalidateQueries({ queryKey: filesQueryRoot() }),
  );

  if (hasWholeDocumentDeletion) {
    for (const affectedWorkspaceId of affectedWorkspaceIds) {
      invalidations.push(
        queryClient.invalidateQueries({
          queryKey: workspaceKeys.overview(affectedWorkspaceId),
        }),
      );
    }
  }

  await Promise.all(invalidations);
};
