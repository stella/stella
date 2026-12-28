import type { SafeId } from "@/api/lib/branded-types";

/** The matters a thread's model call may read: its own and its data scope. */
export const threadTenantWorkspaceIds = (thread: {
  workspaceId: SafeId<"workspace"> | null;
  dataWorkspaceIds: SafeId<"workspace">[];
}) =>
  thread.workspaceId
    ? Array.from(new Set([thread.workspaceId, ...thread.dataWorkspaceIds]))
    : thread.dataWorkspaceIds;
