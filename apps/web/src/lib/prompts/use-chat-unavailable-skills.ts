import { useQuery } from "@tanstack/react-query";

import type { UnavailableSkillIds } from "@/components/chat-editor-slash-items";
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

/**
 * The skills chat cannot offer the caller, keyed by id, with the tools each
 * lacks. Menus leave these out; the tools page says why. `undefined` until
 * the server answers (and when there is no organization), so a menu offers
 * no skill it has not been told chat can finish.
 */
const useChatUnavailableSkillsResult = (
  organizationId: string | undefined,
  userId: string | undefined,
) => {
  const dataQuery = useQuery({
    ...chatUnavailableSkillsOptions(
      organizationId ?? "",
      userId ?? SIGNED_OUT_QUERY_OWNER,
    ),
    enabled: organizationId !== undefined && userId !== undefined,
  });
  const dataView = queryView(dataQuery);
  useQueryViewError(dataView, "useChatUnavailableSkills:query");
  return {
    unavailable:
      dataView.type === "items" && dataView.refetchError === undefined
        ? dataView.items.unavailable
        : undefined,
    pending: dataView.type === "pending",
  };
};

export const useChatUnavailableSkills = (
  organizationId: string | undefined,
  userId: string | undefined,
): ReadonlyMap<string, readonly string[]> | undefined => {
  const { unavailable } = useChatUnavailableSkillsResult(
    organizationId,
    userId,
  );
  return unavailable === undefined
    ? undefined
    : new Map(
        unavailable.map(({ missingTools, skillId }) => [skillId, missingTools]),
      );
};

/** The ids of {@link useChatUnavailableSkills}, as the slash menus take them. */
export const useChatUnavailableSkillIds = (
  organizationId: string | undefined,
  userId: string | undefined,
): { ids: UnavailableSkillIds; pending: boolean } => {
  const { unavailable, pending } = useChatUnavailableSkillsResult(
    organizationId,
    userId,
  );
  return {
    ids:
      unavailable === undefined
        ? undefined
        : new Set(unavailable.map(({ skillId }) => skillId)),
    pending,
  };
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
