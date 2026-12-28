import { queryOptions } from "@tanstack/react-query";

import { chatKeys } from "@/features/chat/chat-query-contract";
import { api } from "@/lib/api";
import { unwrapApiResponse } from "@/lib/errors/api";
import type { SafeId } from "@/lib/safe-id";
import { resourceQueryOptions } from "@/lib/workspaces/resource-query-options";

type WaitingCallInputKey = {
  activeOrganizationId: string;
  userId: string;
  threadId: SafeId<"chatThread">;
  toolCallId: string;
};

/** What a call to a connected service sends once its member allows it. It
 *  never changes while the call waits, and nobody else may read it. */
export const waitingCallInputOptions = ({
  activeOrganizationId,
  userId,
  threadId,
  toolCallId,
}: WaitingCallInputKey) =>
  resourceQueryOptions(
    queryOptions({
      queryKey: chatKeys.waitingCallInput({
        activeOrganizationId,
        userId,
        threadId,
        toolCallId,
      }),
      queryFn: async ({ signal }) => {
        const thread = api.chat.threads({ threadId });
        const call = thread["waiting-calls"]({ toolCallId });
        return unwrapApiResponse(await call.input.get({ fetch: { signal } }));
      },
      staleTime: Number.POSITIVE_INFINITY,
      gcTime: 0,
    }),
    { type: "independent" },
  );
