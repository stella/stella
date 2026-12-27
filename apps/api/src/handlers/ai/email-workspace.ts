import {
  type ChatWorkspaceAccess,
  resolveChatScope,
} from "@/api/handlers/chat/chat-scope";
import type { SafeId } from "@/api/lib/branded-types";

// Email actions read a matter without writing to it, so an archived one
// remains available. The picker and the action must agree on this scope.
export const resolveEmailWorkspace = async function* (
  request: { workspaceId?: SafeId<"workspace"> | undefined },
  getWorkspaceAccess: ChatWorkspaceAccess,
) {
  const scope = yield* resolveChatScope({
    admitted: "active-or-archived",
    getWorkspaceAccess,
    workspaceId: request.workspaceId,
  });
  return scope.scope === "workspace" ? scope.workspaceId : null;
};
