import { readChatThreadScopeMismatch } from "@stll/api-contract/chat-thread-scope";

import { chatThreadRoute } from "@/lib/chat-thread-ref";
import { APIError } from "@/lib/errors/api";

/** The chat a global link opens, and the comment it opens it at. */
export type LinkedChatThread = {
  commentId: string | undefined;
  threadId: string;
};

export const readThreadScopeRedirect = (
  error: unknown,
  thread: LinkedChatThread,
) => {
  const mismatch = APIError.is(error)
    ? readChatThreadScopeMismatch({
        code: error.code,
        ...error.details,
      })
    : null;
  return mismatch === null
    ? null
    : chatThreadRoute({ ...thread, workspaceId: mismatch.workspaceId });
};
