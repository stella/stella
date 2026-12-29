import { useExternalSyncEffect } from "@stll/ui/effects";

import type { suggestedSkillsFromPages } from "@/components/chat-editor-slash-items";
import { SIGNED_OUT_QUERY_OWNER } from "@/lib/account/auth-query-owner";
import { useMaybeAuthenticatedUser } from "@/lib/authenticated-user-context";
import { detached } from "@/lib/detached";
import { useSkillsPages } from "@/lib/knowledge/built-in-skills";
import type { ComposerSkillChatContext } from "@/lib/prompts/chat-skill-availability.logic";
import {
  suggestedSkillsFrom,
  suggestionsForChat,
} from "@/lib/prompts/suggested-skills.logic";
import { useComposerSkillAvailabilityResult } from "@/lib/prompts/use-chat-unavailable-skills";
import { queryView } from "@/lib/query-view.logic";
import type { QueryView } from "@/lib/query-view.logic";
import { useQueryViewError } from "@/lib/use-query-view";

import type { PromptSuggestion } from "./types";

const MAX_SUGGESTIONS = 4;

export type SuggestedSkill = ReturnType<
  typeof suggestedSkillsFromPages
>[number];

/**
 * Where the suggestions stand. `pending` is not "none": a surface shows
 * placeholders until `loaded`, so an empty state never flashes before the
 * skills arrive. `feedback` is the skill read's own state, for
 * `QueryViewFeedback` (a failed read, or a failed refetch over kept rows).
 */
export type SuggestedSkills =
  | { type: "pending" }
  | { type: "error"; feedback: QueryView<unknown, unknown> }
  | {
      type: "loaded";
      feedback: QueryView<unknown, unknown>;
      skills: readonly SuggestedSkill[];
    };

// A visitor without an account has no skills to read: settled, and empty.
const NO_MEMBER_SUGGESTIONS: SuggestedSkills = {
  type: "loaded",
  feedback: { type: "empty" },
  skills: [],
};

/** Start the catalog read independently of the thread's availability. */
export const useSuggestedSkillPages = () => {
  // Sourced from the auth context, not the /_protected route context:
  // this hook also renders inside the public law workspace, where no
  // /_protected match exists. Anonymous visitors (pre-signup AI
  // surfaces) simply have no suggested skills.
  const user = useMaybeAuthenticatedUser();
  const activeOrganizationId = user?.activeOrganizationId;
  const userId = user?.id;
  const skillPagesQuery = useSkillsPages({
    enabled: activeOrganizationId !== undefined && userId !== undefined,
    organizationId: activeOrganizationId ?? "",
    userId: userId ?? SIGNED_OUT_QUERY_OWNER,
  });
  const { fetchNextPage, hasNextPage, isFetchingNextPage } = skillPagesQuery;
  const skillPagesView = queryView(skillPagesQuery);
  useQueryViewError(skillPagesView, "useSuggestedSkills:query");
  const canLoadSkillPages =
    skillPagesView.type === "items" &&
    skillPagesView.refetchError === undefined;
  useExternalSyncEffect(() => {
    if (
      activeOrganizationId === undefined ||
      !canLoadSkillPages ||
      !hasNextPage ||
      isFetchingNextPage
    ) {
      return;
    }
    detached(fetchNextPage(), "use-suggested-skills.fetch-next-page");
  }, [
    activeOrganizationId,
    canLoadSkillPages,
    fetchNextPage,
    hasNextPage,
    isFetchingNextPage,
  ]);
  return { activeOrganizationId, userId, hasNextPage, skillPagesView };
};

export const useSuggestedSkillsForChat = (
  chat: ComposerSkillChatContext,
  {
    activeOrganizationId,
    userId,
    hasNextPage,
    skillPagesView,
  }: ReturnType<typeof useSuggestedSkillPages>,
): SuggestedSkills => {
  const { availability, pending: availabilityPending } =
    useComposerSkillAvailabilityResult({
      chat,
      enabled: activeOrganizationId !== undefined && userId !== undefined,
      organizationId: activeOrganizationId ?? "",
      userId: userId ?? SIGNED_OUT_QUERY_OWNER,
    });
  if (activeOrganizationId === undefined || userId === undefined) {
    return NO_MEMBER_SUGGESTIONS;
  }
  const rows = suggestionsForChat(
    skillPagesView.type === "items" ? skillPagesView.items.pages : undefined,
    availability,
  );
  return suggestedSkillsFrom({
    availabilityPending,
    hasNextPage,
    skills: rows.slice(0, MAX_SUGGESTIONS),
    view: skillPagesView,
  });
};

export const useSuggestedSkills = (chat: ComposerSkillChatContext) =>
  useSuggestedSkillsForChat(chat, useSuggestedSkillPages());

/** The suggestions to offer now: none until they have loaded. */
export const offeredSuggestedSkills = (
  suggestions: SuggestedSkills,
): readonly PromptSuggestion[] =>
  suggestions.type === "loaded"
    ? suggestions.skills.map((skill) => ({ type: "skill", skill }))
    : [];
