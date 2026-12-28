import {
  type ChatWorkspaceAccess,
  resolveChatScope,
} from "@/api/handlers/chat/chat-scope";
import type { SafeId } from "@/api/lib/branded-types";

// Email actions read a matter without writing to it, so an archived one
// remains available. A new chat must be able to send there.
export const resolveEmailWorkspace = async function* (
  request: { workspaceId?: SafeId<"workspace"> | undefined },
  getWorkspaceAccess: ChatWorkspaceAccess,
  purpose: "email" | "chat" = "email",
) {
  const scope = yield* resolveChatScope({
    admitted: purpose === "chat" ? "active" : "active-or-archived",
    getWorkspaceAccess,
    workspaceId: request.workspaceId,
  });
  return scope.scope === "workspace" ? scope.workspaceId : null;
};
