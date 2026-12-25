import { RESOURCE_TYPE } from "@stll/api-contract";

import type { SafeId } from "@/api/lib/branded-types";
import { broadcastWorkspaceResourceSetUpdated } from "@/api/lib/resource-realtime";

/**
 * Tells the open views of a matter that its correspondence changed. Call it
 * beside the write, inside its transaction: it goes out once that commits and
 * is dropped with a rollback. It carries no message data; readers fetch again
 * under their own permissions.
 */
export const announceCorrespondenceChanged = (
  workspaceId: SafeId<"workspace">,
): void => {
  broadcastWorkspaceResourceSetUpdated(
    workspaceId,
    RESOURCE_TYPE.CORRESPONDENCE,
  );
};
