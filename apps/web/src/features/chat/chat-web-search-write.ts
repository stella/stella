import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import { toSafeId } from "@/lib/safe-id";

/** Stores whether the thread searches the web (a draft's row is created by
 *  it). Throws the server's refusal. */
export const writeChatWebSearch = async (
  threadRef: ChatThreadRef,
  webSearchEnabled: boolean,
) =>
  unwrapApiResponse(
    await api.chat
      .threads({ threadId: toSafeId<"chatThread">(threadRef.threadId) })
      .patch(
        { webSearchEnabled },
        {
          query:
            threadRef.scope === "workspace"
              ? { workspaceId: toSafeId<"workspace">(threadRef.workspaceId) }
              : {},
        },
      ),
  );
