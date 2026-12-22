import type { QueryClient } from "@tanstack/react-query";

import { toSafeId } from "@/lib/safe-id";
import { workspacesKeys } from "@/lib/workspaces/queries";
import { invalidateChangedEntities } from "@/lib/workspaces/queries/entity-refresh.logic";

export type EntityCreatePresignPayloadInput = {
  propertyId: string;
  parentId?: string | null | undefined;
  name: string;
  mimeType: string;
  size: number;
  sha256Hex: string;
};

export const buildEntityCreatePresignPayload = ({
  propertyId,
  parentId,
  name,
  mimeType,
  size,
  sha256Hex,
}: EntityCreatePresignPayloadInput) => ({
  purpose: "entity_create" as const,
  propertyId: toSafeId<"property">(propertyId),
  parentId: parentId ? toSafeId<"entity">(parentId) : null,
  name,
  mimeType,
  size,
  sha256Hex,
});

/** Refresh a matter after uploads added documents to it: a new document is on
 *  every list and changes no other document's own reads. */
export const invalidateCreatedEntities = async (
  queryClient: QueryClient,
  workspaceId: string,
): Promise<void> => {
  await Promise.all([
    invalidateChangedEntities({ queryClient, workspaceId, entityIds: [] }),
    // This prefix also invalidates every overview activity category.
    queryClient.invalidateQueries({
      queryKey: workspacesKeys.overview(workspaceId),
    }),
  ]);
};
