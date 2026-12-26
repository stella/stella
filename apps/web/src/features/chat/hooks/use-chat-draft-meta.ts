import { type QueryClient, useQuery } from "@tanstack/react-query";

import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import { chatDraftMetaOptions } from "@/features/chat/queries";
import { queryView } from "@/lib/query-view.logic";
import { holdQueryRead } from "@/lib/react-query";
import { useQueryViewError } from "@/lib/use-query-view";

type UseChatDraftMetaArgs = {
  activeOrganizationId: string;
  threadRef: ChatThreadRef;
};

/**
 * Draft thread metadata for the chat home, plus the key it is cached under
 * (the model-change writer updates that entry in place).
 *
 * The key hangs off `chatKeys.threadPrefix`, so the web-search PATCH's
 * `invalidateChatThread` refetches it; without that match the toggle would
 * flip server-side while the hero kept showing the previous state.
 */
export const useChatDraftMeta = ({
  activeOrganizationId,
  threadRef,
}: UseChatDraftMetaArgs) => {
  const options = chatDraftMetaOptions({ activeOrganizationId, threadRef });
  const dataQuery = useQuery(options);
  const dataView = queryView(dataQuery);
  useQueryViewError(dataView, "useChatDraftMeta:query");

  return {
    draftMetaView: dataView,
    draftMetaQueryKey: options.queryKey,
    holdDraftMeta: (queryClient: QueryClient) =>
      holdQueryRead(options, queryClient),
  };
};
