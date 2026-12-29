import { useQuery } from "@tanstack/react-query";

import { useBrowserExtensionState } from "@/features/chat/browser-control/browser-extension-bridge";
import { SIGNED_OUT_QUERY_OWNER } from "@/lib/account/auth-query-owner";
import { useOptionalChatAnonymized } from "@/lib/chat-anonymized-store";
import { chatUnavailableSkillsOptions } from "@/lib/knowledge/queries";
import {
  chatCanUseBrowser,
  chatSkillAvailabilityQuery,
  chatSkillMenuAvailability,
  type ComposerSkillChatContext,
} from "@/lib/prompts/chat-skill-availability.logic";
import { queryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

/** Missing tools per skill for the tools page, across all chats. */
export const useChatUnavailableSkills = (
  organizationId: string | undefined,
  userId: string | undefined,
): ReadonlyMap<string, readonly string[]> | undefined => {
  const dataQuery = useQuery({
    ...chatUnavailableSkillsOptions(
      organizationId ?? "",
      userId ?? SIGNED_OUT_QUERY_OWNER,
    ),
    enabled: organizationId !== undefined && userId !== undefined,
  });
  const dataView = queryView(dataQuery);
  useQueryViewError(dataView, "useChatUnavailableSkills:query");
  if (dataView.type !== "items" || dataView.refetchError !== undefined) {
    return undefined;
  }
  return new Map(
    dataView.items.unavailable.map(({ missingTools, skillId }) => [
      skillId,
      missingTools,
    ]),
  );
};

/**
 * Skill availability for a composer's own chat: its send mode, web search,
 * open document, edit mode, matter and browser extension, each read live, so
 * the menu follows a switch the moment it flips. Without `chat` (a composer
 * that does not say which chat it is) it answers for the widest chat, as the
 * menus did before. `undefined` while the answer for this chat is loading.
 */
export const useComposerSkillAvailabilityResult = ({
  chat,
  enabled,
  organizationId,
  userId,
}: {
  chat: ComposerSkillChatContext | undefined;
  /** Fetch only while the menu is open; a cached answer still reads. */
  enabled: boolean;
  organizationId: string;
  userId: string;
}) => {
  const anonymized = useOptionalChatAnonymized(chat?.threadRef);
  const extensionStatus = useBrowserExtensionState().status;
  const query =
    chat === undefined
      ? undefined
      : chatSkillAvailabilityQuery({
          anonymized,
          browserExtension: chatCanUseBrowser({
            extensionStatus,
            runTarget: chat.runTarget,
          }),
          chat,
        });
  const known = query !== null;
  const dataQuery = useQuery({
    ...chatUnavailableSkillsOptions(organizationId, userId, query ?? undefined),
    enabled: enabled && known,
  });
  const dataView = queryView(dataQuery);
  useQueryViewError(dataView, "useComposerSkillAvailability:query");
  const data =
    dataView.type === "items" && dataView.refetchError === undefined
      ? dataView.items
      : undefined;
  // A chat not known yet reads no answer, not the widest chat's cached one.
  return {
    availability: known ? chatSkillMenuAvailability(data) : undefined,
    pending: !known || dataView.type === "pending",
  };
};
