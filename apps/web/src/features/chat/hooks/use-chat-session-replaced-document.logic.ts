import type { QueryClient } from "@tanstack/react-query";

import type { InspectorTab } from "@/components/inspector/inspector-tabs-store";
import {
  invalidateChangedEntities,
  invalidateEveryEntity,
} from "@/lib/workspaces/queries/entity-refresh.logic";

type OpenDocumentEntityIdOptions = {
  tabs: readonly InspectorTab[];
  fieldId: string;
};

/** The entity an open file tab shows under a file field, or null when no tab
 *  shows it. */
export const openDocumentEntityId = ({
  tabs,
  fieldId,
}: OpenDocumentEntityIdOptions): string | null => {
  const tab = tabs.find(({ type, id }) => type === "pdf" && id === fieldId);
  return tab?.type === "pdf" ? tab.entityId : null;
};

type InvalidateReplacedDocumentsOptions = {
  queryClient: QueryClient;
  workspaceId: string;
  /** One per replaced file; null where the edited document is not known. */
  entityIds: readonly (string | null)[];
};

/**
 * Refresh a matter after the chat replaced documents' files. The tool answers
 * with file fields and never with an entity id, so a document no tab shows
 * may be any of the matter's.
 */
export const invalidateReplacedDocuments = async ({
  queryClient,
  workspaceId,
  entityIds,
}: InvalidateReplacedDocumentsOptions): Promise<void> => {
  const known = entityIds.filter((entityId) => entityId !== null);
  await (known.length === entityIds.length
    ? invalidateChangedEntities({ queryClient, workspaceId, entityIds: known })
    : invalidateEveryEntity({ queryClient, workspaceId }));
};
