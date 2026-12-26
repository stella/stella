import type { QueryClient } from "@tanstack/react-query";
import type { useNavigate } from "@tanstack/react-router";

import {
  isCaseDecisionGenericTab,
  navigateToCaseDecisionMain,
} from "@/components/inspector/case-decision-view";
import type { InspectorTab } from "@/components/inspector/inspector-tabs-store";
import { useInspectorTabsStore } from "@/components/inspector/inspector-tabs-store";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import {
  chatThreadOptions,
  invalidateChatThreadAcrossScopes,
} from "@/features/chat/queries";
import { setThreadActiveSkill } from "@/features/chat/thread-active-skill-store";
import { useChatDraftStore } from "@/lib/chat-draft-store";
import { getChatThreadKey } from "@/lib/chat-thread-ref";
import { detached } from "@/lib/detached";

type MaximizeContext = {
  activeOrganizationId: string;
  navigate: ReturnType<typeof useNavigate>;
  queryClient: QueryClient;
};

/**
 * Build a "Move to main view" handler for a given inspector tab,
 * or `undefined` when the tab kind has no main-view counterpart.
 *
 * - Chat tabs land on `/chat/$threadId` (global) or
 *   `/chat/workspaces/$workspaceId/$threadId` (workspace).
 *   Cross-scope cache is invalidated so the destination doesn't
 *   read stale data; the inspector tab is closed afterwards.
 * - Case-law decision tabs land on their public decision route.
 * - Task and PDF tabs are not maximized through this entry point
 *   (PDF has its own "open full view" button in the ribbon, task
 *   tabs have no full-page surface yet) — the helper returns
 *   `undefined` and the menu hides the item.
 */
export const buildMaximizeTabAction = (
  tab: InspectorTab,
  { activeOrganizationId, navigate, queryClient }: MaximizeContext,
): (() => void) | undefined => {
  if (isCaseDecisionGenericTab(tab)) {
    return () => {
      useInspectorTabsStore.getState().closeTab(tab.id, { movedToMain: true });
      detached(
        navigateToCaseDecisionMain(navigate, tab.payload),
        "maximize-tab.navigate-case-decision",
      );
    };
  }
  if (tab.type !== "chat") {
    return undefined;
  }
  const tabWorkspaceId = tab.workspaceId;
  const threadRef: ChatThreadRef =
    tabWorkspaceId === undefined
      ? { scope: "global", threadId: tab.id }
      : { scope: "workspace", threadId: tab.id, workspaceId: tabWorkspaceId };
  return () => {
    // The destination route shares this cache key with the inspector
    // tab — same scope, same threadId, same allowMissingThread — so
    // re-seeding here lets the destination's `useSuspenseQuery` read the
    // picker's latest `contextMatterIds` without going through the
    // server. Without this, an unsent chat moved to main loses its picked
    // scope because the server hasn't persisted the thread row yet and
    // would respond with an empty `contextMatterIds`. The tab's skill is
    // recorded for the same reason: the page restores it from the thread
    // response once the server has the row, not before. The invalidation
    // only marks the entries stale: the inspector tab still observes
    // this one until it unmounts, and a refetch now would replace the
    // seed with the server's empty set before the page reads it. The
    // page refetches in the background after it has seeded its picker.
    if (tab.activeSkill !== undefined) {
      setThreadActiveSkill(threadRef, tab.activeSkill);
    }
    // Kept with the chat's draft too, in place of those a refused message
    // waits with: the page's first refetch replaces the seed below.
    const threadKey = getChatThreadKey(threadRef);
    const { changeDraftMatters, holdDraftMatters } =
      useChatDraftStore.getState();
    holdDraftMatters(threadKey, tab.contextMatterIds);
    changeDraftMatters(threadKey, tab.contextMatterIds);
    const threadOptions = chatThreadOptions({
      activeOrganizationId,
      context: { allowMissingThread: true },
      key: threadRef,
    });
    queryClient.setQueryData(threadOptions.queryKey, (existing) =>
      existing
        ? { ...existing, contextMatterIds: tab.contextMatterIds }
        : existing,
    );
    detached(
      invalidateChatThreadAcrossScopes({
        queryClient,
        refetchType: "none",
        threadId: tab.id,
      }),
      "maximize-tab.invalidate-chat-thread-across-scopes",
    );
    useInspectorTabsStore.getState().closeTab(tab.id, { movedToMain: true });
    if (tabWorkspaceId === undefined) {
      detached(
        navigate({
          to: "/chat/$threadId",
          params: { threadId: tab.id },
        }),
        "maximize-tab.navigate",
      );
      return;
    }
    detached(
      navigate({
        to: "/chat/workspaces/$workspaceId/$threadId",
        params: { workspaceId: tabWorkspaceId, threadId: tab.id },
      }),
      "maximize-tab.navigate",
    );
  };
};
