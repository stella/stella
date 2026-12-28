import type { Query } from "@tanstack/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslations } from "use-intl";

import { Button } from "@stll/ui/button";
import { GlobeIcon } from "@stll/ui/icons";
import { cn } from "@stll/ui/utils";

import { chatKeys } from "@/features/chat/chat-query-contract";
import type { ChatThreadRef } from "@/features/chat/chat-thread-ref-types";
import { writeChatWebSearch } from "@/features/chat/chat-web-search-write";
import { matchesChatThread } from "@/features/chat/queries";
import { useChatWebSearchPreferenceStore } from "@/lib/chat-web-search-store";
import { detached } from "@/lib/detached";
import { notifyUserError } from "@/lib/errors/user-toast";
import { useResourceMutation } from "@/lib/workspace-realtime";

import { restoreChatWebSearchQuerySnapshots } from "./chat-web-search-toggle.logic";

type ChatWebSearchToggleProps = {
  disabled?: boolean;
  enabled: boolean;
  threadRef: ChatThreadRef;
  size?: "icon-sm" | "icon-xs" | undefined;
};

const carriesWebSearch = (
  data: unknown,
): data is { webSearchEnabled: unknown } =>
  data !== undefined &&
  data !== null &&
  typeof data === "object" &&
  "webSearchEnabled" in data;

/**
 * Turns the thread's web search on or off: remembers the choice for new
 * chats and flips the thread optimistically until the server confirms. The
 * toggle and a skill row's "turn on web search" fix share it.
 */
export const useSetChatWebSearch = (
  threadRef: ChatThreadRef,
): ((enabled: boolean, options?: { onSaved?: () => void }) => void) => {
  const t = useTranslations();
  const queryClient = useQueryClient();
  const setEnabledPreference = useChatWebSearchPreferenceStore(
    (state) => state.setEnabledPreference,
  );

  // Every cached query for this thread (the thread page's
  // `chatThreadOptions` and the new-chat hero's draft-meta both hang off
  // `chatKeys.threadPrefix`) that carries a `webSearchEnabled` field.
  const filters = {
    queryKey: chatKeys.all,
    predicate: (q: Query) => matchesChatThread(q.queryKey, threadRef),
  };
  const { mutate } = useResourceMutation({
    resource: {
      type: "none",
      reason:
        "Changes one setting of the thread; onSettled reads the thread again.",
    },
    meta: {
      showsAhead: [
        {
          predicate: (query) =>
            matchesChatThread(query.queryKey, threadRef) &&
            carriesWebSearch(query.state.data),
        },
      ],
    },
    scope: {
      id: `chat-web-search-toggle:${threadRef.scope}:${threadRef.threadId}`,
    },
    mutationFn: async (nextEnabled: boolean) =>
      await writeChatWebSearch(threadRef, nextEnabled),
    onMutate: async (nextEnabled) => {
      // Flipping them here turns the icon on/off instantly and smoothly
      // instead of snapping only once the PATCH round-trips.
      await queryClient.cancelQueries(filters);
      const previous = queryClient.getQueriesData(filters);
      queryClient.setQueriesData(filters, (old) =>
        carriesWebSearch(old) ? { ...old, webSearchEnabled: nextEnabled } : old,
      );
      return { previous };
    },
    onError: (error, _nextEnabled, context) => {
      if (context) {
        restoreChatWebSearchQuerySnapshots(queryClient, context.previous);
      }
      notifyUserError(error, t("errors.actionFailed"));
    },
    // Reconcile against the server on both paths: confirm the optimistic flip
    // on success, or land the rolled-back truth after an error.
    onSettled: () => {
      detached(
        queryClient.invalidateQueries(filters),
        "chat-web-search-toggle.invalidate-chat-thread",
      );
    },
  });

  return (nextEnabled, options) => {
    setEnabledPreference(nextEnabled);
    mutate(nextEnabled, {
      // Only once the thread stores it, so a send that follows reads it.
      onSuccess: () => {
        options?.onSaved?.();
      },
    });
  };
};

export const ChatWebSearchToggle = ({
  disabled = false,
  enabled,
  threadRef,
  size = "icon-sm",
}: ChatWebSearchToggleProps) => {
  const t = useTranslations();
  const setWebSearch = useSetChatWebSearch(threadRef);
  const tooltipKey = enabled
    ? "chat.webSearch.toggleOff"
    : "chat.webSearch.toggleOn";

  return (
    <Button
      aria-label={t("catalogue.toolNames.webSearch")}
      aria-pressed={enabled}
      // Quiet status-row control: muted at rest, borderless, only the
      // usual ghost hover surface. The enabled state speaks through
      // the info-tinted icon, not a filled chip. ``
      // eases the on/off tint so the optimistic flip reads as a smooth
      // turn-on rather than a blip.
      className="text-muted-foreground hover:text-foreground"
      data-pressed={enabled ? "" : undefined}
      disabled={disabled}
      disabledReason={t("common.loading")}
      onClick={() => {
        setWebSearch(!enabled);
      }}
      size={size}
      tooltip={t(tooltipKey)}
      variant={enabled ? "secondary" : "ghost"}
    >
      <GlobeIcon
        className={cn(
          size === "icon-xs" ? "size-3.5" : "size-4",
          enabled && "text-info",
        )}
      />
    </Button>
  );
};
