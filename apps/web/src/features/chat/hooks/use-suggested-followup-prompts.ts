import { useState } from "react";

import { useQuery } from "@tanstack/react-query";

import type { ChatMessage } from "@/components/chat/chat-ui-tools-types";
import {
  resolveSuggestedPromptsAvailability,
  resolveSuggestedPromptsTurnOwner,
} from "@/features/chat/lib/suggested-prompts-availability";
import { chatThreadSuggestedPromptsOptions } from "@/features/chat/queries";
import { useIsChatDraftEmpty } from "@/lib/chat-draft-store";
import type { ChatThreadRef } from "@/lib/chat-thread-ref";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

type UseSuggestedFollowupPromptsOptions = {
  activeOrganizationId: string;
  approvalPendingMessageId: string | null;
  error: Error | undefined;
  isGenerating: boolean;
  /** Only the owner can request suggestions for this thread. */
  messages: readonly ChatMessage[] | undefined;
  threadRef: ChatThreadRef;
  turnAbandoned: boolean;
};

/**
 * Follow-up prompts for a thread's last assistant turn. They are fetched only
 * while the draft is empty and nothing else owns the turn (generation, a
 * pending approval, or an ask-user card reopened for editing), so typing does
 * not trigger the query; prompts already fetched stay shown while typing.
 */
export const useSuggestedFollowupPrompts = ({
  activeOrganizationId,
  approvalPendingMessageId,
  error,
  isGenerating,
  messages,
  threadRef,
  turnAbandoned,
}: UseSuggestedFollowupPromptsOptions) => {
  const lastMessage = messages?.at(-1);
  const [editingAskUserToolCallIds, setEditingAskUserToolCallIds] = useState<
    ReadonlySet<string>
  >(() => new Set<string>());
  const handleAskUserEditingChange = (
    toolCallId: string,
    isEditing: boolean,
  ) => {
    setEditingAskUserToolCallIds((current) => {
      if (current.has(toolCallId) === isEditing) {
        return current;
      }
      const next = new Set(current);
      if (isEditing) {
        next.add(toolCallId);
      } else {
        next.delete(toolCallId);
      }
      return next;
    });
  };
  const editorIsEmpty = useIsChatDraftEmpty(threadRef);
  const turnOwner = resolveSuggestedPromptsTurnOwner({
    approvalPendingMessageId,
    hasReopenedAskUser: editingAskUserToolCallIds.size > 0,
    lastMessage: lastMessage ?? null,
  });
  const availabilityWhile = (editorIsEmptyNow: boolean) =>
    resolveSuggestedPromptsAvailability({
      editorIsEmpty: editorIsEmptyNow,
      error,
      isGenerating,
      lastMessage: lastMessage ?? null,
      turnAbandoned,
      turnOwner,
    });
  // The suggestions sit in the transcript under the answer they follow, so
  // once fetched they stay while the person types: hiding them would move
  // the answer being read. Only the fetch waits for an empty draft; a
  // disabled query still returns what it already holds for this answer.
  const shownAvailability = availabilityWhile(true);
  const lastMessageId =
    shownAvailability.status === "eligible"
      ? shownAvailability.lastMessageId
      : "";
  const suggestedPromptsDataQuery = useQuery(
    chatThreadSuggestedPromptsOptions({
      activeOrganizationId,
      enabled: availabilityWhile(editorIsEmpty).status === "eligible",
      lastMessageId,
      threadRef,
    }),
  );
  const suggestedPromptsDataView = queryView(suggestedPromptsDataQuery);
  useQueryViewError(
    suggestedPromptsDataView,
    "useSuggestedFollowupPrompts:query",
  );
  const suggestedPrompts =
    shownAvailability.status === "eligible" &&
    suggestedPromptsDataView.type === "items"
      ? suggestedPromptsDataView.items.prompts
      : [];

  return {
    handleAskUserEditingChange,
    lastMessageId,
    suggestedPrompts,
  };
};
