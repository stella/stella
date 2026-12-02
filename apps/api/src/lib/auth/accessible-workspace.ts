import type { InferSelectModel } from "drizzle-orm";

import {
  WORKSPACE_STATUS,
  workspaceAcceptsWrites,
  workspaceIsVisible,
} from "@stll/api-contract/workspace-status";

import type { workspaces } from "@/api/db/schema";
import type { SafeId } from "@/api/lib/branded-types";

export type AccessibleWorkspace = {
  id: SafeId<"workspace">;
  status: InferSelectModel<typeof workspaces>["status"];
};

/** Which matter statuses an operation admits; archived only where it says so. */
export type WorkspaceStatusAccess = "active" | "active-or-archived";

/**
 * The one matter-status policy every surface applies, whether the matter
 * comes from a `:workspaceId` path, a request body, a chat thread or an MCP
 * call: writes need an active matter, reads may also admit an archived one,
 * and a matter being deleted (or not accessible at all) is never admitted.
 */
export const admitsWorkspaceStatus = (
  status: AccessibleWorkspace["status"] | null | undefined,
  admitted: WorkspaceStatusAccess,
): boolean =>
  workspaceAcceptsWrites(status) ||
  (admitted === "active-or-archived" && status === WORKSPACE_STATUS.archived);

/** IDs of workspaces the chat may touch; deleting workspaces are excluded. */
export const usableWorkspaceIds = (
  workspaces: readonly AccessibleWorkspace[],
): AccessibleWorkspace["id"][] => {
  const ids: AccessibleWorkspace["id"][] = [];
  for (const workspace of workspaces) {
    if (workspaceIsVisible(workspace.status)) {
      ids.push(workspace.id);
    }
  }
  return ids;
};
